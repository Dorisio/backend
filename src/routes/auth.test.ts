import Fastify from 'fastify';
import jwt from 'jsonwebtoken';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../config/env';
import { authMiddleware } from '../middleware/auth';
import { hashPassword } from '../utils/password';
import { verifyAccessToken, verifyRefreshToken } from '../utils/jwt';
import { MAX_FAILED_LOGIN_ATTEMPTS, authRoutes, hashJti } from './auth';

type Row = Record<string, any>;

const PASSWORD = 'correct horse battery staple';
let passwordHash: string;

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

function applyUpdate(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && 'increment' in value) row[key] += value.increment;
    else row[key] = value;
  }
}

function createPrisma() {
  const db = {
    users: [] as Row[],
    twoFactor: [] as Row[],
    sessions: [] as Row[],
    audits: [] as Row[],
    attempts: [] as Row[],
    blacklist: [] as Row[],
  };

  const prisma: any = {
    user: {
      findUnique: async ({ where, include }: any) => {
        const user = db.users.find((u) => (where.email ? u.email === where.email : u.id === where.id));
        if (!user) return null;
        if (include?.twoFactor) {
          return { ...user, twoFactor: db.twoFactor.find((t) => t.userId === user.id) ?? null };
        }
        return { ...user };
      },
      update: async ({ where, data }: any) => {
        const user = db.users.find((u) => u.id === where.id)!;
        applyUpdate(user, data);
        return { ...user };
      },
    },
    session: {
      create: async ({ data }: any) => {
        const session = { revokedAt: null, lastActivity: new Date(), ...data };
        db.sessions.push(session);
        return session;
      },
      findUnique: async ({ where }: any) => {
        const session = db.sessions.find((s) => s.id === where.id);
        return session ? { ...session } : null;
      },
      update: async ({ where, data }: any) => {
        const session = db.sessions.find((s) => s.id === where.id)!;
        applyUpdate(session, data);
        return { ...session };
      },
      updateMany: async ({ where, data }: any) => {
        const matches = db.sessions.filter(
          (s) =>
            s.id === where.id &&
            s.refreshVersion === where.refreshVersion &&
            (where.revokedAt !== null || s.revokedAt === null),
        );
        matches.forEach((s) => applyUpdate(s, data));
        return { count: matches.length };
      },
    },
    auditLog: { create: async ({ data }: any) => db.audits.push(data) },
    authAttempt: { create: async ({ data }: any) => db.attempts.push(data) },
    blacklistedRefreshToken: {
      findUnique: async ({ where }: any) => db.blacklist.find((b) => b.jti === where.jti) ?? null,
      create: async ({ data }: any) => db.blacklist.push(data),
    },
  };
  return { db, prisma };
}

async function buildApp() {
  const { db, prisma } = createPrisma();
  db.users.push({
    id: 'user_1',
    email: 'fan@example.com',
    password: passwordHash,
    role: 'fan',
    authVersion: 0,
    failedLoginAttempts: 0,
    lockedUntil: null,
  });
  const app = Fastify();
  await app.register(authRoutes(prisma));
  app.get('/protected', { preHandler: authMiddleware(prisma) }, async (request) => ({
    userId: request.user?.id,
  }));
  await app.ready();
  return { app, db };
}

const login = (app: any, password = PASSWORD, email = 'fan@example.com') =>
  app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });

const refresh = (app: any, refreshToken: string) =>
  app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } });

describe('POST /api/v1/auth/login', () => {
  let ctx: Awaited<ReturnType<typeof buildApp>>;
  beforeEach(async () => {
    ctx = await buildApp();
  });

  it('returns a verifiable JWT pair, creates a session and writes an audit entry', async () => {
    const res = await login(ctx.app);
    expect(res.statusCode).toBe(200);
    const body = res.json().data;
    expect(body.tokenType).toBe('Bearer');
    expect(body.user).toEqual({ id: 'user_1', email: 'fan@example.com', role: 'fan' });

    const access = verifyAccessToken(body.accessToken);
    expect(access.sub).toBe('user_1');
    expect(access.sid).toBe(body.sessionId);
    expect(access.exp - access.iat).toBe(body.expiresIn);

    const refreshClaims = verifyRefreshToken(body.refreshToken);
    const session = ctx.db.sessions[0];
    expect(session.id).toBe(body.sessionId);
    expect(session.token).toBe(hashJti(refreshClaims.jti));
    expect(session.refreshVersion).toBe(0);
    expect(ctx.db.audits).toEqual([
      expect.objectContaining({ userId: 'user_1', action: 'auth.login', resourceId: body.sessionId }),
    ]);
  });

  it('normalizes the email before lookup', async () => {
    const res = await login(ctx.app, PASSWORD, '  FAN@Example.com ');
    expect(res.statusCode).toBe(200);
  });

  it('rejects an unknown email with the same error as a bad password', async () => {
    const unknown = await login(ctx.app, PASSWORD, 'nobody@example.com');
    const wrong = await login(ctx.app, 'wrong password');
    expect(unknown.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.json().error.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.json().error.code).toBe('INVALID_CREDENTIALS');
  });

  it('tracks failed attempts and locks the account at the threshold', async () => {
    for (let i = 1; i < MAX_FAILED_LOGIN_ATTEMPTS; i += 1) {
      await login(ctx.app, 'wrong password');
      expect(ctx.db.users[0].failedLoginAttempts).toBe(i);
      expect(ctx.db.users[0].lockedUntil).toBeNull();
    }
    await login(ctx.app, 'wrong password');
    expect(ctx.db.users[0].lockedUntil.getTime()).toBeGreaterThan(Date.now());

    const locked = await login(ctx.app);
    expect(locked.statusCode).toBe(423);
    expect(locked.json().error.code).toBe('ACCOUNT_LOCKED');
    expect(ctx.db.sessions).toHaveLength(0);
  });

  it('resets the failed-attempt counter on success', async () => {
    await login(ctx.app, 'wrong password');
    await login(ctx.app, 'wrong password');
    const res = await login(ctx.app);
    expect(res.statusCode).toBe(200);
    expect(ctx.db.users[0].failedLoginAttempts).toBe(0);
  });

  it('accepts a login once a lock has expired', async () => {
    ctx.db.users[0].lockedUntil = new Date(Date.now() - 1000);
    ctx.db.users[0].failedLoginAttempts = MAX_FAILED_LOGIN_ATTEMPTS;
    const res = await login(ctx.app);
    expect(res.statusCode).toBe(200);
    expect(ctx.db.users[0].lockedUntil).toBeNull();
  });

  it('returns a 2FA challenge instead of tokens when 2FA is enabled', async () => {
    ctx.db.twoFactor.push({ userId: 'user_1', enabled: true });
    const res = await login(ctx.app);
    expect(res.statusCode).toBe(202);
    const body = res.json().data;
    expect(body.twoFactorRequired).toBe(true);
    expect(typeof body.challengeId).toBe('string');
    expect(body.accessToken).toBeUndefined();
    expect(ctx.db.sessions).toHaveLength(0);
  });

  it('rejects a malformed body', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'not-an-email' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /api/v1/auth/refresh (rotation)', () => {
  let ctx: Awaited<ReturnType<typeof buildApp>>;
  beforeEach(async () => {
    ctx = await buildApp();
  });

  it('issues a new access/refresh pair and bumps the session version', async () => {
    const first = (await login(ctx.app)).json().data;
    const res = await refresh(ctx.app, first.refreshToken);
    expect(res.statusCode).toBe(200);
    const second = res.json().data;

    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(second.sessionId).toBe(first.sessionId);
    const claims = verifyRefreshToken(second.refreshToken);
    expect(claims.ver).toBe(1);
    expect(ctx.db.sessions[0].refreshVersion).toBe(1);
    expect(ctx.db.sessions[0].token).toBe(hashJti(claims.jti));
    expect(ctx.db.blacklist).toEqual([
      expect.objectContaining({ jti: verifyRefreshToken(first.refreshToken).jti }),
    ]);
  });

  it('rejects reuse of a rotated refresh token with 401 and revokes the session', async () => {
    const first = (await login(ctx.app)).json().data;
    const second = (await refresh(ctx.app, first.refreshToken)).json().data;

    const replay = await refresh(ctx.app, first.refreshToken);
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe('REFRESH_TOKEN_REVOKED');
    expect(ctx.db.sessions[0].revokedAt).toBeInstanceOf(Date);

    const afterTheft = await refresh(ctx.app, second.refreshToken);
    expect(afterTheft.statusCode).toBe(401);
    const protectedRes = await ctx.app.inject({
      method: 'GET',
      url: '/protected',
      headers: { authorization: `Bearer ${second.accessToken}` },
    });
    expect(protectedRes.statusCode).toBe(401);
  });

  it('rejects an expired refresh token with TOKEN_EXPIRED', async () => {
    const expired = jwt.sign(
      { sub: 'user_1', sid: 's', ver: 0, jti: 'j', typ: 'refresh', exp: Math.floor(Date.now() / 1000) - 10 },
      config.JWT_SECRET,
      { algorithm: 'HS256' },
    );
    const res = await refresh(ctx.app, expired);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('TOKEN_EXPIRED');
  });

  it('rejects an access token presented as a refresh token', async () => {
    const { accessToken } = (await login(ctx.app)).json().data;
    const res = await refresh(ctx.app, accessToken);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHORIZED');
  });

  it('rejects a token signed with another secret', async () => {
    const forged = jwt.sign({ sub: 'user_1', sid: 's', ver: 0, jti: 'j', typ: 'refresh' }, 'other-secret', {
      expiresIn: 60,
    });
    expect((await refresh(ctx.app, forged)).statusCode).toBe(401);
  });

  it('rejects refresh for a revoked session', async () => {
    const { refreshToken } = (await login(ctx.app)).json().data;
    ctx.db.sessions[0].revokedAt = new Date();
    expect((await refresh(ctx.app, refreshToken)).statusCode).toBe(401);
  });
});

describe('authMiddleware', () => {
  let ctx: Awaited<ReturnType<typeof buildApp>>;
  beforeEach(async () => {
    ctx = await buildApp();
  });

  const get = (token?: string) =>
    ctx.app.inject({
      method: 'GET',
      url: '/protected',
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });

  it('accepts a valid access token and exposes request.user', async () => {
    const { accessToken } = (await login(ctx.app)).json().data;
    const res = await get(accessToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ userId: 'user_1' });
  });

  it('rejects a missing token', async () => {
    expect((await get()).statusCode).toBe(401);
  });

  it('rejects an expired access token with TOKEN_EXPIRED', async () => {
    const expired = jwt.sign(
      { sub: 'user_1', sid: 's', av: 0, typ: 'access', exp: Math.floor(Date.now() / 1000) - 10 },
      config.JWT_SECRET,
      { algorithm: 'HS256' },
    );
    const res = await get(expired);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('TOKEN_EXPIRED');
  });

  it('rejects a refresh token used as an access token', async () => {
    const { refreshToken } = (await login(ctx.app)).json().data;
    expect((await get(refreshToken)).statusCode).toBe(401);
  });

  it('rejects tokens issued before an authVersion bump', async () => {
    const { accessToken } = (await login(ctx.app)).json().data;
    ctx.db.users[0].authVersion = 1;
    expect((await get(accessToken)).statusCode).toBe(401);
  });

  it('rejects tokens whose session was revoked', async () => {
    const { accessToken } = (await login(ctx.app)).json().data;
    ctx.db.sessions[0].revokedAt = new Date();
    expect((await get(accessToken)).statusCode).toBe(401);
  });
});

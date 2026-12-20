import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authRoutes } from './auth';
import { settingsRoutes } from './settings';
import { issueSession } from '../lib/auth-tokens';
import { comparePasswords, hashPassword } from '../utils/password';

type Row = Record<string, any>;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => row[k] === v || (v === null && row[k] == null));
}

function pick(row: Row | undefined, select?: Row): Row | null {
  if (!row) return null;
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]));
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
    sessions: [] as Row[],
    blacklistedTokens: [] as Row[],
    blacklistedRefreshTokens: [] as Row[],
    verificationTokens: [] as Row[],
    auditLogs: [] as Row[],
  };
  let seq = 0;

  const table = (rows: Row[], key: string) => ({
    findUnique: async ({ where, select }: any) =>
      pick(
        rows.find((r) => r[key] === where[key]),
        select
      ),
    upsert: async ({ where, create }: any) => {
      const found = rows.find((r) => r[key] === where[key]);
      if (found) return found;
      const row = { id: `row_${++seq}`, ...create };
      rows.push(row);
      return row;
    },
  });

  const prisma: any = {
    user: {
      findUnique: async ({ where, select }: any) =>
        pick(
          db.users.find((u) => (where.id ? u.id === where.id : u.email === where.email)),
          select
        ),
      create: async ({ data, select }: any) => {
        if (db.users.some((u) => u.email === data.email)) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const row = { id: `user_${++seq}`, authVersion: 0, createdAt: new Date(), ...data };
        db.users.push(row);
        return pick(row, select);
      },
      update: async ({ where, data }: any) => {
        const row = db.users.find((u) => u.id === where.id)!;
        for (const [k, v] of Object.entries<any>(data)) {
          row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + v.increment : v;
        }
        return row;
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
        const row = { revokedAt: null, ...data };
        db.sessions.push(row);
        return row;
      },
      findUnique: async ({ where }: any) => pick(db.sessions.find((s) => s.id === where.id)),
      updateMany: async ({ where, data }: any) => {
        const rows = db.sessions.filter((s) => matches(s, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    blacklistedToken: table(db.blacklistedTokens, 'token'),
    blacklistedRefreshToken: table(db.blacklistedRefreshTokens, 'jti'),
    verificationToken: {
      create: async ({ data }: any) => {
        db.verificationTokens.push(data);
        return data;
      },
    },
    auditLog: {
      create: async ({ data }: any) => {
        db.auditLogs.push(data);
        return data;
      },
    },
    $transaction: async (fn: any) => fn(prisma),
  };

  return { db, prisma };
}

const STRONG = 'CorrectHorse42battery';
const NEW_STRONG = 'NewerStaple77Battery';

async function buildApp(prisma: any) {
  const app = Fastify();
  await app.register(authRoutes(prisma));
  await app.register(settingsRoutes(prisma));
  await app.ready();
  return app;
}

async function seedUser(db: any, password = STRONG) {
  const user = {
    id: 'user_seed',
    email: 'seed@example.com',
    password: await hashPassword(password),
    authVersion: 0,
  };
  db.users.push(user);
  return user;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('auth routes', () => {
  let app: FastifyInstance;
  let ctx: ReturnType<typeof createPrisma>;

  beforeEach(async () => {
    ctx = createPrisma();
    app = await buildApp(ctx.prisma);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
  });

  describe('POST /api/v1/auth/register', () => {
    it('creates an unverified user with a hashed password, verification token and audit entry', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'New@Example.com', password: STRONG, name: 'Ada' },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.data).toMatchObject({ email: 'new@example.com', name: 'Ada', verified: false });
      expect(body.data.password).toBeUndefined();
      expect(body.data.accessToken).toBeUndefined();

      const user = ctx.db.users[0];
      expect(user.password).not.toBe(STRONG);
      expect(await comparePasswords(STRONG, user.password)).toBe(true);
      expect(ctx.db.verificationTokens).toHaveLength(1);
      expect(ctx.db.verificationTokens[0]).toMatchObject({
        userId: user.id,
        email: 'new@example.com',
      });
      expect(ctx.db.auditLogs[0]).toMatchObject({ action: 'user.register', userId: user.id });
    });

    it.each([
      ['too short', 'Short1Aa'],
      ['no uppercase', 'alllowercase123'],
      ['no lowercase', 'ALLUPPERCASE123'],
      ['no number', 'NoNumbersHereAtAll'],
    ])('rejects a weak password (%s)', async (_label, password) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'weak@example.com', password },
      });
      expect(res.statusCode).toBe(400);
      expect(ctx.db.users).toHaveLength(0);
    });

    it('rejects an invalid email', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'not-an-email', password: STRONG },
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects a duplicate email with 409', async () => {
      const payload = { email: 'dup@example.com', password: STRONG };
      await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload });
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { ...payload, email: 'DUP@example.com' },
      });
      expect(res.statusCode).toBe(409);
      expect(ctx.db.users).toHaveLength(1);
    });
  });

  describe('POST /api/v1/auth/refresh', () => {
    it('issues a new access token after the old one expires and blacklists the used refresh token', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const user = await seedUser(ctx.db);
      const tokens = await issueSession(ctx.prisma, user);

      vi.setSystemTime(Date.now() + 16 * 60 * 1000);
      const expired = await app.inject({
        method: 'POST',
        url: '/api/v1/settings/password',
        headers: bearer(tokens.accessToken),
        payload: { oldPassword: STRONG, newPassword: NEW_STRONG, confirmPassword: NEW_STRONG },
      });
      expect(expired.statusCode).toBe(401);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: tokens.refreshToken },
      });
      expect(res.statusCode).toBe(200);
      const fresh = res.json().data;
      expect(fresh.accessToken).toBeTruthy();
      expect(fresh.refreshToken).not.toBe(tokens.refreshToken);
      expect(ctx.db.blacklistedRefreshTokens).toHaveLength(1);

      const reuse = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: tokens.refreshToken },
      });
      expect(reuse.statusCode).toBe(401);

      const authed = await app.inject({
        method: 'POST',
        url: '/api/v1/settings/password',
        headers: bearer(fresh.accessToken),
        payload: { oldPassword: STRONG, newPassword: NEW_STRONG, confirmPassword: NEW_STRONG },
      });
      expect(authed.statusCode).toBe(204);
    });

    it('rejects an access token, a garbage token and a missing token', async () => {
      const user = await seedUser(ctx.db);
      const tokens = await issueSession(ctx.prisma, user);
      for (const refreshToken of [tokens.accessToken, 'garbage']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          payload: { refreshToken },
        });
        expect(res.statusCode).toBe(401);
      }
      const missing = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: {},
      });
      expect(missing.statusCode).toBe(400);
    });

    it('rejects a refresh token from a revoked session', async () => {
      const user = await seedUser(ctx.db);
      const tokens = await issueSession(ctx.prisma, user);
      await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: bearer(tokens.accessToken),
      });
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: tokens.refreshToken },
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('POST /api/v1/auth/logout', () => {
    it('blacklists the token, revokes the session, and rejects later requests with 401', async () => {
      const user = await seedUser(ctx.db);
      const tokens = await issueSession(ctx.prisma, user);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: bearer(tokens.accessToken),
      });
      expect(res.statusCode).toBe(204);
      expect(res.headers['clear-site-data']).toBeDefined();
      expect(ctx.db.blacklistedTokens.map((t) => t.token)).toEqual([tokens.accessToken]);
      expect(ctx.db.sessions[0].revokedAt).toBeInstanceOf(Date);

      const retry = await app.inject({
        method: 'POST',
        url: '/api/v1/settings/password',
        headers: bearer(tokens.accessToken),
        payload: { oldPassword: STRONG, newPassword: NEW_STRONG, confirmPassword: NEW_STRONG },
      });
      expect(retry.statusCode).toBe(401);
    });

    it('is idempotent', async () => {
      const user = await seedUser(ctx.db);
      const tokens = await issueSession(ctx.prisma, user);
      const first = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: bearer(tokens.accessToken),
      });
      const revokedAt = ctx.db.sessions[0].revokedAt;
      const second = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: bearer(tokens.accessToken),
      });
      expect(first.statusCode).toBe(204);
      expect(second.statusCode).toBe(204);
      expect(ctx.db.blacklistedTokens).toHaveLength(1);
      expect(ctx.db.sessions[0].revokedAt).toBe(revokedAt);
    });

    it('requires a valid bearer token', async () => {
      const none = await app.inject({ method: 'POST', url: '/api/v1/auth/logout' });
      const bad = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: bearer('nope'),
      });
      expect(none.statusCode).toBe(401);
      expect(bad.statusCode).toBe(401);
    });
  });

  describe('POST /api/v1/settings/password', () => {
    const change = (token: string, payload: Row) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/settings/password',
        headers: bearer(token),
        payload,
      });

    it('changes the password, invalidates old sessions, and allows login with the new password', async () => {
      const user = await seedUser(ctx.db);
      const current = await issueSession(ctx.prisma, user);
      const other = await issueSession(ctx.prisma, user);

      const res = await change(current.accessToken, {
        oldPassword: STRONG,
        newPassword: NEW_STRONG,
        confirmPassword: NEW_STRONG,
      });
      expect(res.statusCode).toBe(204);

      const stored = ctx.db.users[0];
      expect(stored.authVersion).toBe(1);
      expect(await comparePasswords(NEW_STRONG, stored.password)).toBe(true);
      expect(await comparePasswords(STRONG, stored.password)).toBe(false);
      expect(ctx.db.sessions.every((s) => s.revokedAt instanceof Date)).toBe(true);
      expect(ctx.db.auditLogs).toContainEqual(
        expect.objectContaining({ action: 'user.password_change', userId: user.id })
      );

      for (const token of [current.accessToken, other.accessToken]) {
        const rejected = await change(token, {
          oldPassword: NEW_STRONG,
          newPassword: STRONG,
          confirmPassword: STRONG,
        });
        expect(rejected.statusCode).toBe(401);
      }
      const staleRefresh = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: other.refreshToken },
      });
      expect(staleRefresh.statusCode).toBe(401);

      const relogin = await issueSession(ctx.prisma, stored as any);
      const accepted = await change(relogin.accessToken, {
        oldPassword: NEW_STRONG,
        newPassword: 'ThirdPassword99x',
        confirmPassword: 'ThirdPassword99x',
      });
      expect(accepted.statusCode).toBe(204);
    });

    it('rejects a wrong old password', async () => {
      const user = await seedUser(ctx.db);
      const { accessToken } = await issueSession(ctx.prisma, user);
      const res = await change(accessToken, {
        oldPassword: 'WrongPassword123',
        newPassword: NEW_STRONG,
        confirmPassword: NEW_STRONG,
      });
      expect(res.statusCode).toBe(400);
      expect(ctx.db.users[0].authVersion).toBe(0);
    });

    it('rejects a new password equal to the old one', async () => {
      const user = await seedUser(ctx.db);
      const { accessToken } = await issueSession(ctx.prisma, user);
      const res = await change(accessToken, {
        oldPassword: STRONG,
        newPassword: STRONG,
        confirmPassword: STRONG,
      });
      expect(res.statusCode).toBe(400);
      expect(ctx.db.users[0].authVersion).toBe(0);
    });

    it('rejects a weak or mismatched new password', async () => {
      const user = await seedUser(ctx.db);
      const { accessToken } = await issueSession(ctx.prisma, user);
      const weak = await change(accessToken, {
        oldPassword: STRONG,
        newPassword: 'weakpass',
        confirmPassword: 'weakpass',
      });
      const mismatch = await change(accessToken, {
        oldPassword: STRONG,
        newPassword: NEW_STRONG,
        confirmPassword: `${NEW_STRONG}x`,
      });
      expect(weak.statusCode).toBe(400);
      expect(mismatch.statusCode).toBe(400);
    });

    it('requires authentication', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/settings/password',
        payload: { oldPassword: STRONG, newPassword: NEW_STRONG, confirmPassword: NEW_STRONG },
      });
      expect(res.statusCode).toBe(401);
    });
  });
});

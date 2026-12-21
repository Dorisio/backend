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
    language: 'en',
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

    it('localizes the 401 message from the Accept-Language header', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/settings/password',
        headers: { 'accept-language': 'fr-FR,fr;q=0.9' },
        payload: { oldPassword: STRONG, newPassword: NEW_STRONG, confirmPassword: NEW_STRONG },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.message).toBe('Authentification requise');
      expect(res.json().error.code).toBe('UNAUTHORIZED');
    });

    it('localizes domain messages from the stored user preference', async () => {
      const user = await seedUser(ctx.db);
      Object.assign(user, { language: 'es' });
      const { accessToken } = await issueSession(ctx.prisma, user);
      const res = await change(accessToken, {
        oldPassword: 'WrongPassword123',
        newPassword: NEW_STRONG,
        confirmPassword: NEW_STRONG,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toBe('La contraseña actual es incorrecta');
    });
  });

  describe('language preference', () => {
    it('stores a supported language, audits it, and reports it back', async () => {
      const user = await seedUser(ctx.db);
      const { accessToken } = await issueSession(ctx.prisma, user);

      const before = await app.inject({
        method: 'GET',
        url: '/api/v1/settings/language',
        headers: bearer(accessToken),
      });
      expect(before.statusCode).toBe(200);
      const beforeBody = before.json().data;
      expect(beforeBody.language).toBe('en');
      expect(beforeBody.supportedLocales).toContain('ja');

      const update = await app.inject({
        method: 'PATCH',
        url: '/api/v1/settings/language',
        headers: bearer(accessToken),
        payload: { language: 'ja' },
      });
      expect(update.statusCode).toBe(200);
      expect(update.json().data.language).toBe('ja');
      expect(ctx.db.users[0].language).toBe('ja');
      expect(ctx.db.auditLogs).toContainEqual(
        expect.objectContaining({ action: 'user.language_change', userId: user.id })
      );

      const after = await app.inject({
        method: 'GET',
        url: '/api/v1/settings/language',
        headers: bearer(accessToken),
      });
      expect(after.json().data.language).toBe('ja');
    });

    it('rejects an unsupported language with a localized message', async () => {
      const user = await seedUser(ctx.db);
      Object.assign(user, { language: 'de' });
      const { accessToken } = await issueSession(ctx.prisma, user);
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/settings/language',
        headers: bearer(accessToken),
        payload: { language: 'klingon' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toBe('Die Anfragedaten sind ungültig');
      expect(ctx.db.users[0].language).toBe('de');
    });

    it('requires authentication to read or change the preference', async () => {
      const get = await app.inject({ method: 'GET', url: '/api/v1/settings/language' });
      const patch = await app.inject({
        method: 'PATCH',
        url: '/api/v1/settings/language',
        payload: { language: 'fr' },
      });
      expect(get.statusCode).toBe(401);
      expect(patch.statusCode).toBe(401);
    });
  });

  describe('registration language', () => {
    it('accepts an optional language and persists it on the user', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'lang@example.com', password: STRONG, language: 'de' },
      });
      expect(res.statusCode).toBe(201);
      expect(ctx.db.users[0].language).toBe('de');
    });

    it('localizes the duplicate email conflict from the Accept-Language header', async () => {
      const payload = { email: 'dup-lang@example.com', password: STRONG };
      await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload });
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        headers: { 'accept-language': 'de-DE' },
        payload,
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.message).toBe(
        'Diese E-Mail-Adresse ist bereits registriert'
      );
    });
  });
});

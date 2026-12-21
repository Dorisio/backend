import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authRoutes } from '../../routes/auth';
import { meRoutes } from '../../routes/me';
import { settingsRoutes } from '../../routes/settings';
import { issueSession } from '../../lib/auth-tokens';
import { hashPassword } from '../../utils/password';
import { buildApp, createTestDb } from './helpers';

const STRONG = 'CorrectHorse42battery';
const NEW_STRONG = 'NewerStaple77Battery';
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('integration: auth flow', () => {
  let app: any;
  let ctx: ReturnType<typeof createTestDb>;

  beforeEach(async () => {
    ctx = createTestDb();
    app = await buildApp(authRoutes(ctx.prisma), settingsRoutes(ctx.prisma), meRoutes(ctx.prisma));
  });

  afterEach(async () => {
    await app.close();
  });

  it('registers a user end-to-end: profile, token issuance, refresh, logout', async () => {
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'Ada@Example.com', password: STRONG, name: 'Ada' },
    });
    expect(registered.statusCode).toBe(201);
    expect(registered.json().data).toMatchObject({ email: 'ada@example.com', name: 'Ada', verified: false });
    expect(registered.json().data.password).toBeUndefined();
    expect(ctx.db.users).toHaveLength(1);
    expect(ctx.db.verificationTokens).toHaveLength(1);
    expect(ctx.db.auditLogs[0]).toMatchObject({ action: 'user.register', userId: ctx.db.users[0].id });

    // Login equivalent: sessions are minted by issueSession (no /auth/login route).
    const user = ctx.db.users[0];
    const tokens = await issueSession(ctx.prisma, user);
    expect(tokens.accessToken).toBeTruthy();
    expect(ctx.db.sessions).toHaveLength(1);

    // The trusted gateway header resolves the caller for profile reads.
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      headers: { 'x-user-id': user.id },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().data).toMatchObject({ id: user.id, email: 'ada@example.com' });

    // Refresh rotates the pair and blacklists the presented refresh token.
    const refreshed = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: tokens.refreshToken },
    });
    expect(refreshed.statusCode).toBe(200);
    const rotated = refreshed.json().data;
    expect(rotated.accessToken).not.toBe(tokens.accessToken);
    expect(ctx.db.blacklistedRefreshTokens).toHaveLength(1);

    const reuse = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: tokens.refreshToken },
    });
    expect(reuse.statusCode).toBe(401);

    // Logout blacklists the access token and revokes the session.
    const logout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: bearer(rotated.accessToken),
    });
    expect(logout.statusCode).toBe(204);
    expect(ctx.db.blacklistedTokens).toHaveLength(1);
    expect(ctx.db.sessions[0].revokedAt).toBeInstanceOf(Date);

    const reuseRefresh = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: rotated.refreshToken },
    });
    expect(reuseRefresh.statusCode).toBe(401);
  });

  it('rejects a duplicate registration', async () => {
    const payload = { email: 'dup@example.com', password: STRONG };
    await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload });
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { ...payload, email: 'DUP@example.com' },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(ctx.db.users).toHaveLength(1);
  });

  it('changes the password over HTTP and invalidates previously issued tokens', async () => {
    ctx.db.users.push({
      id: 'user_seed',
      email: 'seed@example.com',
      password: await hashPassword(STRONG),
      authVersion: 0,
      role: 'fan',
    });
    const tokens = await issueSession(ctx.prisma, ctx.db.users[0]);

    const changed = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/password',
      headers: bearer(tokens.accessToken),
      payload: { oldPassword: STRONG, newPassword: NEW_STRONG, confirmPassword: NEW_STRONG },
    });
    expect(changed.statusCode).toBe(204);
    expect(ctx.db.users[0].authVersion).toBe(1);
    expect(ctx.db.auditLogs).toContainEqual(
      expect.objectContaining({ action: 'user.password_change' })
    );

    // The old access token no longer matches the bumped authVersion.
    const stale = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/password',
      headers: bearer(tokens.accessToken),
      payload: { oldPassword: NEW_STRONG, newPassword: STRONG, confirmPassword: STRONG },
    });
    expect(stale.statusCode).toBe(401);
  });

  it('requires authentication for protected routes', async () => {
    const noIdentity = await app.inject({ method: 'GET', url: '/api/v1/me' });
    expect(noIdentity.statusCode).toBe(401);

    const noToken = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/password',
      payload: { oldPassword: STRONG, newPassword: NEW_STRONG, confirmPassword: NEW_STRONG },
    });
    expect(noToken.statusCode).toBe(401);
  });
});

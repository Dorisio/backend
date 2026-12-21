import Fastify from 'fastify';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { authenticate, createAuthPlugin, DEFAULT_PUBLIC_PATHS } from './auth-middleware';
import { config } from '../config/env';
import { ErrorCodes } from '../utils/errors';

function createPrisma(overrides: Record<string, any> = {}) {
  return {
    blacklistedToken: {
      findUnique: async () => null,
    },
    session: {
      findUnique: async () => ({ id: 'session-1', userId: 'user-1', revokedAt: null }),
    },
    user: {
      findUnique: async () => ({ authVersion: 1 }),
    },
    ...overrides,
  } as any;
}

function signAccessToken(claims: Partial<Record<string, unknown>> = {}) {
  return jwt.sign({ sid: 'session-1', av: 1, typ: 'access', ...claims }, config.JWT_SECRET, {
    subject: 'user-1',
    jwtid: 'jti-1',
    expiresIn: 300,
    algorithm: 'HS256',
  });
}

async function buildApp(options?: { publicPaths?: readonly string[] }) {
  const app = Fastify();
  const prisma = createPrisma();
  app.register(createAuthPlugin(prisma, options));

  app.get('/health', async () => ({ ok: true }));
  app.get('/protected', async (request) => ({
    userId: request.user?.id,
    sessionId: request.user?.sessionId,
  }));

  await app.ready();
  return app;
}

describe('authenticate middleware', () => {
  it('rejects missing token with 401 UNAUTHORIZED', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/protected' });

    expect(res.statusCode).toBe(401);
    const body = res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe(ErrorCodes.UNAUTHORIZED);
    await app.close();
  });

  it('rejects invalid token with 401', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/protected',
      headers: { authorization: 'Bearer not-a-real-token' },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe(ErrorCodes.UNAUTHORIZED);
    await app.close();
  });

  it('rejects blacklisted tokens with 401', async () => {
    const app = Fastify();
    const token = signAccessToken();
    const prisma = createPrisma({
      blacklistedToken: {
        findUnique: async ({ where }: any) =>
          where.token === token ? { token, expiresAt: new Date(Date.now() + 60_000) } : null,
      },
    });
    app.register(createAuthPlugin(prisma));
    app.get('/protected', async (request) => ({ userId: request.user?.id }));
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url: '/protected',
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('accepts a valid token and attaches user to the request', async () => {
    const app = Fastify();
    const token = signAccessToken();
    app.register(createAuthPlugin(createPrisma()));
    app.get('/protected', async (request) => ({
      userId: request.user?.id,
      sessionId: request.user?.sessionId,
      authUserId: request.auth?.userId,
    }));
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url: '/protected',
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      userId: 'user-1',
      sessionId: 'session-1',
      authUserId: 'user-1',
    });
    await app.close();
  });

  it('skips auth for public paths', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.close();
  });

  it('treats auth routes as public by default', async () => {
    const app = Fastify();
    app.register(createAuthPlugin(createPrisma()));
    app.post('/api/v1/auth/login', async () => ({ ok: true }));
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'a@b.co', password: 'x' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('supports custom public paths', async () => {
    const app = Fastify();
    app.register(
      createAuthPlugin(createPrisma(), { publicPaths: ['/health', '/readiness', '/open'] })
    );
    app.get('/open', async () => ({ open: true }));
    app.get('/protected', async () => ({ secret: true }));
    await app.ready();

    const open = await app.inject({ method: 'GET', url: '/open' });
    expect(open.statusCode).toBe(200);

    const closed = await app.inject({ method: 'GET', url: '/protected' });
    expect(closed.statusCode).toBe(401);
    await app.close();
  });

  it('exposes default public paths including health and readiness', () => {
    expect(DEFAULT_PUBLIC_PATHS).toContain('/health');
    expect(DEFAULT_PUBLIC_PATHS).toContain('/readiness');
  });

  it('works as a route-level preHandler via authenticate()', async () => {
    const app = Fastify();
    const token = signAccessToken();
    app.get(
      '/route-level',
      { preHandler: authenticate(createPrisma()) },
      async (request) => ({ userId: request.user?.id })
    );
    await app.ready();

    const denied = await app.inject({ method: 'GET', url: '/route-level' });
    expect(denied.statusCode).toBe(401);

    const allowed = await app.inject({
      method: 'GET',
      url: '/route-level',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().userId).toBe('user-1');
    await app.close();
  });
});

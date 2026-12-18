import Fastify from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { getRateLimitStats, registerRateLimit, resetRateLimitStats } from './rate-limit';

describe('Rate limit middleware (#374)', () => {
  beforeEach(() => {
    resetRateLimitStats();
  });

  it('enforces public, authenticated, and sensitive route limits with 429 and Retry-After', async () => {
    const app = Fastify();
    await registerRateLimit(app, {
      enabled: true,
      store: 'memory',
      policies: {
        public: { max: 2, timeWindowMs: 60_000 },
        authenticated: { max: 4, timeWindowMs: 60_000 },
        sensitive: { max: 1, timeWindowMs: 60_000 },
      },
    });

    app.get('/health', async () => ({ status: 'ok' }));
    app.get('/api/v1/public-test', async () => ({ ok: true }));
    app.post('/api/v1/auth/login', async () => ({ ok: true }));

    // Public route: 2 allowed, 3rd returns 429 with Retry-After
    expect((await app.inject({ method: 'GET', url: '/api/v1/public-test' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/public-test' })).statusCode).toBe(200);
    const publicBlocked = await app.inject({ method: 'GET', url: '/api/v1/public-test' });
    expect(publicBlocked.statusCode).toBe(429);
    expect(publicBlocked.headers['retry-after']).toBeDefined();

    // Authenticated requests get higher limit (4 allowed, 5th returns 429)
    for (let i = 0; i < 4; i += 1) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/public-test',
        headers: { 'x-user-id': 'user-1' },
      });
      expect(res.statusCode).toBe(200);
    }
    const authBlocked = await app.inject({
      method: 'GET',
      url: '/api/v1/public-test',
      headers: { 'x-user-id': 'user-1' },
    });
    expect(authBlocked.statusCode).toBe(429);
    expect(authBlocked.headers['retry-after']).toBeDefined();

    // Sensitive route: 1 allowed, 2nd returns 429 with Retry-After
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/login' })).statusCode).toBe(200);
    const sensitiveBlocked = await app.inject({ method: 'POST', url: '/api/v1/auth/login' });
    expect(sensitiveBlocked.statusCode).toBe(429);
    expect(sensitiveBlocked.headers['retry-after']).toBeDefined();

    // Exempt health route is never throttled
    for (let i = 0; i < 5; i += 1) {
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    }

    // Violations are tracked
    const stats = getRateLimitStats();
    expect(stats.totalViolations).toBe(3);
  });
});

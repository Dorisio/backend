import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  createSecurityHeadersPlugin,
  HSTS_MAX_AGE,
  securityHeadersPlugin,
} from './security-headers';

async function buildApp(options?: Parameters<typeof createSecurityHeadersPlugin>[0]) {
  const app = Fastify();
  await app.register(createSecurityHeadersPlugin(options));
  app.get('/ping', async () => ({ ok: true }));
  app.options('/ping', async () => ({ ok: true }));
  await app.ready();
  return app;
}

describe('security headers middleware', () => {
  it('sets standard security headers on responses', async () => {
    const app = await buildApp({ hsts: false });
    const res = await app.inject({ method: 'GET', url: '/ping' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    await app.close();
  });

  it('omits HSTS when not in production', async () => {
    const app = await buildApp({ hsts: false });
    const res = await app.inject({ method: 'GET', url: '/ping' });

    expect(res.headers['strict-transport-security']).toBeUndefined();
    await app.close();
  });

  it('sends HSTS with a 1-year max-age when enabled', async () => {
    const app = await buildApp({ hsts: true });
    const res = await app.inject({ method: 'GET', url: '/ping' });

    expect(res.headers['strict-transport-security']).toBe(
      `max-age=${HSTS_MAX_AGE}; includeSubDomains; preload`
    );
    expect(HSTS_MAX_AGE).toBe(31_536_000);
    await app.close();
  });

  it('handles CORS preflight OPTIONS requests with security headers', async () => {
    const app = await buildApp({ hsts: false });
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/ping',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'GET',
      },
    });

    // Helmet does not block preflight; status is handled by route/cors.
    expect(res.statusCode).toBeLessThan(500);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    await app.close();
  });

  it('exports a default plugin instance', () => {
    expect(typeof securityHeadersPlugin).toBe('function');
  });

  it('allows disabling CSP via options', async () => {
    const app = await buildApp({ hsts: false, contentSecurityPolicy: false });
    const res = await app.inject({ method: 'GET', url: '/ping' });

    expect(res.headers['content-security-policy']).toBeUndefined();
    expect(res.headers['x-frame-options']).toBe('DENY');
    await app.close();
  });
});

import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { createCorsPlugin, DEFAULT_DEV_ORIGINS, isOriginAllowed, resolveAllowedOrigins } from './cors';

async function buildTestApp(options?: Parameters<typeof createCorsPlugin>[0]) {
  const app = Fastify();
  await app.register(createCorsPlugin(options));
  app.get('/ping', async () => ({ ok: true }));
  await app.ready();
  return app;
}

describe('resolveAllowedOrigins', () => {
  it('parses, trims, and normalizes comma-separated origins', () => {
    const allowed = resolveAllowedOrigins(' https://app.example.com/ , https://admin.example.com ', {
      credentials: true,
      nodeEnv: 'production',
    });

    expect(allowed).toEqual(new Set(['https://app.example.com', 'https://admin.example.com']));
  });

  it('rejects wildcard origin when credentials are enabled', () => {
    expect(() =>
      resolveAllowedOrigins('*', {
        credentials: true,
        nodeEnv: 'development',
      }),
    ).toThrow(/wildcard origin/i);

    expect(() =>
      resolveAllowedOrigins('https://app.example.com,*', {
        credentials: true,
        nodeEnv: 'production',
      }),
    ).toThrow(/wildcard origin/i);
  });

  it('fails closed in production when CORS_ORIGINS is unset', () => {
    const allowed = resolveAllowedOrigins(undefined, {
      credentials: true,
      nodeEnv: 'production',
    });

    expect(allowed.size).toBe(0);
  });

  it('uses explicit local dev defaults in non-production when unset', () => {
    const allowed = resolveAllowedOrigins(undefined, {
      credentials: true,
      nodeEnv: 'development',
    });

    expect(allowed).toEqual(new Set(DEFAULT_DEV_ORIGINS));
  });
});

describe('isOriginAllowed', () => {
  const allowed = new Set(['https://app.example.com']);

  it('allows exact normalized match', () => {
    expect(isOriginAllowed('https://app.example.com', allowed)).toBe(true);
    expect(isOriginAllowed('https://app.example.com/', allowed)).toBe(true);
  });

  it('rejects unauthorized, spoofed, and non-http origins', () => {
    expect(isOriginAllowed('https://evil.com', allowed)).toBe(false);
    expect(isOriginAllowed('https://app.example.com.evil.com', allowed)).toBe(false);
    expect(isOriginAllowed('https://evil-app.example.com', allowed)).toBe(false);
    expect(isOriginAllowed('http://app.example.com', allowed)).toBe(false);
    expect(isOriginAllowed('javascript:alert(1)', allowed)).toBe(false);
    expect(isOriginAllowed('*', allowed)).toBe(false);
  });
});

describe('corsPlugin HTTP behavior', () => {
  it('allows authorized cross-origin requests with credentials headers', async () => {
    const app = await buildTestApp({
      rawOrigins: 'https://app.example.com',
      credentials: true,
      maxAge: 600,
      nodeEnv: 'production',
    });

    const res = await app.inject({
      method: 'GET',
      url: '/ping',
      headers: { origin: 'https://app.example.com' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(res.headers['access-control-allow-credentials']).toBe('true');

    await app.close();
  });

  it('rejects unauthorized origins with 403 and exposes no CORS/credentials headers', async () => {
    const app = await buildTestApp({
      rawOrigins: 'https://app.example.com',
      credentials: true,
      maxAge: 600,
      nodeEnv: 'production',
    });

    const res = await app.inject({
      method: 'GET',
      url: '/ping',
      headers: { origin: 'https://evil.com' },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'Origin not allowed' });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();

    await app.close();
  });

  it('rejects preflight OPTIONS from unauthorized origins with 403', async () => {
    const app = await buildTestApp({
      rawOrigins: 'https://app.example.com',
      credentials: true,
      maxAge: 600,
      nodeEnv: 'production',
    });

    const res = await app.inject({
      method: 'OPTIONS',
      url: '/ping',
      headers: {
        origin: 'https://evil.com',
        'access-control-request-method': 'GET',
      },
    });

    expect(res.statusCode).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();

    await app.close();
  });

  it('allows preflight OPTIONS from authorized origins with 204', async () => {
    const app = await buildTestApp({
      rawOrigins: 'https://app.example.com',
      credentials: true,
      maxAge: 600,
      nodeEnv: 'production',
    });

    const res = await app.inject({
      method: 'OPTIONS',
      url: '/ping',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'POST',
      },
    });

    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-max-age']).toBe('600');

    await app.close();
  });

  it('allows requests without an Origin header (same-origin / server-to-server)', async () => {
    const app = await buildTestApp({
      rawOrigins: 'https://app.example.com',
      credentials: true,
      maxAge: 600,
      nodeEnv: 'production',
    });

    const res = await app.inject({
      method: 'GET',
      url: '/ping',
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();

    await app.close();
  });
});

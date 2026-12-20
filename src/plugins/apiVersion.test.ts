import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  apiVersionPlugin,
  CURRENT_API_VERSION,
  DEFAULT_MIGRATION_GUIDE_URL,
  parseApiVersion,
} from './apiVersion';
import { formatSuccess } from '../types/response';

describe('API versioning middleware (#325)', () => {
  it('parses valid version strings and rejects unsupported ones', () => {
    expect(parseApiVersion('v1')).toBe('v1');
    expect(parseApiVersion('1')).toBe('v1');
    expect(parseApiVersion('V2')).toBe('v2');
    expect(parseApiVersion('2')).toBe('v2');
    expect(parseApiVersion('v99')).toBeNull();
    expect(parseApiVersion(undefined)).toBeNull();
  });

  it('adds X-API-Version header and body metadata for current version by default', async () => {
    const app = Fastify();
    await app.register(apiVersionPlugin);
    app.get('/api/v2/ping', async (request) =>
      formatSuccess({ pong: true, resolved: request.apiVersion })
    );

    const res = await app.inject({ method: 'GET', url: '/api/v2/ping' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-api-version']).toBe(CURRENT_API_VERSION);
    expect(res.headers['x-api-version-deprecated']).toBeUndefined();
    expect(res.headers['warning']).toBeUndefined();

    const body = res.json();
    expect(body.data).toEqual({ pong: true, resolved: 'v2' });
    expect(body.meta).toEqual({ apiVersion: 'v2' });
  });

  it('returns deprecation headers, migration guide URL, and warning metadata for v1', async () => {
    const app = Fastify();
    await app.register(apiVersionPlugin);
    app.get('/api/v1/creators', async () => formatSuccess({ items: [] }));

    const res = await app.inject({ method: 'GET', url: '/api/v1/creators' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-api-version']).toBe('v1');
    expect(res.headers['x-api-version-deprecated']).toBe('true');
    expect(res.headers['x-api-migration-guide']).toBe(DEFAULT_MIGRATION_GUIDE_URL);
    expect(res.headers['deprecation']).toBe('true');
    expect(res.headers['link']).toContain(DEFAULT_MIGRATION_GUIDE_URL);
    expect(res.headers['warning']).toContain('v1');
    expect(res.headers['warning']).toContain(DEFAULT_MIGRATION_GUIDE_URL);

    const body = res.json();
    expect(body.meta).toMatchObject({
      apiVersion: 'v1',
      deprecated: true,
      migrationGuideUrl: DEFAULT_MIGRATION_GUIDE_URL,
    });
    expect(body.meta.warning).toContain(DEFAULT_MIGRATION_GUIDE_URL);
  });

  it('negotiates version from API-Version and Accept headers', async () => {
    const app = Fastify();
    await app.register(apiVersionPlugin);
    app.get('/status', async (request) => formatSuccess({ version: request.apiVersion }));

    const v1HeaderRes = await app.inject({
      method: 'GET',
      url: '/status',
      headers: { 'api-version': '1' },
    });
    expect(v1HeaderRes.headers['x-api-version']).toBe('v1');
    expect(v1HeaderRes.headers['x-api-version-deprecated']).toBe('true');

    const acceptRes = await app.inject({
      method: 'GET',
      url: '/status',
      headers: { accept: 'application/vnd.dorisio.v2+json' },
    });
    expect(acceptRes.headers['x-api-version']).toBe('v2');
    expect(acceptRes.headers['x-api-version-deprecated']).toBeUndefined();
  });

  it('returns 400 with X-API-Version header when an unsupported API-Version is sent', async () => {
    const app = Fastify();
    await app.register(apiVersionPlugin);
    app.get('/status', async () => formatSuccess({ ok: true }));

    const res = await app.inject({
      method: 'GET',
      url: '/status',
      headers: { 'api-version': 'v99' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['x-api-version']).toBe(CURRENT_API_VERSION);
    const body = res.json();
    expect(body.success).toBe(false);
    expect(body.meta.apiVersion).toBe(CURRENT_API_VERSION);
  });
});

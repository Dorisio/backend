import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { isValidIdFormat, validateIdParams } from './validation';

describe('isValidIdFormat', () => {
  it('accepts UUIDs and cuids but rejects malformed identifiers', () => {
    expect(isValidIdFormat('123e4567-e89b-12d3-a456-426614174000')).toBe(true);
    expect(isValidIdFormat('c' + 'a1b2c3d4e5'.repeat(3))).toBe(true); // cuid-shaped
    expect(isValidIdFormat('not-a-uuid')).toBe(false);
    expect(isValidIdFormat('nope')).toBe(false);
    expect(isValidIdFormat('')).toBe(false);
    expect(isValidIdFormat('c<svg onload=alert(1)>')).toBe(false);
    expect(isValidIdFormat(undefined)).toBe(false);
    expect(isValidIdFormat(42)).toBe(false);
  });
});

describe('validateIdParams hook', () => {
  async function app() {
    const instance = Fastify();
    instance.addHook('preHandler', validateIdParams);
    instance.get('/api/v1/things/:id', async () => ({ ok: true }));
    instance.put('/api/v1/things/:id', async () => ({ ok: true }));
    instance.delete('/api/v1/things/:id', async () => ({ ok: true }));
    instance.get('/api/v1/creators/:username', async () => ({ ok: true }));
    await instance.ready();
    return instance;
  }

  const VALID = '123e4567-e89b-12d3-a456-426614174000';

  it('rejects malformed IDs on GET, PUT and DELETE before the handler runs', async () => {
    const instance = await app();
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const res = await instance.inject({ method, url: '/api/v1/things/not-a-uuid' });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid id format' },
      });
      expect(res.json().error.details.issues[0].path).toBe('id');
    }
  });

  it('lets well-formed IDs and non-ID params through', async () => {
    const instance = await app();
    expect((await instance.inject(`/api/v1/things/${VALID}`)).statusCode).toBe(200);
    expect((await instance.inject('/api/v1/creators/some-username')).statusCode).toBe(200);
  });
});

describe('validateIdParams on production route plugins', () => {
  it('rejects malformed webhook IDs before HMAC verification', async () => {
    const { webhookRoutes } = await import('../routes/webhooks-incoming');
    const instance = Fastify();
    await instance.register(webhookRoutes({ webhook: { findUnique: async () => null } } as any));
    const res = await instance.inject({
      method: 'POST',
      url: '/api/v1/webhooks/incoming/not-a-uuid',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects malformed media IDs on PUT before auth or storage runs', async () => {
    const { creatorOperationsRoutes } = await import('../routes/creator-operations');
    const instance = Fastify();
    await instance.register(creatorOperationsRoutes({} as any));
    const res = await instance.inject({
      method: 'PUT',
      url: '/api/v1/media/not-a-uuid/content',
      payload: { content: '' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details.issues[0].path).toBe('mediaId');
  });

  it('rejects malformed wallet-flag IDs on the platform routes', async () => {
    const { platformRoutes } = await import('../routes/platform');
    const instance = Fastify();
    await instance.register(platformRoutes({} as any));
    const res = await instance.inject({
      method: 'POST',
      url: '/api/v1/moderation/wallet-flags/not-a-uuid/resolve',
      payload: { reason: 'false positive' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});

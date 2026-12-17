import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_BODY_LIMIT_BYTES } from '../../config/body-limit';

function buildApp(): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: DEFAULT_BODY_LIMIT_BYTES });
  app.setErrorHandler((error, _request, reply) => {
    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.status(413).send({
        error: 'PAYLOAD_TOO_LARGE',
        message: 'The request payload is too large',
      });
    }
    return reply.status(error.statusCode && error.statusCode >= 400 ? error.statusCode : 500).send({
      error: error.message,
    });
  });
  app.post('/api/v1/echo', async () => ({ ok: true }));
  return app;
}

describe('request body size limits (issue #231)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = buildApp();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('accepts a body under the limit', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { amount: 100 },
    });
    expect(response.statusCode).toBe(200);
  });

  it('rejects an oversized body with 413 and a canonical code', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { blob: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES + 1024) },
    });
    expect(response.statusCode).toBe(413);
    expect(response.json().error).toBe('PAYLOAD_TOO_LARGE');
  });

  it('does not leak the framework error code', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { blob: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES + 1024) },
    });
    expect(JSON.stringify(response.json())).not.toContain('FST_ERR_CTP');
  });
});

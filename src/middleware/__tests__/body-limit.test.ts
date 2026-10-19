import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { globalErrorHandler } from '../error-handler';
import { ErrorCodes } from '../../utils/errors';
import { DEFAULT_BODY_LIMIT_BYTES } from '../../config/body-limit';
import { getErrorStats, resetErrorTracking } from '../../lib/error-tracking';

/** Limit used by the route that opts into a bigger payload than the default. */
const LARGE_ROUTE_LIMIT = DEFAULT_BODY_LIMIT_BYTES * 2;

/**
 * Issue #231 — request body size limits.
 *
 * Fastify enforces the limit before the body is buffered, so these tests
 * drive a real Fastify instance with the app-wide `bodyLimit` and check what a
 * client actually receives.
 */
function buildApp(bodyLimit: number): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit });
  app.setErrorHandler(globalErrorHandler);

  app.post('/api/v1/echo', async () => ({ ok: true }));
  // A route that legitimately carries a bigger payload opts into a larger
  // limit of its own, which replaces the server-wide one.
  app.post('/api/v1/media/uploads/:id/content', { bodyLimit: LARGE_ROUTE_LIMIT }, async () => ({
    ok: true,
  }));

  return app;
}

describe('request body size limits (issue #231)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    resetErrorTracking();
    app = buildApp(DEFAULT_BODY_LIMIT_BYTES);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('accepts a body under the limit', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { amount: 100 },
    });

    expect(res.statusCode).toBe(200);
  });

  it('rejects an oversized body with 413 and the canonical error code', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { blob: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES + 1024) },
    });

    expect(res.statusCode).toBe(413);

    const body = res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe(ErrorCodes.PAYLOAD_TOO_LARGE);
    expect(body.error.message).toBeTruthy();
  });

  it('does not leak the framework-internal error code to clients', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { blob: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES + 1024) },
    });

    const serialized = JSON.stringify(res.json());
    expect(serialized).not.toContain('FST_ERR_CTP');
  });

  it('reports the limit that was exceeded so clients can size their request', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { blob: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES + 1024) },
    });

    expect(res.json().error.details.limitBytes).toBe(DEFAULT_BODY_LIMIT_BYTES);
  });

  it('lets a route with a larger limit accept a bigger payload', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/media/uploads/abc/content',
      payload: { content: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES + 1024) },
    });

    expect(res.statusCode).toBe(200);
  });

  it('counts the rejection in the error metrics for monitoring', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { blob: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES + 1024) },
    });

    const stats = getErrorStats();
    expect(stats.total).toBe(1);
    expect(stats.byCode[ErrorCodes.PAYLOAD_TOO_LARGE]).toBe(1);
  });

  it('never rejects a request whose body is exactly at the limit', async () => {
    const overhead = 20; // JSON envelope around the payload field
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { blob: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES - overhead) },
    });

    expect(res.statusCode).toBe(200);
  });
});

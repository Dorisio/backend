import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { installRequestLogging, type AccessLogger } from './request-logging';
import {
  generateRequestId,
  installRequestId,
  requestIdGenReqId,
  resolveRequestId,
} from './request-id';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createCapture(): { entries: any[]; log: AccessLogger } {
  const entries: any[] = [];
  const log: AccessLogger = {
    info: (obj) => entries.push(obj),
    error: (obj) => entries.push(obj),
  };
  return { entries, log };
}

async function buildApp(log?: AccessLogger) {
  const app = Fastify({ genReqId: requestIdGenReqId, disableRequestLogging: true });
  installRequestId(app);
  if (log) installRequestLogging(app, { log });
  app.get('/ok', async () => ({ ok: true }));
  app.post('/bad', async (_request, reply) =>
    reply.status(400).send({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'The request data is invalid' },
      timestamp: new Date().toISOString(),
    })
  );
  await app.ready();
  return app;
}

describe('request id resolution', () => {
  it('prefers X-Request-ID over X-Correlation-ID', () => {
    expect(resolveRequestId({ 'x-request-id': 'abc', 'x-correlation-id': 'def' })).toBe('abc');
    expect(resolveRequestId({ 'x-correlation-id': 'def' })).toBe('def');
    expect(resolveRequestId({})).toBeNull();
  });

  it('rejects empty, non-string, and oversized values', () => {
    expect(resolveRequestId({ 'x-request-id': '   ' })).toBeNull();
    expect(resolveRequestId({ 'x-request-id': 42 })).toBeNull();
    expect(resolveRequestId({ 'x-request-id': 'x'.repeat(201) })).toBeNull();
    expect(resolveRequestId({ 'x-request-id': ['first', 'second'] })).toBe('first');
  });

  it('generates a UUID4 when the caller supplied nothing', () => {
    expect(requestIdGenReqId({ headers: {} })).toMatch(UUID_RE);
    expect(generateRequestId()).toMatch(UUID_RE);
  });
});

describe('request tracing middleware', () => {
  it('assigns a unique UUID4 request id when no header is provided', async () => {
    const app = await buildApp();
    const first = await app.inject({ method: 'GET', url: '/ok' });
    const second = await app.inject({ method: 'GET', url: '/ok' });

    expect(first.headers['x-request-id']).toMatch(UUID_RE);
    expect(second.headers['x-request-id']).toMatch(UUID_RE);
    expect(first.headers['x-request-id']).not.toBe(second.headers['x-request-id']);
    await app.close();
  });

  it('honors the caller-supplied X-Request-ID and X-Correlation-ID', async () => {
    const app = await buildApp();

    const withRequestId = await app.inject({
      method: 'GET',
      url: '/ok',
      headers: { 'x-request-id': 'client-req-1' },
    });
    expect(withRequestId.headers['x-request-id']).toBe('client-req-1');

    const withCorrelation = await app.inject({
      method: 'GET',
      url: '/ok',
      headers: { 'x-correlation-id': 'corr-9' },
    });
    expect(withCorrelation.headers['x-request-id']).toBe('corr-9');
    await app.close();
  });

  it('returns the request id in error responses, header and body', async () => {
    const app = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/bad',
      headers: { 'x-request-id': 'err-req-7' },
      payload: { nope: true },
    });

    expect(res.statusCode).toBe(400);
    expect(res.headers['x-request-id']).toBe('err-req-7');
    expect(res.json().requestId).toBe('err-req-7');
    await app.close();
  });

  it('leaves successful responses untouched apart from the id header', async () => {
    const app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/ok' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(res.headers['x-request-id']).toBeTruthy();
    await app.close();
  });

  it('correlates the response request id with the access log entry', async () => {
    const { entries, log } = createCapture();
    const app = await buildApp(log);

    const res = await app.inject({
      method: 'GET',
      url: '/ok',
      headers: { 'x-request-id': 'trace-me-42' },
    });

    const requestId = res.headers['x-request-id'];
    expect(requestId).toBe('trace-me-42');
    expect(entries).toHaveLength(1);
    expect(entries[0].requestId).toBe(requestId);
    await app.close();
  });
});

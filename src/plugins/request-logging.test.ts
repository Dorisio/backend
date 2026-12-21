import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { issueSession } from '../lib/auth-tokens';
import {
  installRequestLogging,
  redactSensitiveFields,
  type AccessLogger,
} from './request-logging';
import { installRequestId, requestIdGenReqId } from './request-id';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createCapture(): { entries: Array<{ level: string; entry: any }>; log: AccessLogger } {
  const entries: Array<{ level: string; entry: any }> = [];
  const log: AccessLogger = {
    info: (obj) => entries.push({ level: 'info', entry: obj }),
    error: (obj) => entries.push({ level: 'error', entry: obj }),
  };
  return { entries, log };
}

async function buildApp(log: AccessLogger) {
  const app = Fastify({ genReqId: requestIdGenReqId, disableRequestLogging: true });
  installRequestId(app);
  installRequestLogging(app, { log });
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/readiness', async () => ({ status: 'ready' }));
  app.get('/ok', async () => ({ ok: true }));
  app.get('/fail', async (_request, reply) => reply.status(500).send({ error: 'boom' }));
  app.post('/echo', async (request) => ({ received: request.body }));
  await app.ready();
  return app;
}

describe('request/response logging middleware', () => {
  it('logs method, path, status, duration, ip and request id for every request', async () => {
    const { entries, log } = createCapture();
    const app = await buildApp(log);

    const res = await app.inject({ method: 'GET', url: '/ok' });
    expect(res.statusCode).toBe(200);

    expect(entries).toHaveLength(1);
    const entry = entries[0].entry;
    expect(entries[0].level).toBe('info');
    expect(entry.method).toBe('GET');
    expect(entry.path).toBe('/ok');
    expect(entry.status).toBe(200);
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    expect(entry.ip).toBeTruthy();
    expect(entry.requestId).toBe(res.headers['x-request-id']);
    await app.close();
  });

  it('skips health checks', async () => {
    const { entries, log } = createCapture();
    const app = await buildApp(log);

    await app.inject({ method: 'GET', url: '/health' });
    await app.inject({ method: 'GET', url: '/readiness' });
    expect(entries).toHaveLength(0);
    await app.close();
  });

  it('logs 5xx responses at error level and others at info', async () => {
    const { entries, log } = createCapture();
    const app = await buildApp(log);

    await app.inject({ method: 'GET', url: '/ok' });
    await app.inject({ method: 'GET', url: '/fail' });

    expect(entries.map((e) => e.level)).toEqual(['info', 'error']);
    expect(entries[1].entry.status).toBe(500);
    await app.close();
  });

  it('redacts sensitive fields in logged request bodies', async () => {
    const { entries, log } = createCapture();
    const app = await buildApp(log);

    await app.inject({
      method: 'POST',
      url: '/echo',
      payload: {
        email: 'ada@example.com',
        password: 'hunter2',
        token: 'abc123',
        card: '4111111111111111',
        profile: { secret: 'shh', displayName: 'Ada' },
        note: 'keep me',
      },
    });

    expect(entries).toHaveLength(1);
    expect(entries[0].entry.body).toEqual({
      email: 'ada@example.com',
      password: '[REDACTED]',
      token: '[REDACTED]',
      card: '[REDACTED]',
      profile: { secret: '[REDACTED]', displayName: 'Ada' },
      note: 'keep me',
    });
    await app.close();
  });

  it('redacts sensitive keys at any depth without touching other values', () => {
    expect(
      redactSensitiveFields({
        a: 1,
        nested: [{ clientSecret: 'k' }, { safe: 'v' }],
        myTokenValue: 'x',
      })
    ).toEqual({
      a: 1,
      nested: [{ clientSecret: '[REDACTED]' }, { safe: 'v' }],
      myTokenValue: '[REDACTED]',
    });
  });

  it('logs the authenticated user id from a bearer token or gateway header', async () => {
    const { entries, log } = createCapture();
    const app = await buildApp(log);
    const prisma: any = { session: { create: async () => ({}) } };
    const { accessToken } = await issueSession(prisma, { id: 'user_token', authVersion: 0 });

    await app.inject({ method: 'GET', url: '/ok', headers: { 'x-user-id': 'user_gateway' } });
    await app.inject({
      method: 'GET',
      url: '/ok',
      headers: { authorization: `Bearer ${accessToken}` },
    });

    expect(entries[0].entry.userId).toBe('user_gateway');
    expect(entries[1].entry.userId).toBe('user_token');
    await app.close();
  });

  it('finds the caller-supplied request id in the log entry', async () => {
    const { entries, log } = createCapture();
    const app = await buildApp(log);

    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'x-request-id': 'corr-abc-123' },
      payload: { hello: 'world' },
    });

    expect(res.headers['x-request-id']).toBe('corr-abc-123');
    expect(entries[0].entry.requestId).toBe('corr-abc-123');
    await app.close();
  });
});

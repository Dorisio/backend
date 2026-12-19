import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { comparePasswords } from '../utils/password';
import { resetConfigCache } from '../config/loader';
import { emailVerificationRoutes } from './email-verification';

// Route integration fixture: real Fastify, validation, password hashing, token generation,
// email rendering and HTTP transport adapter; only persistence and the provider are replaced.
function database() {
  const state = { users: [] as any[], tokens: [] as any[], audits: [] as any[] };
  function matches(row: any, where: any): boolean {
    return Object.entries(where).every(([key, value]: [string, any]) =>
      value && typeof value === 'object' && 'gt' in value ? row[key] > value.gt : row[key] === value
    );
  }
  const client = {
    user: {
      create: vi.fn(async ({ data, select }) => {
        if (state.users.some((user) => user.email === data.email)) throw { code: 'P2002' };
        const user = { id: `user-${state.users.length + 1}`, name: null, ...data };
        state.users.push(user);
        return Object.fromEntries(Object.keys(select).map((key) => [key, user[key]]));
      }),
      findUnique: vi.fn(async ({ where }) => state.users.find((user) => matches(user, where))),
      updateMany: vi.fn(async ({ where, data }) => {
        const rows = state.users.filter((user) => matches(user, where));
        rows.forEach((user) => Object.assign(user, data));
        return { count: rows.length };
      }),
    },
    verificationToken: {
      create: vi.fn(async ({ data }) => {
        const token = { id: `token-${state.tokens.length + 1}`, used: false, ...data };
        state.tokens.push(token);
        return token;
      }),
      findUnique: vi.fn(async ({ where }) => state.tokens.find((token) => matches(token, where))),
      updateMany: vi.fn(async ({ where, data }) => {
        const rows = state.tokens.filter((token) => matches(token, where));
        rows.forEach((token) => Object.assign(token, data));
        return { count: rows.length };
      }),
    },
    auditLog: {
      create: vi.fn(async ({ data }) => {
        state.audits.push(data);
        return data;
      }),
    },
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => {
      const before = structuredClone(state);
      try {
        return await run(client);
      } catch (error) {
        Object.assign(state, before);
        throw error;
      }
    }),
  };
  return { state, client, prisma: client as unknown as PrismaClient };
}

describe('signup email verification workflow', () => {
  let app: FastifyInstance;
  let db: ReturnType<typeof database>;
  let provider: ReturnType<typeof vi.fn>;
  const logs: string[] = [];
  const signup = { email: 'Alice@Example.com', password: 'correct horse battery', name: 'Alice' };

  beforeEach(async () => {
    resetConfigCache();
    vi.stubEnv('SENDGRID_API_KEY', 'test-provider-key');
    vi.stubEnv('EMAIL_FROM', 'hello@dorisio.example');
    vi.stubEnv('EMAIL_VERIFICATION_BASE_URL', 'https://api.dorisio.example');
    vi.stubEnv('EMAIL_VERIFICATION_TTL_SECONDS', '86400');
    vi.stubEnv('FEATURE_EMAIL_VERIFICATION', 'true');
    provider = vi.fn().mockResolvedValue({ status: 202 });
    vi.stubGlobal('fetch', provider);
    db = database();
    logs.length = 0;
    app = Fastify({ logger: { stream: { write: (line: string) => logs.push(line) } } });
    await app.register(emailVerificationRoutes(db.prisma));
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetConfigCache();
  });

  async function register() {
    return app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: signup });
  }

  function emailedLink(): URL {
    const payload = JSON.parse(provider.mock.calls.at(-1)![1].body);
    return new URL(payload.content[0].value.match(/https:\/\/\S+/)[0]);
  }

  it('registers, sends a branded link, verifies its user and consumes the token exactly once', async () => {
    const before = Date.now();
    const registered = await register();
    expect(registered.statusCode).toBe(201);
    expect(registered.json()).toEqual({
      user: { id: 'user-1', name: 'Alice', email: 'alice@example.com', verified: false },
      verificationRequired: true,
      verificationEmailSent: true,
    });
    expect(await comparePasswords(signup.password, db.state.users[0].password)).toBe(true);
    const link = emailedLink();
    expect(link.origin).toBe('https://api.dorisio.example');
    const raw = link.pathname.split('/').pop()!;
    expect(db.state.tokens[0].token).toBe(createHash('sha256').update(raw).digest('hex'));
    expect(db.state.tokens[0].token).not.toBe(raw);
    expect(db.state.tokens[0].expiresAt.getTime()).toBeGreaterThanOrEqual(before + 86400000);
    expect(db.state.tokens[0].expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 86400000);
    const [endpoint, request] = provider.mock.calls[0];
    expect(endpoint).toBe('https://api.sendgrid.com/v3/mail/send');
    expect(request.headers.Authorization).toBe('Bearer test-provider-key');
    const mail = JSON.parse(request.body);
    expect(mail.personalizations[0].to).toEqual([{ email: 'alice@example.com' }]);
    expect(mail.from.name).toBe('Dorisio');
    expect(mail.content[1].value).toContain(link.toString());
    expect(mail.content[0].value).toContain(db.state.tokens[0].expiresAt.toISOString());

    const verified = await app.inject(link.pathname);
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toEqual({ verified: true });
    expect(verified.headers['cache-control']).toBe('no-store');
    expect(db.state.users[0].verified).toBe(true);
    expect(db.state.tokens[0].used).toBe(true);
    expect((await app.inject(link.pathname)).statusCode).toBe(400);
    expect(db.state.audits.map((entry) => entry.action)).toEqual([
      'email.verification.requested',
      'email.verification.sent',
      'email.verified',
    ]);
    expect(JSON.stringify(db.state.audits)).not.toContain(raw);
    expect(logs.join('')).not.toContain(raw);
    expect(registered.body).not.toContain(raw);
    expect(registered.body).not.toContain(signup.password);
  });

  it.each(['expired', 'used', 'changed-email', 'missing-user', 'unknown', 'malformed'])(
    'rejects a %s token without verifying the user',
    async (kind) => {
      await register();
      let url = emailedLink().pathname;
      if (kind === 'expired') db.state.tokens[0].expiresAt = new Date(Date.now());
      if (kind === 'used') db.state.tokens[0].used = true;
      if (kind === 'changed-email') db.state.users[0].email = 'new@example.com';
      if (kind === 'missing-user') db.state.tokens[0].userId = null;
      if (kind === 'unknown') url = `/api/v1/auth/verify-email/${'a'.repeat(64)}`;
      if (kind === 'malformed') url = '/api/v1/auth/verify-email/not-a-token';
      const result = await app.inject(url);
      expect(result.statusCode).toBe(400);
      expect(db.state.users[0].verified).toBe(false);
      expect(db.state.tokens[0].used).toBe(kind === 'used');
      expect(db.state.audits.some((entry) => entry.action === 'email.verified')).toBe(false);
    }
  );

  it('rejects a click that loses the conditional token claim', async () => {
    await register();
    db.client.verificationToken.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await app.inject(emailedLink().pathname)).statusCode).toBe(400);
    expect(db.client.user.updateMany).not.toHaveBeenCalled();
  });

  it('rolls back token consumption and verification if the audit write fails', async () => {
    await register();
    db.client.auditLog.create.mockRejectedValueOnce(new Error('database unavailable'));
    expect((await app.inject(emailedLink().pathname)).statusCode).toBe(500);
    expect(db.state.tokens[0].used).toBe(false);
    expect(db.state.users[0].verified).toBe(false);
  });

  it('does not send a message when signup persistence fails', async () => {
    db.client.verificationToken.create.mockRejectedValueOnce(new Error('database unavailable'));
    expect((await register()).statusCode).toBe(500);
    expect(db.state.users).toHaveLength(0);
    expect(provider).not.toHaveBeenCalled();
  });

  it('keeps a failed-delivery signup unverified and recovers through a separate resend endpoint', async () => {
    provider.mockResolvedValueOnce({ status: 503 });
    const registered = await register();
    expect(registered.statusCode).toBe(201);
    expect(registered.json().verificationEmailSent).toBe(false);
    expect(db.state.users[0].verified).toBe(false);
    expect(db.state.audits.at(-1).action).toBe('email.verification.delivery_failed');
    const resend = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/resend-verification',
      payload: { email: signup.email },
    });
    expect(resend.statusCode).toBe(202);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(db.state.tokens).toHaveLength(2);
    expect(db.state.tokens[0].token).not.toBe(db.state.tokens[1].token);
    expect((await app.inject(emailedLink().pathname)).statusCode).toBe(200);
  });

  it('gives the same resend response for unknown and already verified addresses', async () => {
    await register();
    await app.inject(emailedLink().pathname);
    const responses = await Promise.all(
      ['alice@example.com', 'missing@example.com'].map((email) =>
        app.inject({ method: 'POST', url: '/api/v1/auth/resend-verification', payload: { email } })
      )
    );
    expect(responses[0].statusCode).toBe(202);
    expect(responses[0].body).toBe(responses[1].body);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('honors the configured TTL and does not let a HEAD request consume the token', async () => {
    await app.close();
    resetConfigCache();
    vi.stubEnv('EMAIL_VERIFICATION_TTL_SECONDS', '60');
    app = Fastify();
    await app.register(emailVerificationRoutes(db.prisma));
    const before = Date.now();
    await register();
    expect(db.state.tokens[0].expiresAt.getTime()).toBeGreaterThanOrEqual(before + 60000);
    expect(db.state.tokens[0].expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 60000);
    expect((await app.inject({ method: 'HEAD', url: emailedLink().pathname })).statusCode).toBe(
      404
    );
    expect(db.state.tokens[0].used).toBe(false);
  });

  it('validates signup, rejects duplicates and ignores client-supplied roles and verification', async () => {
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: {} })).statusCode
    ).toBe(400);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { ...signup, role: 'admin', verified: true },
    });
    expect(response.statusCode).toBe(201);
    expect(db.state.users[0].role).toBeUndefined();
    expect(db.state.users[0].verified).toBe(false);
    expect((await register()).statusCode).toBe(409);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('rate limits repeated resend requests', async () => {
    for (let i = 0; i < 10; i++) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/auth/resend-verification',
            payload: { email: 'missing@example.com' },
          })
        ).statusCode
      ).toBe(202);
    }
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/auth/resend-verification',
          payload: { email: 'missing@example.com' },
        })
      ).statusCode
    ).toBe(429);
  });

  it('does not claim verification or send email when the feature is disabled', async () => {
    vi.stubEnv('FEATURE_EMAIL_VERIFICATION', 'false');
    const response = await register();
    expect(response.statusCode).toBe(201);
    expect(response.json().verificationRequired).toBe(false);
    expect(response.json().user.verified).toBe(false);
    expect(db.state.tokens).toHaveLength(0);
    expect(provider).not.toHaveBeenCalled();
  });

  it('does not expose provider network errors or secrets to the user or logs', async () => {
    provider.mockRejectedValueOnce(new Error('provider failure with test-provider-key'));
    const response = await register();
    expect(response.statusCode).toBe(201);
    expect(response.json().verificationEmailSent).toBe(false);
    expect(logs.join('')).not.toContain('provider failure');
    expect(logs.join('')).not.toContain('test-provider-key');
    expect(response.body).not.toContain('test-provider-key');
  });
});

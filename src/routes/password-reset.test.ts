import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { comparePasswords } from '../utils/password';
import {
  DEFAULT_PASSWORD_RESET_TTL_MS,
  hashResetToken,
  passwordResetRoutes,
  type PasswordResetEmailPayload,
} from './password-reset';

describe('Password Reset Workflow (#369)', () => {
  function makePrisma() {
    const users = [
      {
        id: 'user_1',
        email: 'alice@example.com',
        password: 'old-hashed-password',
        authVersion: 0,
      },
    ];
    const tokens: Array<{
      id: string;
      email: string;
      userId: string | null;
      token: string;
      expiresAt: Date;
      used: boolean;
    }> = [];
    const auditLogs: Array<Record<string, unknown>> = [];

    return {
      users,
      tokens,
      auditLogs,
      user: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where.id) return users.find((u) => u.id === where.id) ?? null;
          if (where.email) return users.find((u) => u.email === where.email) ?? null;
          return null;
        }),
        update: vi.fn().mockImplementation(async ({ where, data }: any) => {
          const user = users.find((u) => u.id === where.id);
          if (!user) throw new Error('User not found');
          if (data.password) user.password = data.password;
          if (data.authVersion?.increment) user.authVersion += data.authVersion.increment;
          return user;
        }),
      },
      passwordResetToken: {
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          const record = { id: `prt_${tokens.length + 1}`, ...data };
          tokens.push(record);
          return record;
        }),
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          return tokens.find((t) => t.token === where.token) ?? null;
        }),
        update: vi.fn().mockImplementation(async ({ where, data }: any) => {
          const record = tokens.find((t) => t.id === where.id);
          if (!record) throw new Error('Token not found');
          Object.assign(record, data);
          return record;
        }),
      },
      auditLog: {
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          auditLogs.push(data);
          return data;
        }),
      },
    };
  }

  it('completes forgot-password -> reset-password flow with SHA-256 hashing and audit logs', async () => {
    const prisma = makePrisma();
    const sentEmails: PasswordResetEmailPayload[] = [];
    const app = Fastify();

    await app.register(
      passwordResetRoutes(prisma as any, {
        frontendUrl: 'https://app.dorisio.io',
        sendResetEmail: async (payload) => {
          sentEmails.push(payload);
        },
      })
    );
    await app.ready();

    const before = Date.now();
    const forgotRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: 'Alice@Example.com' },
    });
    expect(forgotRes.statusCode).toBe(200);
    expect(sentEmails).toHaveLength(1);

    const rawToken = sentEmails[0].token;
    expect(sentEmails[0].resetUrl).toContain(encodeURIComponent(rawToken));
    expect(prisma.tokens).toHaveLength(1);
    // Stored token is SHA-256 hash, never the raw token.
    expect(prisma.tokens[0].token).toBe(hashResetToken(rawToken));
    expect(prisma.tokens[0].token).not.toBe(rawToken);
    expect(prisma.tokens[0].expiresAt.getTime() - before).toBeGreaterThanOrEqual(
      DEFAULT_PASSWORD_RESET_TTL_MS - 1_000
    );

    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        token: rawToken,
        newPassword: 'NewSecurePassword123!',
      },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().data.reset).toBe(true);
    expect(prisma.tokens[0].used).toBe(true);
    expect(await comparePasswords('NewSecurePassword123!', prisma.users[0].password)).toBe(true);
    expect(prisma.users[0].authVersion).toBe(1);
    expect(prisma.auditLogs.map((l) => l.action)).toEqual([
      'password.reset_requested',
      'password.reset_completed',
    ]);

    // Reusing the same token must be rejected.
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        token: rawToken,
        newPassword: 'AnotherPassword123!',
      },
    });
    expect(replayRes.statusCode).toBe(400);

    await app.close();
  });

  it('rejects expired password reset tokens', async () => {
    const prisma = makePrisma();
    const rawToken = 'expired-raw-token';
    prisma.tokens.push({
      id: 'prt_expired',
      email: 'alice@example.com',
      userId: 'user_1',
      token: hashResetToken(rawToken),
      expiresAt: new Date(Date.now() - 60_000),
      used: false,
    });

    const app = Fastify();
    await app.register(passwordResetRoutes(prisma as any));
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        token: rawToken,
        newPassword: 'NewSecurePassword123!',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(prisma.tokens[0].used).toBe(false);

    await app.close();
  });
});

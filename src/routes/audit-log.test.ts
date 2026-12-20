import Fastify, { type FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { auditDatabase } from '../__tests__/audit-database';
import { auditContextHook, createAuditedClient } from '../lib/audit-log';
import { auditActorHook } from '../utils/actor';
import { creatorCommerceRoutes, creatorProfileRoutes } from './creator-operations';
import { auditLogRoutes } from './audit-log';
import { emailChangeRoutes } from './email-change';

describe('audit trail HTTP integration', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  function setup(entries: any[] = [], seed: Record<string, any[]> = {}) {
    const db = auditDatabase({
      user: [
        { id: 'admin', role: 'admin' },
        { id: 'u1', role: 'user' },
        { id: 'u2', role: 'user' },
      ],
      creator: [
        { id: 'c1', userId: 'u1', username: 'first', displayName: 'Before', isPublic: true },
      ],
      auditLog: entries,
      ...seed,
    });
    const client = createAuditedClient(db.client);
    const app = Fastify();
    apps.push(app);
    app.addHook('onRequest', auditContextHook);
    app.addHook('preHandler', auditActorHook(client));
    app.register(creatorCommerceRoutes(client));
    app.register(creatorProfileRoutes(client));
    app.register(auditLogRoutes(client));
    app.register(emailChangeRoutes(client));
    return { app, db };
  }

  it('writes one audit entry for a tip, with authenticated actor, IP, request ID, and redacted content', async () => {
    const { app, db } = setup();
    const payload = {
      creatorId: 'c1',
      amount: 25,
      message: 'private note',
      idempotencyKey: 'one',
      userId: 'admin',
    };
    const request = {
      method: 'POST' as const,
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'u2' },
      payload,
      remoteAddress: '192.0.2.10',
    };
    const response = await app.inject(request);
    expect(response.statusCode).toBe(201);
    expect(db.rows('auditLog')).toHaveLength(1);
    expect(db.rows('auditLog')[0]).toMatchObject({
      userId: 'u2',
      action: 'tip.create',
      resource: 'tip',
      resourceId: response.json().data.tip.id,
      ipAddress: '192.0.2.10',
      requestId: expect.any(String),
      timestamp: expect.any(Date),
      changes: { before: null, after: { amount: 25, message: '[REDACTED]' } },
    });
    expect((await app.inject(request)).statusCode).toBe(200); // idempotent replay
    expect(db.rows('auditLog')).toHaveLength(1);
    const read = await app.inject({
      url: '/api/v1/admin/audit-log?action=tip.create',
      headers: { 'x-user-id': 'admin' },
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().data.entries[0].resourceId).toBe(response.json().data.tip.id);
    expect(db.rows('auditLog')).toHaveLength(1); // admin reads are not mutations
  });

  it('records profile before/after changes and both payout aliases', async () => {
    const { app, db } = setup();
    const headers = { 'x-user-id': 'u1' };
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/api/v1/creators/c1',
          headers,
          payload: { displayName: 'After' },
        })
      ).statusCode
    ).toBe(200);
    expect(db.rows('auditLog')[0]).toMatchObject({
      userId: 'u1',
      action: 'creator.update',
      resourceId: 'c1',
      changes: { before: { displayName: 'Before' }, after: { displayName: 'After' } },
    });
    for (const url of ['/api/v1/payouts', '/api/v1/creators/payout']) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url,
            headers,
            payload: { amount: 10, walletAddress: 'public-wallet' },
          })
        ).statusCode
      ).toBe(201);
    }
    expect(
      db
        .rows('auditLog')
        .slice(1)
        .map((row) => row.action)
    ).toEqual(['payout.request', 'payout.request']);
  });

  it('isolates actor and IP metadata between concurrent requests', async () => {
    const { app, db } = setup();
    const responses = await Promise.all(
      ['u1', 'u2'].map((id, index) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/tips',
          headers: { 'x-user-id': id },
          remoteAddress: `192.0.2.${index + 1}`,
          payload: { creatorId: 'c1', amount: index + 1 },
        })
      )
    );
    expect(responses.map((response) => response.statusCode)).toEqual([201, 201]);
    for (const [index, response] of responses.entries()) {
      expect(
        db.rows('auditLog').find((row) => row.resourceId === response.json().data.tip.id)
      ).toMatchObject({ userId: `u${index + 1}`, ipAddress: `192.0.2.${index + 1}` });
    }
    expect(new Set(db.rows('auditLog').map((row) => row.requestId)).size).toBe(2);
  });

  it('attributes verified email changes to the token owner without duplicating the email event', async () => {
    const token = 'test-verification-token';
    const { app, db } = setup([], {
      pendingEmailChange: [
        {
          id: 'pending',
          userId: 'u1',
          email: 'new@example.com',
          used: false,
          tokenHash: createHash('sha256').update(token).digest('hex'),
          expiresAt: new Date(Date.now() + 60_000),
        },
      ],
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/users/email/verify',
      payload: { token },
    });
    expect(response.statusCode).toBe(200);
    const emailEvents = db.rows('auditLog').filter((row) => row.action === 'email.change');
    expect(emailEvents).toHaveLength(1);
    expect(emailEvents[0]).toMatchObject({
      userId: 'u1',
      resourceId: 'u1',
      changes: { after: { email: 'new@example.com' } },
    });
    expect(db.rows('auditLog').every((row) => row.userId === 'u1')).toBe(true);
    expect(
      (await app.inject({ method: 'POST', url: '/api/users/email/verify', payload: { token } }))
        .statusCode
    ).toBe(400);
    expect(db.rows('auditLog')).toHaveLength(2); // user and pending-token state changes
  });

  it('redacts generated webhook secrets and callback URLs before persistence', async () => {
    const { app, db } = setup();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      headers: { 'x-user-id': 'u1' },
      payload: { url: 'https://example.com/callback?secret=private', events: ['tip.created'] },
    });
    expect(response.statusCode).toBe(201);
    expect(db.rows('auditLog')[0]).toMatchObject({
      userId: 'u1',
      action: 'webhook.create',
      changes: { after: { secret: '[REDACTED]', url: '[REDACTED]' } },
    });
    expect(JSON.stringify(db.rows('auditLog'))).not.toContain(response.json().data.secret);
  });

  it('does not log denied or invalid actions and rolls back on audit failure', async () => {
    const { app, db } = setup();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/tips',
          payload: { creatorId: 'c1', amount: 10 },
        })
      ).statusCode
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/api/v1/creators/c1',
          headers: { 'x-user-id': 'u2' },
          payload: { displayName: 'Denied' },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/tips',
          headers: { 'x-user-id': 'u2' },
          payload: { creatorId: 'c1', amount: -1 },
        })
      ).statusCode
    ).toBe(400);
    expect(db.rows('auditLog')).toEqual([]);
    db.failAudit();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/tips',
          headers: { 'x-user-id': 'u2' },
          payload: { creatorId: 'c1', amount: 10 },
        })
      ).statusCode
    ).toBe(500);
    expect(db.rows('tip')).toEqual([]);
  });

  it('requires a database-verified admin and prevents caching', async () => {
    const { app } = setup();
    for (const [headers, status] of [
      [{}, 401],
      [{ 'x-user-id': 'missing' }, 401],
      [{ 'x-user-id': 'u1', 'x-role': 'admin' }, 403],
      [{ 'x-user-id': 'admin' }, 200],
    ] as const) {
      const response = await app.inject({ url: '/api/v1/admin/audit-log', headers });
      expect(response.statusCode).toBe(status);
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  it('filters by actor, action, resource, resource ID and inclusive date range; paginates equal timestamps without duplicates', async () => {
    const timestamp = new Date('2026-01-01T12:00:00.000Z');
    const base = {
      userId: 'u1',
      action: 'creator.update',
      resource: 'creator',
      resourceId: 'c1',
      changes: {},
      timestamp,
    };
    const { app } = setup([
      ...['a', 'b', 'c'].map((id) => ({ ...base, id })),
      { ...base, id: 'other-user', userId: 'u2' },
      { ...base, id: 'other-action', action: 'creator.create' },
      { ...base, id: 'other-resource', resource: 'user' },
      { ...base, id: 'other-id', resourceId: 'c2' },
      { ...base, id: 'old', timestamp: new Date('2025-01-01') },
    ]);
    const url =
      '/api/v1/admin/audit-log?userId=u1&action=creator.update&resource=creator&resourceId=c1&from=2026-01-01T12:00:00Z&to=2026-01-01T12:00:00Z&limit=2';
    const headers = { 'x-user-id': 'admin' };
    const page1 = (await app.inject({ url, headers })).json().data;
    expect(page1.entries.map((row: any) => row.id)).toEqual(['c', 'b']);
    const page2 = (await app.inject({ url: `${url}&cursor=${page1.nextCursor}`, headers })).json()
      .data;
    expect(page2.entries.map((row: any) => row.id)).toEqual(['a']);
    expect(page2.nextCursor).toBeNull();
  });

  it('validates filters and redacts legacy audit data on output', async () => {
    const { app } = setup([
      {
        id: 'legacy',
        timestamp: new Date(),
        changes: { password: 'legacy-secret', nested: { token: 'legacy-token' } },
      },
    ]);
    const headers = { 'x-user-id': 'admin' };
    for (const query of [
      'limit=0',
      'limit=101',
      'limit=oops',
      'cursor=bad',
      'from=not-a-date',
      'from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z',
      'unknown=1',
    ]) {
      expect(
        (await app.inject({ url: `/api/v1/admin/audit-log?${query}`, headers })).statusCode
      ).toBe(400);
    }
    const response = await app.inject({ url: '/api/v1/admin/audit-log', headers });
    expect(response.json().data.entries[0].changes).toEqual({
      password: '[REDACTED]',
      nested: { token: '[REDACTED]' },
    });
    expect(
      (await app.inject({ method: 'DELETE', url: '/api/v1/admin/audit-log', headers })).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          url: '/api/v1/admin/audit-log?from=2026-01-01T00:00:00Z&to=2026-01-01T00:00:00.100Z',
          headers,
        })
      ).statusCode
    ).toBe(200);
  });
});

import { describe, expect, it } from 'vitest';
import { auditDatabase } from '../__tests__/audit-database';
import {
  auditChanges,
  auditLog,
  createAuditedClient,
  redactAuditValue,
  withAuditContext,
} from './audit-log';

describe('activity audit trail', () => {
  it('redacts nested secrets, bounds values, and preserves useful before/after changes', () => {
    expect(
      auditChanges(
        { id: '1', role: 'user', password: 'old' },
        { id: '1', role: 'admin', password: 'new' }
      )
    ).toEqual({
      before: { role: 'user', password: '[REDACTED]' },
      after: { role: 'admin', password: '[REDACTED]' },
    });
    expect(
      redactAuditValue({
        nested: [{ accessToken: 'secret', amount: 12n }],
        body: Buffer.from('private'),
        timestamp: new Date(0),
      })
    ).toEqual({
      nested: [{ accessToken: '[REDACTED]', amount: '12' }],
      body: '[REDACTED]',
      timestamp: '1970-01-01T00:00:00.000Z',
    });
    expect(String(redactAuditValue('x'.repeat(3000))).length).toBeLessThan(2100);
  });

  it('records registration and password changes with timestamp and request metadata, never credentials', async () => {
    const db = auditDatabase();
    const client = createAuditedClient(db.client);
    const user = await client.user.create({
      data: { email: 'test@example.com', password: 'initial-secret' },
    });
    expect(db.rows('auditLog')[0]).toMatchObject({
      userId: user.id,
      action: 'user.register',
      resource: 'user',
      resourceId: user.id,
      timestamp: expect.any(Date),
    });
    await withAuditContext({ userId: user.id, ipAddress: '192.0.2.1', requestId: 'req-1' }, () =>
      client.user.update({ where: { id: user.id }, data: { password: 'new-secret' } })
    );
    expect(db.rows('auditLog')[1]).toMatchObject({
      action: 'password.change',
      userId: user.id,
      ipAddress: '192.0.2.1',
      requestId: 'req-1',
      changes: { before: { password: '[REDACTED]' }, after: { password: '[REDACTED]' } },
    });
    expect(JSON.stringify(db.rows('auditLog'))).not.toContain('secret');
  });

  it('keeps select results intact and records create, update, upsert, bulk and delete snapshots', async () => {
    const db = auditDatabase({
      creator: [
        { id: 'c1', displayName: 'Old' },
        { id: 'c2', displayName: 'Other' },
      ],
    });
    const client = createAuditedClient(db.client);
    expect(
      await client.creator.update({
        where: { id: 'c1' },
        data: { displayName: 'New' },
        select: { displayName: true },
      })
    ).toEqual({ displayName: 'New' });
    expect(db.rows('auditLog')[0].changes).toEqual({
      before: { displayName: 'Old' },
      after: { displayName: 'New' },
    });
    await client.creator.updateMany({ data: { isPublic: false } });
    expect(
      db
        .rows('auditLog')
        .slice(1)
        .map((row) => row.resourceId)
    ).toEqual(['c1', 'c2']);
    await client.creator.delete({ where: { id: 'c1' }, select: { displayName: true } });
    expect(db.rows('auditLog')[3]).toMatchObject({
      action: 'creator.delete',
      changes: { before: { id: 'c1' }, after: null },
    });
    await client.creator.deleteMany();
    const upsert = {
      where: { userId: 'u1' },
      create: { userId: 'u1', limitBytes: 1024 },
      update: { usedBytes: 123 },
    };
    await client.mediaQuota.upsert(upsert);
    await client.mediaQuota.upsert(upsert);
    expect(
      db
        .rows('auditLog')
        .slice(-2)
        .map((row) => row.action)
    ).toEqual(['media_quota.create', 'media_quota.update']);
  });

  it('supports compound primary keys', async () => {
    const db = auditDatabase();
    const client = createAuditedClient(db.client);
    await client.userRole.create({
      data: { userId: 'u1', roleId: 'r1' },
      select: { roleId: true },
    });
    expect(db.rows('auditLog')[0]).toMatchObject({
      resource: 'user_role',
      resourceId: '{"userId":"u1","roleId":"r1"}',
    });
  });

  it('rolls back the mutation when audit persistence fails and the entire caller transaction on failure', async () => {
    const db = auditDatabase({ creator: [{ id: 'c1', displayName: 'Original' }] });
    const client = createAuditedClient(db.client);
    await expect(
      client.$transaction(async (tx) => {
        await tx.creator.update({ where: { id: 'c1' }, data: { displayName: 'Temporary' } });
        throw new Error('Business failure');
      })
    ).rejects.toThrow('Business failure');
    expect(db.rows('creator')[0].displayName).toBe('Original');
    expect(db.rows('auditLog')).toEqual([]);
    db.failAudit();
    await expect(
      client.creator.update({ where: { id: 'c1' }, data: { displayName: 'Unlogged' } })
    ).rejects.toThrow('Audit store unavailable');
    expect(db.rows('creator')[0].displayName).toBe('Original');
  });

  it('does not audit reads, failed writes, or empty bulk mutations', async () => {
    const db = auditDatabase();
    const client = createAuditedClient(db.client);
    await client.user.findMany();
    await client.user.updateMany({ where: { id: 'missing' }, data: { role: 'admin' } });
    await expect(
      client.user.update({ where: { id: 'missing' }, data: { role: 'admin' } })
    ).rejects.toThrow();
    expect(db.rows('auditLog')).toEqual([]);
  });

  it('rejects unsupported writes before mutation and bounds bulk snapshots', async () => {
    const db = auditDatabase({
      creator: Array.from({ length: 1001 }, (_, n) => ({ id: String(n) })),
    });
    const client = createAuditedClient(db.client);
    await expect(client.creator.updateMany({ data: { isPublic: false } })).rejects.toThrow('1000');
    await expect(
      client.user.create({ data: { email: 'test@example.com', creator: { create: {} } } } as any)
    ).rejects.toThrow('nested writes');
    expect(() => client.user.createMany({ data: [] })).toThrow('individual writes');
    expect(() => client.$executeRawUnsafe('SELECT 1')).toThrow('Raw SQL');
    expect(() => client.$transaction([])).toThrow('callback');
    await expect(
      client.creator.update({ where: { id: '0' }, data: { id: 'changed' } })
    ).rejects.toThrow('primary keys');
    expect(db.rows('auditLog')).toEqual([]);
    expect(db.rows('creator')).toHaveLength(1001);
  });

  it('appends explicit events without recursion and prevents changing audit records', async () => {
    const db = auditDatabase();
    const client = createAuditedClient(db.client);
    await auditLog(client, null, 'custom.action', 'custom', null, { token: 'hidden' });
    expect(db.rows('auditLog')).toHaveLength(1);
    expect(db.rows('auditLog')[0].changes).toEqual({ token: '[REDACTED]' });
    expect(() => client.auditLog.deleteMany()).toThrow('append-only');
  });
});

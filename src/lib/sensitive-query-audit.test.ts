import { describe, expect, it, vi } from 'vitest';
import { installSensitiveQueryAudit } from './sensitive-query-audit';

describe('sensitive query audit middleware', () => {
  it('logs user query type, timestamp, result count and user ID', async () => {
    let middleware:
      | ((params: unknown, next: (params: unknown) => Promise<unknown>) => Promise<unknown>)
      | undefined;
    const auditCreate = vi.fn().mockResolvedValue({});
    const prisma = {
      $use: vi.fn((handler) => {
        middleware = handler;
      }),
      auditLog: { create: auditCreate },
    };
    const timestamp = new Date('2026-12-18T18:30:24.000Z');

    installSensitiveQueryAudit(prisma as never, () => timestamp);
    const result = await middleware?.(
      {
        model: 'User',
        action: 'findMany',
        args: { where: { role: 'fan' } },
      },
      async () => [{ id: 'user-1' }, { id: 'user-2' }],
    );

    expect(result).toEqual([{ id: 'user-1' }, { id: 'user-2' }]);
    expect(auditCreate).toHaveBeenCalledTimes(2);
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        action: 'sensitive.query.findMany',
        resource: 'user',
        timestamp,
        changes: {
          queryType: 'findMany',
          resultCount: 2,
          timestamp: timestamp.toISOString(),
          userIds: ['user-1', 'user-2'],
        },
      }),
    });
  });

  it('logs payment queries with the payment user ID', async () => {
    let middleware:
      | ((params: unknown, next: (params: unknown) => Promise<unknown>) => Promise<unknown>)
      | undefined;
    const auditCreate = vi.fn().mockResolvedValue({});
    const prisma = {
      $use: vi.fn((handler) => {
        middleware = handler;
      }),
      auditLog: { create: auditCreate },
    };

    installSensitiveQueryAudit(prisma as never);
    await middleware?.(
      {
        model: 'Payment',
        action: 'findUnique',
        args: { where: { id: 'payment-1' } },
      },
      async () => ({ id: 'payment-1', userId: 'user-1' }),
    );

    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        action: 'sensitive.query.findUnique',
        resource: 'payment',
        resourceId: 'payment-1',
        changes: expect.objectContaining({
          queryType: 'findUnique',
          resultCount: 1,
        }),
      }),
    });
  });

  it('does not audit non-sensitive models', async () => {
    let middleware:
      | ((params: unknown, next: (params: unknown) => Promise<unknown>) => Promise<unknown>)
      | undefined;
    const auditCreate = vi.fn();
    const prisma = {
      $use: vi.fn((handler) => {
        middleware = handler;
      }),
      auditLog: { create: auditCreate },
    };

    installSensitiveQueryAudit(prisma as never);
    await middleware?.(
      { model: 'Tip', action: 'findMany', args: {} },
      async () => [],
    );

    expect(auditCreate).not.toHaveBeenCalled();
  });
});

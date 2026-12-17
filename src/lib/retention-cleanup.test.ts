import { describe, expect, it, vi } from 'vitest';
import { setStorageAdapter } from './storage';
import {
  cleanupAuditRetention,
  cleanupPaymentEvents,
  processScheduledAccountDeletions,
} from './retention-cleanup';

describe('audit and account retention cleanup', () => {
  it('deletes payment events in completed and canceled policy batches', async () => {
    const prisma = {
      paymentEvent: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ id: 'completed-1' }])
          .mockResolvedValueOnce([{ id: 'canceled-1' }]),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };

    const result = await cleanupPaymentEvents(prisma as never);
    expect(result).toEqual({ deletedCompleted: 1, deletedCanceled: 1 });
  });

  it('archives role and 2FA records before deleting them', async () => {
    const puts: string[] = [];
    setStorageAdapter({
      put: async (key: string) => {
        puts.push(key);
      },
      delete: async () => {},
    });

    const prisma = {
      paymentEvent: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      roleChange: {
        findMany: vi.fn().mockResolvedValue([{ id: 'role-1', action: 'grant' }]),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      twoFactorEvent: {
        findMany: vi.fn().mockResolvedValue([{ id: '2fa-1', type: 'challenge' }]),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };

    await cleanupAuditRetention(prisma as never);
    expect(puts).toHaveLength(2);
    expect(puts[0]).toContain('role-changes');
    expect(puts[1]).toContain('two-factor-events');
  });

  it('processes due scheduled deletions idempotently', async () => {
    const scheduled = vi.fn().mockResolvedValue({
      id: 'del-1',
      userId: 'user-1',
    });
    const scheduledFindMany = vi.fn().mockResolvedValue([
      { id: 'del-1', userId: 'user-1' },
    ]);
    const scheduledUpdate = vi.fn().mockResolvedValue(scheduled());
    const userDelete = vi.fn().mockResolvedValue({ id: 'user-1' });
    const prisma = {
      scheduledAccountDeletion: {
        findMany: scheduledFindMany,
        update: scheduledUpdate,
      },
      user: { delete: userDelete },
      $transaction: vi.fn(async (callback: (tx: unknown) => Promise<void>) =>
        callback({
          scheduledAccountDeletion: { update: scheduledUpdate },
          user: { delete: userDelete },
        }),
      ),
    };

    const result = await processScheduledAccountDeletions(prisma as never);
    expect(result).toEqual({ processed: 1 });
  });
});

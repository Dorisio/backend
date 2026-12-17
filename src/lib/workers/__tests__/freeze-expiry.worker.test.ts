/**
 * Tests for the account freeze expiry sweep.
 *
 * All database and BullMQ I/O is mocked.  The exported `expireAccountFreezes`
 * function is exercised directly — the BullMQ worker wrapper is a thin shell
 * around it, so there is nothing else to test there.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  prisma: {
    accountFreeze: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
      findMany: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

vi.mock('@prisma/client', () => ({
  PrismaClient: vi.fn(() => mocks.prisma),
}));

vi.mock('../../queue', () => ({
  bullConnection: {},
  backoffStrategy: vi.fn(),
  QUEUE_NAMES: { freezeExpiry: 'freeze-expiry' },
}));

vi.mock('bullmq', () => ({
  Worker: vi.fn(() => ({ on: vi.fn() })),
}));

import {
  expireAccountFreezes,
  AUTO_EXPIRY_AUDIT_ACTION,
  AUTO_EXPIRY_REASON,
} from '../freeze-expiry.worker';

// ── Helpers ───────────────────────────────────────────────────────────────────

const NOW = new Date('2025-06-01T12:00:00.000Z');

function makeFreeze(overrides: Partial<{
  id: string;
  creatorId: string;
  reason: string;
  expiresAt: Date;
}> = {}) {
  return {
    id: overrides.id ?? 'freeze-1',
    creatorId: overrides.creatorId ?? 'creator-abc',
    reason: overrides.reason ?? 'Policy violation',
    expiresAt: overrides.expiresAt ?? new Date(NOW.getTime() - 60_000),
  };
}

/** Convenience: call expireAccountFreezes with the mock prisma injected. */
const sweep = (now: Date = NOW) => expireAccountFreezes(now, mocks.prisma as any);

// ── Setup ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.accountFreeze.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.auditLog.create.mockResolvedValue({});
});
// ── Tests ─────────────────────────────────────────────────────────────────────

describe('expireAccountFreezes', () => {
  describe('when there are no expired freezes', () => {
    it('returns zero counts and makes no writes', async () => {
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([]);

      const result = await sweep();

      expect(result).toEqual({ expired: 0, errors: 0 });
      expect(mocks.prisma.accountFreeze.updateMany).not.toHaveBeenCalled();
      expect(mocks.prisma.auditLog.create).not.toHaveBeenCalled();
    });
  });

  describe('query shape', () => {
    it('filters for unresolved freezes with expiresAt before now', async () => {
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([]);

      await sweep();

      expect(mocks.prisma.accountFreeze.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            resolved: false,
            expiresAt: { lt: NOW, not: null },
          },
        })
      );
    });

    it('orders by expiresAt ascending (oldest expiry first)', async () => {
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([]);

      await sweep();

      expect(mocks.prisma.accountFreeze.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { expiresAt: 'asc' } })
      );
    });

    it('applies a batch size limit', async () => {
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([]);

      await sweep();

      const call = mocks.prisma.accountFreeze.findMany.mock.calls[0][0];
      expect(call.take).toBeGreaterThan(0);
    });
  });

  describe('resolving expired freezes', () => {
    it('sets resolved = true and resolvedAt = now on each expired freeze', async () => {
      const freeze = makeFreeze();
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([freeze]);

      await sweep();

      expect(mocks.prisma.accountFreeze.updateMany).toHaveBeenCalledWith({
        where: { id: freeze.id, resolved: false },
        data: { resolved: true, resolvedAt: NOW },
      });
    });

    it('returns the count of freezes that were resolved', async () => {
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([makeFreeze({ id: 'f-1' }), makeFreeze({ id: 'f-2' })]);

      const result = await sweep();

      expect(result.expired).toBe(2);
      expect(result.errors).toBe(0);
    });

    it('skips the audit write when updateMany returns count = 0 (already resolved)', async () => {
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([makeFreeze()]);
      mocks.prisma.accountFreeze.updateMany.mockResolvedValueOnce({ count: 0 });

      const result = await sweep();

      expect(result.expired).toBe(0);
      expect(mocks.prisma.auditLog.create).not.toHaveBeenCalled();
    });
  });

  describe('idempotency', () => {
    it('running the sweep twice on the same freeze writes nothing on the second pass', async () => {
      const freeze = makeFreeze();
      mocks.prisma.accountFreeze.findMany
        .mockResolvedValueOnce([freeze])
        .mockResolvedValueOnce([]);
      mocks.prisma.accountFreeze.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      const first = await sweep();
      const second = await sweep();

      expect(first.expired).toBe(1);
      expect(second.expired).toBe(0);
      expect(mocks.prisma.auditLog.create).toHaveBeenCalledTimes(1);
    });

    it('concurrent sweeps: only the first updateMany (count = 1) produces an audit entry', async () => {
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([makeFreeze()]);
      // Simulate a race: one process wins, the other gets count = 0.
      mocks.prisma.accountFreeze.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      const [a, b] = await Promise.all([sweep(), sweep()]);

      expect(a.expired + b.expired).toBe(1);
      expect(mocks.prisma.auditLog.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('audit log entry', () => {
    it('writes an audit log entry with the correct action and reason', async () => {
      // Reset both mocks explicitly to avoid any Once-queue spillover from
      // earlier tests in this describe block.
      mocks.prisma.accountFreeze.findMany.mockReset();
      mocks.prisma.accountFreeze.updateMany.mockReset();
      mocks.prisma.auditLog.create.mockReset();

      const freeze = makeFreeze({ id: 'f-audit', creatorId: 'creator-x' });
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([freeze]);
      mocks.prisma.accountFreeze.updateMany.mockResolvedValue({ count: 1 });
      mocks.prisma.auditLog.create.mockResolvedValue({});

      await sweep();

      expect(mocks.prisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: AUTO_EXPIRY_AUDIT_ACTION,
            resource: 'account_freeze',
            resourceId: 'f-audit',
          }),
        })
      );
    });

    it('records resolved = true and the reason string in the changes diff', async () => {
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([makeFreeze()]);

      await sweep();

      const data = mocks.prisma.auditLog.create.mock.calls[0][0].data;
      expect(data.changes.resolved).toEqual({ old: false, new: true });
      expect(data.changes.reason.new).toBe(AUTO_EXPIRY_REASON);
    });

    it('auto-expiry action is distinct from a manual admin action', () => {
      // Guard against accidental renames.
      expect(AUTO_EXPIRY_AUDIT_ACTION).toBe('account_freeze.auto_expired');
      expect(AUTO_EXPIRY_AUDIT_ACTION).not.toBe('account_freeze.resolved');
    });
  });

  describe('error handling', () => {
    it('continues processing remaining freezes when one update throws', async () => {
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([
        makeFreeze({ id: 'f-err' }),
        makeFreeze({ id: 'f-ok' }),
      ]);
      mocks.prisma.accountFreeze.updateMany
        .mockRejectedValueOnce(new Error('DB timeout'))
        .mockResolvedValueOnce({ count: 1 });

      const result = await sweep();

      expect(result.expired).toBe(1);
      expect(result.errors).toBe(1);
      // The second freeze still gets its audit entry.
      expect(mocks.prisma.auditLog.create).toHaveBeenCalledTimes(1);
    });

    it('returns errors count without throwing', async () => {
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([makeFreeze()]);
      mocks.prisma.accountFreeze.updateMany.mockRejectedValue(new Error('connection lost'));

      await expect(sweep()).resolves.toMatchObject({ errors: 1 });
    });
  });

  describe('indefinite freezes', () => {
    it('never touches freezes where expiresAt is null (duration = null)', async () => {
      // The query explicitly excludes null expiresAt via `not: null`.
      // This test verifies the WHERE shape carries that constraint.
      mocks.prisma.accountFreeze.findMany.mockResolvedValue([]);

      await sweep();

      const where = mocks.prisma.accountFreeze.findMany.mock.calls[0][0].where;
      expect(where.expiresAt).toMatchObject({ not: null });
    });
  });
});

describe('integration: create freeze → pass expiry time → verify resolved', () => {
  it('a freeze created in the past is resolved by the sweep and logged', async () => {
    // Simulate a freeze created 61 seconds ago with a 1-second duration.
    const expiresAt = new Date(NOW.getTime() - 1_000); // 1 second before "now"
    const freeze = makeFreeze({ id: 'f-int', expiresAt });

    mocks.prisma.accountFreeze.findMany.mockResolvedValue([freeze]);

    const result = await sweep();

    expect(result.expired).toBe(1);
    expect(result.errors).toBe(0);

    // resolved = true was written.
    expect(mocks.prisma.accountFreeze.updateMany).toHaveBeenCalledWith({
      where: { id: 'f-int', resolved: false },
      data: { resolved: true, resolvedAt: NOW },
    });

    // Audit entry was written.
    const auditData = mocks.prisma.auditLog.create.mock.calls[0][0].data;
    expect(auditData.action).toBe(AUTO_EXPIRY_AUDIT_ACTION);
    expect(auditData.changes.resolved).toEqual({ old: false, new: true });
  });

  it('a freeze that has not yet expired is not touched', async () => {
    // The query filters by expiresAt < now, so a future freeze never appears.
    mocks.prisma.accountFreeze.findMany.mockResolvedValue([]); // future freeze not returned

    const result = await sweep();

    expect(result.expired).toBe(0);
    expect(mocks.prisma.accountFreeze.updateMany).not.toHaveBeenCalled();
  });

  it('running the sweep after the freeze was already manually resolved is a no-op', async () => {
    // The query's `resolved: false` filter means already-resolved freezes
    // are never returned — the sweep never sees them.
    mocks.prisma.accountFreeze.findMany.mockResolvedValue([]);

    const result = await sweep();

    expect(result.expired).toBe(0);
    expect(mocks.prisma.auditLog.create).not.toHaveBeenCalled();
  });
});

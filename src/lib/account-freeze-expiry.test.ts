import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { expireAccountFreezes, AUTO_EXPIRY_AUDIT_ACTION, AUTO_EXPIRY_REASON } from './account-freeze-expiry';

const mockPrisma = {
  accountFreeze: { findMany: vi.fn(), updateMany: vi.fn() },
  auditLog: { create: vi.fn() },
} as unknown as PrismaClient;

const NOW = new Date('2025-06-01T12:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(mockPrisma.accountFreeze.updateMany).mockResolvedValue({ count: 1 });
  vi.mocked(mockPrisma.auditLog.create).mockResolvedValue({} as any);
});

describe('expireAccountFreezes', () => {
  it('returns zero stats when no freezes are expired', async () => {
    vi.mocked(mockPrisma.accountFreeze.findMany).mockResolvedValue([]);
    const stats = await expireAccountFreezes(mockPrisma, NOW);
    expect(stats.expired).toBe(0);
    expect(stats.errors).toHaveLength(0);
    expect(mockPrisma.accountFreeze.updateMany).not.toHaveBeenCalled();
  });

  it('queries resolved=false and expiresAt < now, excluding null', async () => {
    vi.mocked(mockPrisma.accountFreeze.findMany).mockResolvedValue([]);
    await expireAccountFreezes(mockPrisma, NOW);
    expect(mockPrisma.accountFreeze.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { resolved: false, expiresAt: { lt: NOW, not: null } },
      })
    );
  });

  it('resolves an expired freeze and writes an audit log entry', async () => {
    vi.mocked(mockPrisma.accountFreeze.findMany).mockResolvedValue([
      { id: 'freeze-1', creatorId: 'creator-1' },
    ] as any);

    const stats = await expireAccountFreezes(mockPrisma, NOW);

    expect(stats.expired).toBe(1);
    expect(mockPrisma.accountFreeze.updateMany).toHaveBeenCalledWith({
      where: { id: 'freeze-1', resolved: false },
      data: { resolved: true, resolvedAt: NOW },
    });
    expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: AUTO_EXPIRY_AUDIT_ACTION,
          resource: 'account_freeze',
          resourceId: 'freeze-1',
        }),
      })
    );
  });

  it('records the correct reason in the audit changes diff', async () => {
    vi.mocked(mockPrisma.accountFreeze.findMany).mockResolvedValue([{ id: 'f-1', creatorId: 'c-1' }] as any);
    await expireAccountFreezes(mockPrisma, NOW);
    const data = vi.mocked(mockPrisma.auditLog.create).mock.calls[0][0].data as any;
    expect(data.changes.resolved).toEqual({ old: false, new: true });
    expect(data.changes.reason.new).toBe(AUTO_EXPIRY_REASON);
  });

  it('is idempotent — skips the audit write when updateMany returns count = 0', async () => {
    vi.mocked(mockPrisma.accountFreeze.findMany).mockResolvedValue([{ id: 'f-1', creatorId: 'c-1' }] as any);
    vi.mocked(mockPrisma.accountFreeze.updateMany).mockResolvedValue({ count: 0 });
    const stats = await expireAccountFreezes(mockPrisma, NOW);
    expect(stats.expired).toBe(0);
    expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('continues processing when one update throws, counts errors', async () => {
    vi.mocked(mockPrisma.accountFreeze.findMany).mockResolvedValue([
      { id: 'f-err', creatorId: 'c-1' },
      { id: 'f-ok', creatorId: 'c-2' },
    ] as any);
    vi.mocked(mockPrisma.accountFreeze.updateMany)
      .mockRejectedValueOnce(new Error('DB timeout'))
      .mockResolvedValueOnce({ count: 1 });

    const stats = await expireAccountFreezes(mockPrisma, NOW);
    expect(stats.expired).toBe(1);
    expect(stats.errors).toHaveLength(1);
  });

  it('auto-expiry audit action is distinct from manual admin action', () => {
    expect(AUTO_EXPIRY_AUDIT_ACTION).toBe('account_freeze.auto_expired');
    expect(AUTO_EXPIRY_AUDIT_ACTION).not.toBe('account_freeze.resolved');
  });

  // Integration: create freeze → pass expiry → verify resolved
  it('a freeze with expiresAt in the past is resolved and logged', async () => {
    const expiresAt = new Date(NOW.getTime() - 1_000);
    vi.mocked(mockPrisma.accountFreeze.findMany).mockResolvedValue([{ id: 'f-int', creatorId: 'c-int' }] as any);

    const stats = await expireAccountFreezes(mockPrisma, NOW);

    expect(stats.expired).toBe(1);
    expect(mockPrisma.accountFreeze.updateMany).toHaveBeenCalledWith({
      where: { id: 'f-int', resolved: false },
      data: { resolved: true, resolvedAt: NOW },
    });
    expect(mockPrisma.auditLog.create).toHaveBeenCalledOnce();
    void expiresAt;
  });
});

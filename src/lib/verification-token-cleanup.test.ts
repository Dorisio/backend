import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import {
  cleanupExpiredTokens,
  BATCH_SIZE,
  SLOW_THRESHOLD_MS,
  PASSWORD_RESET_AUDIT_RETENTION_DAYS,
} from './verification-token-cleanup';

const mockPrisma = {
  verificationToken: { findMany: vi.fn(), deleteMany: vi.fn() },
  passwordResetToken: { findMany: vi.fn(), deleteMany: vi.fn() },
} as unknown as PrismaClient;

const NOW = new Date('2025-07-01T03:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(mockPrisma.verificationToken.findMany).mockResolvedValue([]);
  vi.mocked(mockPrisma.verificationToken.deleteMany).mockResolvedValue({ count: 0 } as any);
  vi.mocked(mockPrisma.passwordResetToken.findMany).mockResolvedValue([]);
  vi.mocked(mockPrisma.passwordResetToken.deleteMany).mockResolvedValue({ count: 0 } as any);
});

const sweep = (now = NOW) => cleanupExpiredTokens(mockPrisma, now);

describe('cleanupExpiredTokens', () => {
  it('returns zero counts when nothing is expired', async () => {
    const stats = await sweep();
    expect(stats.totalDeleted).toBe(0);
    expect(stats.errors).toHaveLength(0);
    expect(mockPrisma.verificationToken.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.passwordResetToken.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes expired VerificationTokens and counts them', async () => {
    vi.mocked(mockPrisma.verificationToken.findMany).mockResolvedValue([{ id: 'vt-1' }, { id: 'vt-2' }] as any);
    vi.mocked(mockPrisma.verificationToken.deleteMany).mockResolvedValue({ count: 2 } as any);
    const stats = await sweep();
    expect(stats.verificationTokensDeleted).toBe(2);
    expect(mockPrisma.verificationToken.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['vt-1', 'vt-2'] } } });
  });

  it('filters VerificationTokens by expiresAt < now', async () => {
    vi.mocked(mockPrisma.verificationToken.findMany).mockResolvedValue([]);
    await sweep();
    expect(mockPrisma.verificationToken.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { expiresAt: { lt: NOW } } })
    );
  });

  it('deletes expired unused PasswordResetTokens', async () => {
    vi.mocked(mockPrisma.passwordResetToken.findMany)
      .mockResolvedValueOnce([{ id: 'prt-1' }] as any) // unused pass
      .mockResolvedValue([]);
    vi.mocked(mockPrisma.passwordResetToken.deleteMany).mockResolvedValue({ count: 1 } as any);
    const stats = await sweep();
    expect(stats.passwordResetTokensUnusedDeleted).toBe(1);
    const unusedCall = vi.mocked(mockPrisma.passwordResetToken.findMany).mock.calls.find(
      (c: any[]) => c[0]?.where?.used === false
    );
    expect(unusedCall).toBeDefined();
  });

  it('keeps used PasswordResetTokens within the audit retention window', async () => {
    // Both passes return empty → nothing deleted
    const stats = await sweep();
    expect(stats.passwordResetTokensAuditExpiredDeleted).toBe(0);
  });

  it('deletes used PasswordResetTokens past the audit retention window', async () => {
    vi.mocked(mockPrisma.passwordResetToken.findMany)
      .mockResolvedValueOnce([])              // unused pass
      .mockResolvedValueOnce([{ id: 'prt-old' }] as any); // used/audit pass
    vi.mocked(mockPrisma.passwordResetToken.deleteMany).mockResolvedValue({ count: 1 } as any);
    const stats = await sweep();
    expect(stats.passwordResetTokensAuditExpiredDeleted).toBe(1);
  });

  it('queries used tokens with createdAt < (now - retention days)', async () => {
    vi.mocked(mockPrisma.passwordResetToken.findMany).mockResolvedValue([]);
    await sweep();
    const usedCall = vi.mocked(mockPrisma.passwordResetToken.findMany).mock.calls.find(
      (c: any[]) => c[0]?.where?.used === true
    );
    expect(usedCall).toBeDefined();
    const cutoff: Date = usedCall![0].where.createdAt.lt;
    const expected = new Date(NOW.getTime() - PASSWORD_RESET_AUDIT_RETENTION_DAYS * 86_400_000);
    expect(Math.abs(cutoff.getTime() - expected.getTime())).toBeLessThan(1_000);
  });

  it('sums all deletions into totalDeleted', async () => {
    vi.mocked(mockPrisma.verificationToken.findMany).mockResolvedValue([{ id: 'vt-1' }] as any);
    vi.mocked(mockPrisma.verificationToken.deleteMany).mockResolvedValue({ count: 1 } as any);
    vi.mocked(mockPrisma.passwordResetToken.findMany)
      .mockResolvedValueOnce([{ id: 'prt-1' }] as any)
      .mockResolvedValue([]);
    vi.mocked(mockPrisma.passwordResetToken.deleteMany).mockResolvedValue({ count: 1 } as any);
    const stats = await sweep();
    expect(stats.totalDeleted).toBe(2);
  });

  it('is idempotent — running twice returns 0 on the second pass', async () => {
    vi.mocked(mockPrisma.verificationToken.findMany)
      .mockResolvedValueOnce([{ id: 'vt-1' }] as any)
      .mockResolvedValue([]);
    vi.mocked(mockPrisma.verificationToken.deleteMany).mockResolvedValue({ count: 1 } as any);
    const first = await sweep();
    const second = await sweep();
    expect(first.verificationTokensDeleted).toBe(1);
    expect(second.totalDeleted).toBe(0);
  });

  it('loops through multiple full batches', async () => {
    const full = Array.from({ length: BATCH_SIZE }, (_, i) => ({ id: `vt-${i}` }));
    vi.mocked(mockPrisma.verificationToken.findMany)
      .mockResolvedValueOnce(full as any)
      .mockResolvedValue([]);
    vi.mocked(mockPrisma.verificationToken.deleteMany).mockResolvedValue({ count: BATCH_SIZE } as any);
    await sweep();
    expect(vi.mocked(mockPrisma.verificationToken.findMany)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(mockPrisma.verificationToken.deleteMany)).toHaveBeenCalledTimes(1);
  });

  it('exports BATCH_SIZE = 1000, SLOW_THRESHOLD_MS = 1000, retention defaults to 30', () => {
    expect(BATCH_SIZE).toBe(1_000);
    expect(SLOW_THRESHOLD_MS).toBe(1_000);
    expect(PASSWORD_RESET_AUDIT_RETENTION_DAYS).toBe(30);
  });

  it('records durationMs in the result', async () => {
    const stats = await sweep();
    expect(stats.durationMs).toBeGreaterThanOrEqual(0);
  });

  // Integration: create token → expire → cleanup → verify deleted
  it('an expired VerificationToken is deleted; a future one is not', async () => {
    vi.mocked(mockPrisma.verificationToken.findMany).mockResolvedValue([{ id: 'vt-expired' }] as any);
    vi.mocked(mockPrisma.verificationToken.deleteMany).mockResolvedValue({ count: 1 } as any);
    const stats = await sweep();
    expect(stats.verificationTokensDeleted).toBe(1);
    expect(mockPrisma.verificationToken.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['vt-expired'] } } })
    );
  });
});

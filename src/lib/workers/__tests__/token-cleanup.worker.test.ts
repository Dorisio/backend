/**
 * Tests for the expired-token cleanup sweep.
 *
 * All database and BullMQ I/O is mocked.  The exported `cleanupExpiredTokens`
 * function is exercised directly with a mock PrismaClient injected, following
 * the same pattern as freeze-expiry.worker.test.ts.
 *
 * Key behaviours under test
 * ─────────────────────────
 * - Every expired token table is cleaned.
 * - PasswordResetToken splits into two passes:
 *     1. unused (used=false) tokens deleted once expired
 *     2. used (used=true)  tokens deleted after the 30-day audit window
 * - Batching loop terminates correctly on partial batches.
 * - Duration is measured and exposed in the result.
 * - Re-running the sweep is a no-op when nothing is expired (idempotent).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  prisma: {
    verificationToken: { findMany: vi.fn(), deleteMany: vi.fn() },
    passwordResetToken: { findMany: vi.fn(), deleteMany: vi.fn() },
    blacklistedToken: { findMany: vi.fn(), deleteMany: vi.fn() },
    blacklistedRefreshToken: { findMany: vi.fn(), deleteMany: vi.fn() },
  },
}));

vi.mock('@prisma/client', () => ({
  PrismaClient: vi.fn(() => mocks.prisma),
}));

vi.mock('../../queue', () => ({
  bullConnection: {},
  backoffStrategy: vi.fn(),
  QUEUE_NAMES: { tokenCleanup: 'token-cleanup' },
}));

vi.mock('bullmq', () => ({
  Worker: vi.fn(() => ({ on: vi.fn() })),
}));

import {
  cleanupExpiredTokens,
  BATCH_SIZE,
  SLOW_THRESHOLD_MS,
  PASSWORD_RESET_USED_RETENTION_DAYS,
} from '../token-cleanup.worker';

// ── Helpers ───────────────────────────────────────────────────────────────────

const NOW = new Date('2025-07-01T03:00:00.000Z');

/** Stub all token tables to return 0 rows so each test only sets up what it needs. */
function stubEmpty() {
  for (const table of [
    mocks.prisma.verificationToken,
    mocks.prisma.passwordResetToken,
    mocks.prisma.blacklistedToken,
    mocks.prisma.blacklistedRefreshToken,
  ]) {
    table.findMany.mockResolvedValue([]);
    table.deleteMany.mockResolvedValue({ count: 0 });
  }
}

/** Convenience: call cleanupExpiredTokens with the mock prisma injected. */
const sweep = (now: Date = NOW) => cleanupExpiredTokens(now, mocks.prisma as any);

// ── Setup ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  stubEmpty();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('cleanupExpiredTokens', () => {
  describe('when there are no expired tokens', () => {
    it('returns zero counts for every field and makes no deletes', async () => {
      const result = await sweep();

      expect(result.verificationTokens).toBe(0);
      expect(result.passwordResetTokens).toBe(0);
      expect(result.passwordResetTokensAuditExpired).toBe(0);
      expect(result.blacklistedTokens).toBe(0);
      expect(result.blacklistedRefreshTokens).toBe(0);
      expect(result.totalDeleted).toBe(0);

      expect(mocks.prisma.verificationToken.deleteMany).not.toHaveBeenCalled();
      expect(mocks.prisma.passwordResetToken.deleteMany).not.toHaveBeenCalled();
      expect(mocks.prisma.blacklistedToken.deleteMany).not.toHaveBeenCalled();
      expect(mocks.prisma.blacklistedRefreshToken.deleteMany).not.toHaveBeenCalled();
    });

    it('reports durationMs as a non-negative number', async () => {
      const result = await sweep();
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('query shape — non-PasswordReset tables', () => {
    it('filters by expiresAt < now for VerificationToken, BlacklistedToken, and BlacklistedRefreshToken', async () => {
      await sweep();

      for (const table of [
        mocks.prisma.verificationToken,
        mocks.prisma.blacklistedToken,
        mocks.prisma.blacklistedRefreshToken,
      ]) {
        expect(table.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { expiresAt: { lt: NOW } } })
        );
      }
    });

    it('selects only the id column to minimise data transfer', async () => {
      await sweep();

      for (const table of [
        mocks.prisma.verificationToken,
        mocks.prisma.blacklistedToken,
        mocks.prisma.blacklistedRefreshToken,
      ]) {
        expect(table.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ select: { id: true } })
        );
      }
    });

    it('applies BATCH_SIZE as the take limit', async () => {
      await sweep();

      for (const table of [
        mocks.prisma.verificationToken,
        mocks.prisma.blacklistedToken,
        mocks.prisma.blacklistedRefreshToken,
      ]) {
        expect(table.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ take: BATCH_SIZE })
        );
      }
    });

    it('passes collected ids to deleteMany', async () => {
      mocks.prisma.verificationToken.findMany.mockResolvedValue([{ id: 'vt-1' }, { id: 'vt-2' }]);
      mocks.prisma.verificationToken.deleteMany.mockResolvedValue({ count: 2 });

      await sweep();

      expect(mocks.prisma.verificationToken.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['vt-1', 'vt-2'] } },
      });
    });
  });

  describe('PasswordResetToken — unused tokens', () => {
    it('deletes expired unused tokens (used = false, expiresAt < now)', async () => {
      mocks.prisma.passwordResetToken.findMany.mockResolvedValueOnce([{ id: 'prt-unused' }]);
      mocks.prisma.passwordResetToken.deleteMany.mockResolvedValueOnce({ count: 1 });

      const result = await sweep();

      // The first findMany call must carry used: false.
      const unusedCall = mocks.prisma.passwordResetToken.findMany.mock.calls.find(
        (c: any[]) => c[0]?.where?.used === false
      );
      expect(unusedCall).toBeDefined();
      expect(unusedCall![0].where).toMatchObject({ expiresAt: { lt: NOW }, used: false });
      expect(result.passwordResetTokens).toBe(1);
    });

    it('unused token not yet expired is not deleted', async () => {
      // The DB query excludes it — simulate by returning empty.
      const result = await sweep();
      expect(result.passwordResetTokens).toBe(0);
    });
  });

  describe('PasswordResetToken — used tokens (audit trail)', () => {
    it('keeps used tokens until the audit-retention window expires', async () => {
      // used=true token expired only 1 day ago — within the 30-day window.
      // The DB query uses createdAt < (now - 30 days), so this row is not returned.
      const result = await sweep();

      // No delete call for the used pass should contain a recently-expired id.
      expect(result.passwordResetTokensAuditExpired).toBe(0);
    });

    it('deletes used tokens whose createdAt is older than the retention cutoff', async () => {
      // The second passwordResetToken findMany (used=true) returns one old row.
      mocks.prisma.passwordResetToken.findMany
        .mockResolvedValueOnce([])              // unused pass → empty
        .mockResolvedValueOnce([{ id: 'prt-old-used' }]); // used pass → one result
      mocks.prisma.passwordResetToken.deleteMany.mockResolvedValue({ count: 1 });

      const result = await sweep();

      expect(result.passwordResetTokensAuditExpired).toBe(1);
      expect(mocks.prisma.passwordResetToken.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['prt-old-used'] } },
      });
    });

    it('queries used tokens with createdAt < (now minus retention days)', async () => {
      await sweep();

      const usedCall = mocks.prisma.passwordResetToken.findMany.mock.calls.find(
        (c: any[]) => c[0]?.where?.used === true
      );
      expect(usedCall).toBeDefined();

      const cutoff: Date = usedCall![0].where.createdAt.lt;
      const expectedCutoff = new Date(
        NOW.getTime() - PASSWORD_RESET_USED_RETENTION_DAYS * 24 * 60 * 60 * 1_000
      );
      // Allow 1 second of test-execution slack.
      expect(Math.abs(cutoff.getTime() - expectedCutoff.getTime())).toBeLessThan(1_000);
    });

    it('PASSWORD_RESET_USED_RETENTION_DAYS defaults to 30', () => {
      expect(PASSWORD_RESET_USED_RETENTION_DAYS).toBe(30);
    });

    it('unused and used passes are counted separately in the result', async () => {
      mocks.prisma.passwordResetToken.findMany
        .mockResolvedValueOnce([{ id: 'prt-unused-1' }])
        .mockResolvedValueOnce([{ id: 'prt-old-used-1' }, { id: 'prt-old-used-2' }]);
      mocks.prisma.passwordResetToken.deleteMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 2 });

      const result = await sweep();

      expect(result.passwordResetTokens).toBe(1);
      expect(result.passwordResetTokensAuditExpired).toBe(2);
      expect(result.totalDeleted).toBe(3); // only PRT contributions; others are 0
    });
  });

  describe('return values', () => {
    it('sums all table counts into totalDeleted', async () => {
      mocks.prisma.verificationToken.findMany.mockResolvedValue([{ id: 'vt-1' }, { id: 'vt-2' }]);
      mocks.prisma.verificationToken.deleteMany.mockResolvedValue({ count: 2 });
      // passwordResetToken: 1 unused + 0 used-audit
      mocks.prisma.passwordResetToken.findMany
        .mockResolvedValueOnce([{ id: 'prt-1' }])
        .mockResolvedValue([]);
      mocks.prisma.passwordResetToken.deleteMany.mockResolvedValue({ count: 1 });
      mocks.prisma.blacklistedToken.findMany.mockResolvedValue([{ id: 'bt-1' }, { id: 'bt-2' }, { id: 'bt-3' }]);
      mocks.prisma.blacklistedToken.deleteMany.mockResolvedValue({ count: 3 });

      const result = await sweep();

      expect(result.verificationTokens).toBe(2);
      expect(result.passwordResetTokens).toBe(1);
      expect(result.passwordResetTokensAuditExpired).toBe(0);
      expect(result.blacklistedTokens).toBe(3);
      expect(result.blacklistedRefreshTokens).toBe(0);
      expect(result.totalDeleted).toBe(6);
    });
  });

  describe('idempotency', () => {
    it('running the sweep twice when nothing expires on the second pass returns 0', async () => {
      mocks.prisma.verificationToken.findMany
        .mockResolvedValueOnce([{ id: 'vt-1' }])
        .mockResolvedValue([]);
      mocks.prisma.verificationToken.deleteMany.mockResolvedValue({ count: 1 });

      const first = await sweep();
      expect(first.verificationTokens).toBe(1);

      const second = await sweep();
      expect(second.totalDeleted).toBe(0);
    });

    it('running when nothing is expired is a pure no-op', async () => {
      const result = await sweep();
      expect(result.totalDeleted).toBe(0);
      expect(mocks.prisma.verificationToken.deleteMany).not.toHaveBeenCalled();
      expect(mocks.prisma.passwordResetToken.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('batching', () => {
    it('terminates after a single partial batch without an extra findMany', async () => {
      mocks.prisma.verificationToken.findMany.mockResolvedValue(
        Array.from({ length: 5 }, (_, i) => ({ id: `vt-${i}` }))
      );
      mocks.prisma.verificationToken.deleteMany.mockResolvedValue({ count: 5 });

      await sweep();

      expect(mocks.prisma.verificationToken.findMany).toHaveBeenCalledTimes(1);
      expect(mocks.prisma.verificationToken.deleteMany).toHaveBeenCalledTimes(1);
    });

    it('loops through multiple full batches until a partial batch terminates the loop', async () => {
      const full = Array.from({ length: BATCH_SIZE }, (_, i) => ({ id: `vt-${i}` }));
      const partial = Array.from({ length: 3 }, (_, i) => ({ id: `vt-extra-${i}` }));

      mocks.prisma.verificationToken.findMany
        .mockResolvedValueOnce(full)
        .mockResolvedValueOnce(partial);
      mocks.prisma.verificationToken.deleteMany.mockResolvedValue({ count: BATCH_SIZE });

      const result = await sweep();

      expect(mocks.prisma.verificationToken.findMany).toHaveBeenCalledTimes(2);
      expect(mocks.prisma.verificationToken.deleteMany).toHaveBeenCalledTimes(2);
      expect(result.verificationTokens).toBe(BATCH_SIZE + BATCH_SIZE); // deleteMany always returns BATCH_SIZE in mock
    });
  });

  describe('duration monitoring', () => {
    it('result always includes a non-negative durationMs', async () => {
      const result = await sweep();
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('SLOW_THRESHOLD_MS is exported and equals 1000', () => {
      expect(SLOW_THRESHOLD_MS).toBe(1_000);
    });

    it('BATCH_SIZE is exported and equals 1000', () => {
      expect(BATCH_SIZE).toBe(1_000);
    });
  });
});

describe('integration: PasswordResetToken lifecycle', () => {
  it('expired unused token is deleted immediately', async () => {
    const id = 'prt-expired-unused';
    mocks.prisma.passwordResetToken.findMany
      .mockResolvedValueOnce([{ id }]) // unused pass
      .mockResolvedValue([]);           // used pass
    mocks.prisma.passwordResetToken.deleteMany.mockResolvedValueOnce({ count: 1 });

    const result = await sweep();

    expect(mocks.prisma.passwordResetToken.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [id] } },
    });
    expect(result.passwordResetTokens).toBe(1);
    expect(result.passwordResetTokensAuditExpired).toBe(0);
  });

  it('used token is preserved during the 30-day audit window', async () => {
    // Simulate the DB returning nothing for the used pass (within retention).
    mocks.prisma.passwordResetToken.findMany.mockResolvedValue([]);

    const result = await sweep();

    expect(result.passwordResetTokensAuditExpired).toBe(0);
    expect(mocks.prisma.passwordResetToken.deleteMany).not.toHaveBeenCalled();
  });

  it('used token past the audit window is deleted', async () => {
    const id = 'prt-old-used';
    mocks.prisma.passwordResetToken.findMany
      .mockResolvedValueOnce([])         // unused pass
      .mockResolvedValueOnce([{ id }]);  // used pass beyond retention
    mocks.prisma.passwordResetToken.deleteMany.mockResolvedValueOnce({ count: 1 });

    const result = await sweep();

    expect(result.passwordResetTokensAuditExpired).toBe(1);
    expect(mocks.prisma.passwordResetToken.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [id] } },
    });
  });

  it('running the sweep twice on the same set of tokens is idempotent', async () => {
    // First sweep: one unused expired token.
    mocks.prisma.passwordResetToken.findMany
      .mockResolvedValueOnce([{ id: 'prt-1' }]) // unused pass, sweep 1
      .mockResolvedValue([]);                    // all subsequent calls
    mocks.prisma.passwordResetToken.deleteMany.mockResolvedValueOnce({ count: 1 });

    const first = await sweep();
    const second = await sweep();

    expect(first.passwordResetTokens).toBe(1);
    expect(second.passwordResetTokens).toBe(0);
    expect(mocks.prisma.passwordResetToken.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('unused and used tokens in the same sweep are counted separately', async () => {
    mocks.prisma.passwordResetToken.findMany
      .mockResolvedValueOnce([{ id: 'prt-unused-a' }, { id: 'prt-unused-b' }])
      .mockResolvedValueOnce([{ id: 'prt-used-old' }]);
    mocks.prisma.passwordResetToken.deleteMany
      .mockResolvedValueOnce({ count: 2 })
      .mockResolvedValueOnce({ count: 1 });

    const result = await sweep();

    expect(result.passwordResetTokens).toBe(2);
    expect(result.passwordResetTokensAuditExpired).toBe(1);
    expect(result.totalDeleted).toBe(3);
  });

  it('future token (expiresAt in the future) is never touched', async () => {
    // The DB query uses expiresAt: { lt: now }; a future token is excluded.
    mocks.prisma.passwordResetToken.findMany.mockResolvedValue([]);

    const result = await sweep();

    expect(mocks.prisma.passwordResetToken.deleteMany).not.toHaveBeenCalled();
    expect(result.passwordResetTokens).toBe(0);
  });
});

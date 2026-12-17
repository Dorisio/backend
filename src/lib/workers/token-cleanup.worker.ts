/**
 * Expired token cleanup worker.
 *
 * Runs daily at 3 am (configurable).  Hard-deletes expired rows from every
 * token table:
 *
 *   - VerificationToken        — email-verification one-time tokens
 *   - PasswordResetToken       — password-reset one-time tokens
 *   - BlacklistedToken         — revoked JWT access tokens
 *   - BlacklistedRefreshToken  — rotated / revoked refresh tokens
 *
 * Design decisions
 * ─────────────────
 * Hard delete: these tokens are inherently short-lived and carry no audit
 * value once expired.  VerificationToken has no FK to User (plain String?),
 * so there are no cascade concerns.  PasswordResetToken has an optional FK
 * with onDelete: Cascade — that fires only when the *user* is deleted;
 * deleting the token row itself is always safe.
 *
 * PasswordResetToken audit trail: unused tokens are deleted as soon as they
 * expire.  Tokens that were actually used (used = true) are kept for
 * PASSWORD_RESET_USED_RETENTION_DAYS (30 days by default) so an admin can
 * correlate a past password-reset request to a login event.  After the
 * retention window they are deleted too.
 *
 * Batched: Prisma's deleteMany has no native LIMIT clause, so each pass
 * uses findMany({ take: BATCH_SIZE, select: { id } }) + deleteMany({ where:
 * { id: { in: ids } } }).  This keeps individual transactions short and
 * avoids lock pressure on high-volume tables.
 *
 * Idempotent: re-running the sweep when nothing is expired is a no-op.
 *
 * Duration monitoring: total wall-clock time is measured.  If it exceeds
 * SLOW_THRESHOLD_MS (1 s) a WARN is emitted, giving ops early visibility
 * before the 5-second budget is reached.
 */

import { Worker, Job } from 'bullmq';
import { PrismaClient } from '@prisma/client';
import { bullConnection, backoffStrategy, QUEUE_NAMES } from '../queue';
import { logger } from '../../utils/logger';

/** Maximum rows deleted per table per batch pass. */
export const BATCH_SIZE = 1_000;

/** Emit a WARN log when total sweep duration exceeds this (ms). */
export const SLOW_THRESHOLD_MS = 1_000;

/**
 * How long to keep *used* PasswordResetToken rows after they expire, in days.
 * Unused tokens are deleted as soon as they expire.
 * Override by setting PASSWORD_RESET_AUDIT_RETENTION_DAYS in the environment.
 */
export const PASSWORD_RESET_USED_RETENTION_DAYS: number = (() => {
  const env = Number(process.env.PASSWORD_RESET_AUDIT_RETENTION_DAYS);
  return Number.isFinite(env) && env > 0 ? env : 30;
})();

export interface TokenCleanupResult {
  verificationTokens: number;
  /** Expired unused PasswordResetTokens deleted. */
  passwordResetTokens: number;
  /** Used PasswordResetTokens past the audit-retention window deleted. */
  passwordResetTokensAuditExpired: number;
  blacklistedTokens: number;
  blacklistedRefreshTokens: number;
  totalDeleted: number;
  durationMs: number;
}

/**
 * Delete expired rows from a single table in BATCH_SIZE chunks.
 *
 * Because Prisma's deleteMany has no LIMIT clause, each pass selects up to
 * BATCH_SIZE ids then deletes exactly those rows.  The loop terminates as
 * soon as a pass returns fewer ids than BATCH_SIZE, meaning the table is
 * drained.
 *
 * @param findIds  Fetches up to `limit` ids of expired rows.
 * @param deleteIds  Deletes the given ids, returning the count removed.
 */
async function deleteExpiredBatched(
  findIds: (limit: number) => Promise<string[]>,
  deleteIds: (ids: string[]) => Promise<{ count: number }>
): Promise<number> {
  let total = 0;

  while (true) {
    const ids = await findIds(BATCH_SIZE);
    if (ids.length === 0) break;

    const { count } = await deleteIds(ids);
    total += count;

    if (ids.length < BATCH_SIZE) {
      // Fetched fewer than a full batch — no more rows remain.
      break;
    }
  }

  return total;
}

/**
 * Core sweep logic, exported for direct use in tests and one-off scripts.
 *
 * @param now          Reference "now" for deterministic tests.
 * @param prismaClient Optional Prisma instance; a fresh one is created if
 *                     omitted (worker passes its own long-lived instance).
 */
export async function cleanupExpiredTokens(
  now: Date = new Date(),
  prismaClient?: PrismaClient
): Promise<TokenCleanupResult> {
  const db = prismaClient ?? new PrismaClient();
  const startMs = Date.now();

  // Used PasswordResetTokens are kept for the audit-retention window.
  // Cutoff = now minus retention days; tokens created before this are deleted.
  const auditRetentionCutoff = new Date(
    now.getTime() - PASSWORD_RESET_USED_RETENTION_DAYS * 24 * 60 * 60 * 1_000
  );

  const [
    verificationTokens,
    passwordResetTokens,
    passwordResetTokensAuditExpired,
    blacklistedTokens,
    blacklistedRefreshTokens,
  ] = await Promise.all([
    // VerificationToken: delete all expired rows regardless of `used`.
    deleteExpiredBatched(
      (limit) =>
        db.verificationToken
          .findMany({ where: { expiresAt: { lt: now } }, select: { id: true }, take: limit })
          .then((rows) => rows.map((r) => r.id)),
      (ids) => db.verificationToken.deleteMany({ where: { id: { in: ids } } })
    ),

    // PasswordResetToken (unused): delete once expired — no audit value.
    deleteExpiredBatched(
      (limit) =>
        db.passwordResetToken
          .findMany({
            where: { expiresAt: { lt: now }, used: false },
            select: { id: true },
            take: limit,
          })
          .then((rows) => rows.map((r) => r.id)),
      (ids) => db.passwordResetToken.deleteMany({ where: { id: { in: ids } } })
    ),

    // PasswordResetToken (used): keep for audit; delete after retention window.
    deleteExpiredBatched(
      (limit) =>
        db.passwordResetToken
          .findMany({
            where: { used: true, createdAt: { lt: auditRetentionCutoff } },
            select: { id: true },
            take: limit,
          })
          .then((rows) => rows.map((r) => r.id)),
      (ids) => db.passwordResetToken.deleteMany({ where: { id: { in: ids } } })
    ),

    // BlacklistedToken: delete all expired rows.
    deleteExpiredBatched(
      (limit) =>
        db.blacklistedToken
          .findMany({ where: { expiresAt: { lt: now } }, select: { id: true }, take: limit })
          .then((rows) => rows.map((r) => r.id)),
      (ids) => db.blacklistedToken.deleteMany({ where: { id: { in: ids } } })
    ),

    // BlacklistedRefreshToken: delete all expired rows.
    deleteExpiredBatched(
      (limit) =>
        db.blacklistedRefreshToken
          .findMany({ where: { expiresAt: { lt: now } }, select: { id: true }, take: limit })
          .then((rows) => rows.map((r) => r.id)),
      (ids) => db.blacklistedRefreshToken.deleteMany({ where: { id: { in: ids } } })
    ),
  ]);

  const durationMs = Date.now() - startMs;
  const totalDeleted =
    verificationTokens +
    passwordResetTokens +
    passwordResetTokensAuditExpired +
    blacklistedTokens +
    blacklistedRefreshTokens;

  const result: TokenCleanupResult = {
    verificationTokens,
    passwordResetTokens,
    passwordResetTokensAuditExpired,
    blacklistedTokens,
    blacklistedRefreshTokens,
    totalDeleted,
    durationMs,
  };

  if (durationMs > SLOW_THRESHOLD_MS) {
    logger.warn(result, 'Token cleanup sweep exceeded slow threshold');
  } else {
    logger.info(result, 'Token cleanup sweep complete');
  }

  return result;
}

export function createTokenCleanupWorker() {
  // The worker owns its own PrismaClient; shared across all job invocations
  // on this process to avoid connection-pool churn.
  const prisma = new PrismaClient();

  const worker = new Worker(
    QUEUE_NAMES.tokenCleanup,
    async (_job: Job) => cleanupExpiredTokens(new Date(), prisma),
    {
      connection: bullConnection,
      concurrency: 1,
      settings: { backoffStrategy },
    }
  );

  worker.on('error', (error) => {
    logger.error('Token cleanup worker error:', error);
  });

  return worker;
}

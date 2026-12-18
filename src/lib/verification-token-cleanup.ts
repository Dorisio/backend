/**
 * Verification token and password reset token cleanup (#332, #333).
 *
 * Runs daily at 3 AM.  Hard-deletes expired token rows in batches to avoid
 * long-running transactions.
 *
 * VerificationToken (#332):
 * - Delete where expiresAt < now() — both used and unused
 * - No cascade concerns (userId is a plain String?, no FK in this model)
 *
 * PasswordResetToken (#333):
 * - Unused (used = false): delete once expired — no audit value
 * - Used (used = true): keep for PASSWORD_RESET_AUDIT_RETENTION_DAYS (default 30)
 *   then delete — provides an audit trail for support/fraud investigation
 * - Configurable via PASSWORD_RESET_AUDIT_RETENTION_DAYS env var
 *
 * Both:
 * - Batched: findMany({ take: BATCH_SIZE }) + deleteMany({ id: { in: ids } })
 * - Idempotent: re-running when nothing is expired is a no-op
 * - Duration monitored: WARN log if sweep exceeds SLOW_THRESHOLD_MS
 */
import { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';

export const BATCH_SIZE = 1_000;
export const SLOW_THRESHOLD_MS = 1_000;
export const PASSWORD_RESET_AUDIT_RETENTION_DAYS: number = (() => {
  const v = Number(process.env.PASSWORD_RESET_AUDIT_RETENTION_DAYS);
  return Number.isFinite(v) && v > 0 ? v : 30;
})();

export interface TokenCleanupStats {
  verificationTokensDeleted: number;
  passwordResetTokensUnusedDeleted: number;
  passwordResetTokensAuditExpiredDeleted: number;
  totalDeleted: number;
  durationMs: number;
  errors: string[];
}

async function deleteBatched(
  findIds: (limit: number) => Promise<{ id: string }[]>,
  deleteIds: (ids: string[]) => Promise<{ count: number }>,
): Promise<number> {
  let total = 0;
  while (true) {
    const rows = await findIds(BATCH_SIZE);
    if (rows.length === 0) break;
    const { count } = await deleteIds(rows.map((r) => r.id));
    total += count;
    if (rows.length < BATCH_SIZE) break;
  }
  return total;
}

export async function cleanupExpiredTokens(
  prisma: PrismaClient,
  now = new Date(),
): Promise<TokenCleanupStats> {
  const stats: TokenCleanupStats = {
    verificationTokensDeleted: 0,
    passwordResetTokensUnusedDeleted: 0,
    passwordResetTokensAuditExpiredDeleted: 0,
    totalDeleted: 0,
    durationMs: 0,
    errors: [],
  };

  const auditCutoff = new Date(now.getTime() - PASSWORD_RESET_AUDIT_RETENTION_DAYS * 86_400_000);
  const startMs = Date.now();

  // VerificationToken: delete all expired rows
  try {
    stats.verificationTokensDeleted = await deleteBatched(
      (limit) => prisma.verificationToken.findMany({ where: { expiresAt: { lt: now } }, select: { id: true }, take: limit }),
      (ids) => prisma.verificationToken.deleteMany({ where: { id: { in: ids } } }),
    );
  } catch (err) {
    const msg = `VerificationToken cleanup failed: ${err instanceof Error ? err.message : String(err)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  // PasswordResetToken (unused): delete once expired
  try {
    stats.passwordResetTokensUnusedDeleted = await deleteBatched(
      (limit) => prisma.passwordResetToken.findMany({ where: { expiresAt: { lt: now }, used: false }, select: { id: true }, take: limit }),
      (ids) => prisma.passwordResetToken.deleteMany({ where: { id: { in: ids } } }),
    );
  } catch (err) {
    const msg = `PasswordResetToken (unused) cleanup failed: ${err instanceof Error ? err.message : String(err)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  // PasswordResetToken (used): delete after audit retention window
  try {
    stats.passwordResetTokensAuditExpiredDeleted = await deleteBatched(
      (limit) => prisma.passwordResetToken.findMany({ where: { used: true, createdAt: { lt: auditCutoff } }, select: { id: true }, take: limit }),
      (ids) => prisma.passwordResetToken.deleteMany({ where: { id: { in: ids } } }),
    );
  } catch (err) {
    const msg = `PasswordResetToken (used/audit) cleanup failed: ${err instanceof Error ? err.message : String(err)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  stats.durationMs = Date.now() - startMs;
  stats.totalDeleted = stats.verificationTokensDeleted + stats.passwordResetTokensUnusedDeleted + stats.passwordResetTokensAuditExpiredDeleted;

  if (stats.durationMs > SLOW_THRESHOLD_MS) {
    logger.warn(stats, 'Token cleanup sweep exceeded slow threshold');
  } else {
    logger.info(stats, 'Token cleanup sweep complete');
  }

  return stats;
}

/**
 * Account freeze expiry sweep (#331).
 *
 * Automatically resolves time-based AccountFreeze records whose expiresAt
 * has passed.  Runs every 15 minutes via the cron scheduler.
 *
 * Rules:
 * - Query AccountFreeze where resolved = false AND expiresAt < now()
 * - Set resolved = true, resolvedAt = now()
 * - Write AuditLog entry with action = "account_freeze.auto_expired"
 * - duration = null means indefinite — never auto-expires
 * - Idempotent: re-running on the same freeze is a no-op (resolved guard)
 * - Manual admin resolves use action = "account_freeze.resolved" and are
 *   therefore distinguishable in audit queries
 */
import { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';

export const AUTO_EXPIRY_AUDIT_ACTION = 'account_freeze.auto_expired';
export const AUTO_EXPIRY_REASON = 'Automatic expiry';
const BATCH_SIZE = 200;

export interface AccountFreezeExpiryStats {
  expired: number;
  errors: string[];
}

export async function expireAccountFreezes(
  prisma: PrismaClient,
  now = new Date(),
): Promise<AccountFreezeExpiryStats> {
  const stats: AccountFreezeExpiryStats = { expired: 0, errors: [] };

  const expired = await prisma.accountFreeze.findMany({
    where: { resolved: false, expiresAt: { lt: now, not: null } },
    select: { id: true, creatorId: true },
    orderBy: { expiresAt: 'asc' },
    take: BATCH_SIZE,
  });

  if (expired.length === 0) return stats;
  logger.info({ count: expired.length }, 'Auto-expiring account freezes');

  for (const freeze of expired) {
    try {
      // Guard: only write if still unresolved (idempotent under concurrent runs)
      const result = await prisma.accountFreeze.updateMany({
        where: { id: freeze.id, resolved: false },
        data: { resolved: true, resolvedAt: now },
      });

      if (result.count === 0) continue; // already resolved concurrently

      await prisma.auditLog.create({
        data: {
          action: AUTO_EXPIRY_AUDIT_ACTION,
          resource: 'account_freeze',
          resourceId: freeze.id,
          changes: {
            resolved: { old: false, new: true },
            resolvedAt: { old: null, new: now.toISOString() },
            reason: { old: null, new: AUTO_EXPIRY_REASON },
          },
        },
      });

      stats.expired++;
      logger.info({ freezeId: freeze.id, creatorId: freeze.creatorId }, 'Account freeze auto-expired');
    } catch (err) {
      const msg = `Failed to expire freeze ${freeze.id}: ${err instanceof Error ? err.message : String(err)}`;
      logger.error(msg);
      stats.errors.push(msg);
    }
  }

  logger.info(`Account freeze expiry complete: ${stats.expired} resolved`);
  return stats;
}

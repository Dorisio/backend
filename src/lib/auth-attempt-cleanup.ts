/**
 * AuthAttempt cleanup job (Issue #338).
 *
 * Runs daily at 2 AM and deletes AuthAttempt rows older than 90 days.
 * Without this, the table grows unbounded and slows rate-limit and
 * fraud-detection queries that filter by recency.
 *
 * Rules:
 * - Delete AuthAttempt where createdAt < now - 90 days
 * - Keep the most recent 90 days for fraud investigation
 * - Batch delete (10 000 at a time) to avoid long-running transactions
 */

import { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';

const BATCH_SIZE = 10_000;
const RETENTION_DAYS = 90;

export interface AuthAttemptCleanupStats {
  deleted: number;
  errors: string[];
}

/**
 * Delete AuthAttempt records older than 90 days.
 */
export async function cleanupAuthAttempts(prisma: PrismaClient): Promise<AuthAttemptCleanupStats> {
  const stats: AuthAttemptCleanupStats = {
    deleted: 0,
    errors: [],
  };

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);

  logger.info(`Starting AuthAttempt cleanup: deleting records older than ${cutoff.toISOString()}`);

  try {
    while (true) {
      // Find a batch of IDs to delete
      const rows = await prisma.authAttempt.findMany({
        where: { createdAt: { lt: cutoff } },
        select: { id: true },
        take: BATCH_SIZE,
      });

      if (rows.length === 0) break;

      const ids = rows.map((r) => r.id);
      const result = await prisma.authAttempt.deleteMany({
        where: { id: { in: ids } },
      });

      stats.deleted += result.count;
      logger.debug(`AuthAttempt cleanup: deleted batch of ${result.count} records`);

      // Last (possibly partial) batch – done
      if (rows.length < BATCH_SIZE) break;
    }

    logger.info(`AuthAttempt cleanup completed: ${stats.deleted} records deleted`);
  } catch (error) {
    const msg = `AuthAttempt cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  if (stats.errors.length > 0) {
    logger.warn(
      `AuthAttempt cleanup had ${stats.errors.length} error(s): ${stats.errors.join('; ')}`
    );
  }

  return stats;
}

/**
 * Blacklisted token expiry cleanup job (Issue #334).
 *
 * Removes expired entries from BlacklistedToken and BlacklistedRefreshToken
 * every 6 hours. Without this, the blacklist tables grow unbounded, making
 * every token-check query slower over time.
 *
 * Rules:
 * - Delete BlacklistedToken where expiresAt < now()
 * - Delete BlacklistedRefreshToken where expiresAt < now()
 * - Batch delete (5000 at a time) to avoid long-running transactions
 */

import { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';

const BATCH_SIZE = 5_000;

export interface BlacklistedTokenCleanupStats {
  blacklistedTokensDeleted: number;
  blacklistedRefreshTokensDeleted: number;
  errors: string[];
}

/**
 * Delete expired blacklisted tokens in batches.
 * Returns the total number of rows deleted.
 */
async function deleteExpiredInBatches(
  deleteFn: (ids: string[]) => Promise<number>,
  findFn: () => Promise<{ id: string }[]>
): Promise<number> {
  let total = 0;

  while (true) {
    const rows = await findFn();
    if (rows.length === 0) break;

    const ids = rows.map((r) => r.id);
    const deleted = await deleteFn(ids);
    total += deleted;

    if (rows.length < BATCH_SIZE) break;
  }

  return total;
}

/**
 * Clean up expired entries from BlacklistedToken and BlacklistedRefreshToken.
 */
export async function cleanupBlacklistedTokens(
  prisma: PrismaClient
): Promise<BlacklistedTokenCleanupStats> {
  const stats: BlacklistedTokenCleanupStats = {
    blacklistedTokensDeleted: 0,
    blacklistedRefreshTokensDeleted: 0,
    errors: [],
  };

  const now = new Date();

  // 1. Clean up expired BlacklistedToken rows
  try {
    logger.info('Starting cleanup of expired BlacklistedToken rows');

    stats.blacklistedTokensDeleted = await deleteExpiredInBatches(
      async (ids) => {
        const result = await prisma.blacklistedToken.deleteMany({
          where: { id: { in: ids } },
        });
        return result.count;
      },
      () =>
        prisma.blacklistedToken.findMany({
          where: { expiresAt: { lt: now } },
          select: { id: true },
          take: BATCH_SIZE,
        })
    );

    logger.info(`Deleted ${stats.blacklistedTokensDeleted} expired BlacklistedToken rows`);
  } catch (error) {
    const msg = `Failed to clean up BlacklistedToken: ${error instanceof Error ? error.message : String(error)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  // 2. Clean up expired BlacklistedRefreshToken rows
  try {
    logger.info('Starting cleanup of expired BlacklistedRefreshToken rows');

    stats.blacklistedRefreshTokensDeleted = await deleteExpiredInBatches(
      async (ids) => {
        const result = await prisma.blacklistedRefreshToken.deleteMany({
          where: { id: { in: ids } },
        });
        return result.count;
      },
      () =>
        prisma.blacklistedRefreshToken.findMany({
          where: { expiresAt: { lt: now } },
          select: { id: true },
          take: BATCH_SIZE,
        })
    );

    logger.info(
      `Deleted ${stats.blacklistedRefreshTokensDeleted} expired BlacklistedRefreshToken rows`
    );
  } catch (error) {
    const msg = `Failed to clean up BlacklistedRefreshToken: ${error instanceof Error ? error.message : String(error)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  const total = stats.blacklistedTokensDeleted + stats.blacklistedRefreshTokensDeleted;
  logger.info(
    `Blacklisted token cleanup completed: ${total} total rows deleted ` +
      `(${stats.blacklistedTokensDeleted} tokens, ${stats.blacklistedRefreshTokensDeleted} refresh tokens)`
  );

  if (stats.errors.length > 0) {
    logger.warn(
      `Blacklisted token cleanup had ${stats.errors.length} error(s): ${stats.errors.join('; ')}`
    );
  }

  return stats;
}

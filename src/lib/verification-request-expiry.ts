/**
 * CreatorVerificationRequest expiry job.
 *
 * Auto-expires stale verification requests that have passed their expiresAt date.
 * Transitions status from "submitted" to "expired" and logs the event.
 *
 * Rules:
 * - Query requests with status = "submitted" AND expiresAt < now()
 * - Update status to "expired"
 * - Create CreatorVerificationEvent with action = "expired"
 * - Idempotent: safe to re-run on same request
 */

import { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';

interface ExpiryStats {
  requestsExpired: number;
  eventsCreated: number;
  errors: string[];
}

/**
 * Expire stale verification requests.
 */
export async function expireVerificationRequests(prisma: PrismaClient): Promise<ExpiryStats> {
  const stats: ExpiryStats = {
    requestsExpired: 0,
    eventsCreated: 0,
    errors: [],
  };

  const now = new Date();

  try {
    logger.info('Starting verification request expiry job');

    // Find all submitted requests that have expired
    const expiredRequests = await prisma.creatorVerificationRequest.findMany({
      where: {
        status: 'submitted',
        expiresAt: {
          lt: now,
        },
      },
      select: {
        id: true,
        creatorId: true,
      },
    });

    logger.info(`Found ${expiredRequests.length} expired verification requests`);

    for (const request of expiredRequests) {
      try {
        // Update request status to expired
        await prisma.creatorVerificationRequest.update({
          where: { id: request.id },
          data: { status: 'expired' },
        });

        // Create verification event
        await prisma.creatorVerificationEvent.create({
          data: {
            creatorId: request.creatorId,
            requestId: request.id,
            action: 'expired',
            reason: 'Verification request expired after expiresAt deadline',
          },
        });

        stats.requestsExpired++;
        stats.eventsCreated++;
      } catch (error) {
        const msg = `Failed to expire request ${request.id}: ${error instanceof Error ? error.message : String(error)}`;
        logger.error(msg);
        stats.errors.push(msg);
      }
    }

    logger.info(
      `Verification request expiry job completed: ${stats.requestsExpired} requests expired, ` +
        `${stats.eventsCreated} events created`
    );

    if (stats.errors.length > 0) {
      logger.warn(`Expiry job had ${stats.errors.length} error(s): ${stats.errors.join('; ')}`);
    }
  } catch (error) {
    const msg = `Fatal error in verification request expiry job: ${error instanceof Error ? error.message : String(error)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  return stats;
}

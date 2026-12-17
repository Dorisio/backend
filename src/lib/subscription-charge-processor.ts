/**
 * Subscription charge processor (Issue #346).
 *
 * Runs every 6 hours and processes active subscriptions that are due for
 * their next charge. For each due subscription it:
 *
 * 1. Creates a SubscriptionCharge row (idempotent via unique constraint on
 *    [subscriptionId, periodStart]).
 * 2. Creates a Tip linked to that charge.
 * 3. Updates the SubscriptionCharge to SUCCEEDED and records the tipId.
 * 4. Advances nextChargeAt by one billing interval and resets failedAttempts.
 *
 * On failure the charge is marked FAILED, failedAttempts is incremented, and
 * processing continues with the next subscription. The job is safe to re-run:
 * the unique([subscriptionId, periodStart]) constraint prevents duplicate
 * charges for the same billing period.
 */

import { PrismaClient, SubscriptionInterval, Prisma } from '@prisma/client';
import { logger } from '../utils/logger';

export interface SubscriptionChargeProcessorStats {
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  errors: string[];
}

/**
 * Advance a date by one subscription interval.
 */
function addInterval(date: Date, interval: SubscriptionInterval): Date {
  const next = new Date(date);
  switch (interval) {
    case 'DAILY':
      next.setDate(next.getDate() + 1);
      break;
    case 'WEEKLY':
      next.setDate(next.getDate() + 7);
      break;
    case 'MONTHLY':
      next.setMonth(next.getMonth() + 1);
      break;
    case 'YEARLY':
      next.setFullYear(next.getFullYear() + 1);
      break;
  }
  return next;
}

/**
 * Process all active subscriptions that are due for a charge.
 */
export async function processSubscriptionCharges(
  prisma: PrismaClient
): Promise<SubscriptionChargeProcessorStats> {
  const stats: SubscriptionChargeProcessorStats = {
    processed: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    errors: [],
  };

  const now = new Date();

  logger.info('Starting subscription charge processing');

  // Fetch all active subscriptions that are due.
  // The @@index([status, nextChargeAt]) index makes this sweep efficient.
  const dueSubscriptions = await prisma.subscription.findMany({
    where: {
      status: 'ACTIVE',
      nextChargeAt: { lte: now },
    },
    select: {
      id: true,
      supporterId: true,
      creatorId: true,
      amount: true,
      interval: true,
      currentPeriodStart: true,
      nextChargeAt: true,
      failedAttempts: true,
    },
  });

  logger.info(`Found ${dueSubscriptions.length} subscriptions due for charging`);

  for (const sub of dueSubscriptions) {
    stats.processed++;
    const periodStart = sub.currentPeriodStart;

    try {
      // ── Idempotency check ──────────────────────────────────────────────────
      // The unique([subscriptionId, periodStart]) constraint means a second run
      // of this job for the same period will hit a unique-constraint error from
      // the create call, which we catch below and treat as "skipped".
      const existingCharge = await prisma.subscriptionCharge.findUnique({
        where: { subscriptionId_periodStart: { subscriptionId: sub.id, periodStart } },
        select: { id: true, status: true },
      });

      if (existingCharge) {
        if (existingCharge.status === 'SUCCEEDED') {
          logger.debug(
            `Subscription ${sub.id}: charge for period ${periodStart.toISOString()} already succeeded – skipping`
          );
          stats.skipped++;
          continue;
        }
        // PENDING or FAILED charge already exists for this period – treat as a
        // retry attempt rather than creating a duplicate.
      }

      // ── Create charge record and tip in a single transaction ──────────────
      await prisma.$transaction(async (tx) => {
        // 1. Upsert the SubscriptionCharge (create on first attempt, update on retry)
        const charge = await tx.subscriptionCharge.upsert({
          where: { subscriptionId_periodStart: { subscriptionId: sub.id, periodStart } },
          create: {
            subscriptionId: sub.id,
            periodStart,
            amount: sub.amount,
            status: 'PENDING',
            attempt: 1,
          },
          update: {
            attempt: { increment: 1 },
            status: 'PENDING',
            failureReason: null,
          },
        });

        // 2. Create a Tip representing the charge
        const tip = await tx.tip.create({
          data: {
            fromUserId: sub.supporterId,
            creatorId: sub.creatorId,
            amount: parseFloat(sub.amount.toString()),
            assetCode: 'USDC',
            assetDecimals: 7,
            status: 'confirmed',
            message: `Subscription charge for period ${periodStart.toISOString()}`,
          },
        });

        // 3. Mark charge as succeeded and link the tip
        await tx.subscriptionCharge.update({
          where: { id: charge.id },
          data: { status: 'SUCCEEDED', tipId: tip.id },
        });

        // 4. Advance nextChargeAt and reset failedAttempts
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            currentPeriodStart: sub.nextChargeAt,
            nextChargeAt: addInterval(sub.nextChargeAt, sub.interval),
            failedAttempts: 0,
          },
        });
      });

      logger.info(
        `Subscription ${sub.id}: charged ${sub.amount} USDC for period ${periodStart.toISOString()}`
      );
      stats.succeeded++;
    } catch (error) {
      // Handle unique-constraint violation as a skip (idempotent re-run)
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        logger.debug(
          `Subscription ${sub.id}: unique constraint hit for period ${periodStart.toISOString()} – skipping`
        );
        stats.skipped++;
        continue;
      }

      const msg = `Subscription ${sub.id} charge failed: ${error instanceof Error ? error.message : String(error)}`;
      logger.error(msg);
      stats.errors.push(msg);
      stats.failed++;

      // Record the failure on the charge row (best-effort)
      try {
        await prisma.subscriptionCharge.upsert({
          where: { subscriptionId_periodStart: { subscriptionId: sub.id, periodStart } },
          create: {
            subscriptionId: sub.id,
            periodStart,
            amount: sub.amount,
            status: 'FAILED',
            failureReason: error instanceof Error ? error.message : String(error),
          },
          update: {
            status: 'FAILED',
            failureReason: error instanceof Error ? error.message : String(error),
            attempt: { increment: 1 },
          },
        });

        await prisma.subscription.update({
          where: { id: sub.id },
          data: { failedAttempts: { increment: 1 } },
        });
      } catch (innerError) {
        logger.error(
          `Failed to record charge failure for subscription ${sub.id}: ${innerError instanceof Error ? innerError.message : String(innerError)}`
        );
      }
    }
  }

  logger.info(
    `Subscription charge processing completed: ` +
      `processed=${stats.processed}, succeeded=${stats.succeeded}, ` +
      `failed=${stats.failed}, skipped=${stats.skipped}`
  );

  if (stats.errors.length > 0) {
    logger.warn(
      `Subscription charge processing had ${stats.errors.length} error(s): ${stats.errors.join('; ')}`
    );
  }

  return stats;
}

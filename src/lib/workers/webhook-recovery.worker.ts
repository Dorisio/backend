/**
 * Webhook pending-event recovery worker.
 *
 * BullMQ is the primary delivery mechanism: when `WebhookService.dispatchEvent`
 * creates a `WebhookEvent` row it immediately enqueues a BullMQ job. This worker
 * acts as a safety net for the rare case where a job is lost (Redis restart,
 * crash before the enqueue ack, etc.): every few minutes it scans for
 * `WebhookEvent` rows that have been `pending` long enough to be considered
 * orphaned and re-enqueues them.
 *
 * Re-enqueueing is idempotent: `webhookDispatchQueue.add` is called with the
 * delivery id as the BullMQ `jobId`. If the job already exists in the queue,
 * BullMQ silently skips the add.
 */

import { Worker, Job } from 'bullmq';
import { PrismaClient } from '@prisma/client';
import {
  bullConnection,
  backoffStrategy,
  webhookDispatchQueue,
  QUEUE_NAMES,
} from '../queue';
import { logger } from '../../utils/logger';

const prisma = new PrismaClient();

/** How old a pending event must be (ms) before it is considered orphaned. */
const ORPHAN_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes

/** Maximum events to re-enqueue per sweep to bound execution time. */
const RECOVERY_BATCH_SIZE = 100;

/** Maximum delivery attempts before the event is abandoned by the sweep. */
const MAX_ATTEMPTS = 5;

export async function recoverPendingWebhookEvents(): Promise<number> {
  const cutoff = new Date(Date.now() - ORPHAN_THRESHOLD_MS);

  const orphaned = await prisma.webhookEvent.findMany({
    where: {
      status: 'pending',
      attempts: { lt: MAX_ATTEMPTS },
      updatedAt: { lt: cutoff },
    },
    select: {
      id: true,
      webhookId: true,
      eventType: true,
      payload: true,
    },
    orderBy: { createdAt: 'asc' },
    take: RECOVERY_BATCH_SIZE,
  });

  if (orphaned.length === 0) {
    return 0;
  }

  logger.info({ count: orphaned.length }, 'Recovering orphaned pending webhook events');

  let recovered = 0;
  for (const event of orphaned) {
    try {
      let parsedPayload: unknown;
      try {
        parsedPayload = JSON.parse(event.payload);
      } catch {
        parsedPayload = event.payload;
      }

      // jobId = delivery id makes the add idempotent: if the job already
      // exists in BullMQ (e.g. it was enqueued successfully but we picked
      // it up before it ran), BullMQ will not create a duplicate.
      await webhookDispatchQueue.add(
        'dispatch-event',
        {
          webhookId: event.webhookId,
          eventId: event.id,
          eventType: event.eventType,
          payload: parsedPayload,
        },
        {
          attempts: MAX_ATTEMPTS,
          backoff: { type: 'exponential', delay: 2000 },
          jobId: event.id,
        }
      );

      // Bump updatedAt so the event won't be picked up again on the next sweep
      // before BullMQ has had a chance to process it.
      await prisma.webhookEvent.update({
        where: { id: event.id },
        data: { updatedAt: new Date() },
      });

      recovered++;
    } catch (error) {
      logger.error(
        { eventId: event.id, error: error instanceof Error ? error.message : String(error) },
        'Failed to recover webhook event'
      );
    }
  }

  logger.info({ recovered }, 'Webhook event recovery sweep complete');
  return recovered;
}

export function createWebhookRecoveryWorker() {
  const worker = new Worker(
    QUEUE_NAMES.webhookDispatch + '-recovery',
    async (_job: Job) => {
      const count = await recoverPendingWebhookEvents();
      return { recovered: count };
    },
    {
      connection: bullConnection,
      concurrency: 1,
      settings: { backoffStrategy },
    }
  );

  worker.on('error', (error) => {
    logger.error('Webhook recovery worker error:', error);
  });

  return worker;
}

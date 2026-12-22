import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import {
  deliverPendingWebhooks,
  type WebhookDeliveryPrisma,
  type WebhookFetcher,
} from '../webhook-delivery';

export const WEBHOOK_DELIVERY_QUEUE = 'webhook:deliver';
export const WEBHOOK_DELIVERY_JOB = 'deliver-pending';

export function createWebhookDeliveryQueue(connection: ConnectionOptions): Queue {
  return new Queue(WEBHOOK_DELIVERY_QUEUE, { connection });
}

export async function scheduleWebhookDelivery(queue: Queue, intervalMs: number): Promise<void> {
  await queue.upsertJobScheduler(
    WEBHOOK_DELIVERY_JOB,
    { every: intervalMs },
    {
      name: WEBHOOK_DELIVERY_JOB,
      opts: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1_000 },
        removeOnComplete: 100,
        removeOnFail: 1_000,
      },
    }
  );
}

export function createWebhookDeliveryWorker(
  deps: { prisma: WebhookDeliveryPrisma; fetcher?: WebhookFetcher },
  connection: ConnectionOptions
): Worker {
  return new Worker(
    WEBHOOK_DELIVERY_QUEUE,
    async () => deliverPendingWebhooks(deps),
    { connection, concurrency: 5 }
  );
}

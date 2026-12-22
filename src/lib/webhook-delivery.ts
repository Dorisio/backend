import type { PrismaClient } from '@prisma/client';
import { computeHmacSha256 } from './hmac';

export const WEBHOOK_MAX_RETRIES = 5;
export const WEBHOOK_RETRY_DELAYS_MS = [1_000, 4_000, 16_000, 64_000] as const;

export type WebhookDeliveryPrisma = Pick<PrismaClient, 'webhookEvent'>;
export type WebhookFetcher = (
  url: string,
  init: RequestInit
) => Promise<Pick<Response, 'ok' | 'status' | 'statusText'>>;

export interface WebhookDeliveryDeps {
  prisma: WebhookDeliveryPrisma;
  fetcher?: WebhookFetcher;
  now?: () => Date;
  batchSize?: number;
}

function retryDelay(attempt: number): number {
  return WEBHOOK_RETRY_DELAYS_MS[Math.min(attempt - 1, WEBHOOK_RETRY_DELAYS_MS.length - 1)];
}

export async function deliverPendingWebhooks(deps: WebhookDeliveryDeps): Promise<{
  delivered: number;
  retried: number;
  deadLettered: number;
}> {
  const now = deps.now?.() ?? new Date();
  const fetcher = deps.fetcher ?? fetch;
  const events = await deps.prisma.webhookEvent.findMany({
    where: {
      status: 'pending',
      attempts: { lt: WEBHOOK_MAX_RETRIES },
      OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
    },
    include: { webhook: { select: { url: true, secret: true } } },
    orderBy: { createdAt: 'asc' },
    take: deps.batchSize ?? 100,
  });

  let delivered = 0;
  let retried = 0;
  let deadLettered = 0;

  for (const event of events) {
    const attempt = event.attempts + 1;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetcher(event.webhook.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-event': event.eventType,
          'x-webhook-signature': `sha256=${computeHmacSha256(event.webhook.secret, event.payload)}`,
        },
        body: event.payload,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Webhook returned ${response.status} ${response.statusText}`);
      }

      await deps.prisma.webhookEvent.update({
        where: { id: event.id },
        data: {
          status: 'delivered',
          attempts: attempt,
          nextRetryAt: null,
          lastError: null,
        },
      });
      delivered += 1;
    } catch (error) {
      const failure = String(error);
      if (attempt >= WEBHOOK_MAX_RETRIES) {
        await deps.prisma.webhookEvent.update({
          where: { id: event.id },
          data: {
            status: 'dead_letter',
            attempts: attempt,
            nextRetryAt: null,
            lastError: failure,
          },
        });
        deadLettered += 1;
      } else {
        await deps.prisma.webhookEvent.update({
          where: { id: event.id },
          data: {
            status: 'pending',
            attempts: attempt,
            nextRetryAt: new Date(now.getTime() + retryDelay(attempt)),
            lastError: failure,
          },
        });
        retried += 1;
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  return { delivered, retried, deadLettered };
}

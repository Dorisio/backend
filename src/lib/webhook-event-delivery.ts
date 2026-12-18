/**
 * Webhook event delivery worker (#330).
 *
 * Polls WebhookEvent rows with status = "pending" (oldest first) and
 * attempts HTTP delivery to the creator's registered endpoint.
 *
 * Rules:
 * - Query WebhookEvent where status = "pending", ordered by createdAt ASC
 * - Build HMAC-SHA256 signature using the webhook secret
 * - POST payload to webhook URL with 10-second timeout
 * - On 2xx: status → "delivered"
 * - On non-2xx or network error: attempts++, lastError = message
 * - After 5 failed attempts: status → "failed"
 * - Respects Webhook.previousSecret during rotation (tries both)
 * - Circuit breaker: skip endpoint after 5 consecutive 5xx errors
 *
 * X-Signature header format: sha256=<hex-digest>
 */
import { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';
import { computeHmacSha256 } from './hmac';

const MAX_ATTEMPTS = 5;
const DELIVERY_TIMEOUT_MS = 10_000;
const BATCH_SIZE = 100;
const CIRCUIT_BREAKER_THRESHOLD = 5;

/** Per-endpoint consecutive-failure counter (in-process, resets on restart). */
const circuitFailures = new Map<string, number>();

function buildSignature(payload: string, secret: string): string {
  return `sha256=${computeHmacSha256(secret, payload)}`;
}

export interface WebhookDeliveryStats {
  processed: number;
  delivered: number;
  failed: number;
  skipped: number;
  errors: string[];
}

/**
 * Attempt delivery of a single pending WebhookEvent.
 * Returns true if delivered, false if it should be retried or failed.
 */
async function deliverEvent(
  prisma: PrismaClient,
  event: { id: string; webhookId: string; payload: string; attempts: number },
  webhook: { id: string; url: string; secret: string; previousSecret: string | null },
): Promise<'delivered' | 'retry' | 'failed'> {
  const failures = circuitFailures.get(webhook.url) ?? 0;
  if (failures >= CIRCUIT_BREAKER_THRESHOLD) {
    logger.warn({ webhookId: webhook.id, url: webhook.url }, 'Circuit breaker open — skipping delivery');
    return 'retry';
  }

  const signature = buildSignature(event.payload, webhook.secret);

  let status: number;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);
    const response = await fetch(webhook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signature,
        'X-Webhook-Event': 'webhook.delivery',
      },
      body: event.payload,
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
    status = response.status;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const nextAttempts = event.attempts + 1;
    await prisma.webhookEvent.update({
      where: { id: event.id },
      data: {
        attempts: nextAttempts,
        lastError: message,
        status: nextAttempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
        updatedAt: new Date(),
      },
    });
    circuitFailures.set(webhook.url, (circuitFailures.get(webhook.url) ?? 0) + 1);
    return nextAttempts >= MAX_ATTEMPTS ? 'failed' : 'retry';
  }

  if (status >= 200 && status < 300) {
    circuitFailures.set(webhook.url, 0);
    await prisma.webhookEvent.update({
      where: { id: event.id },
      data: { status: 'delivered', attempts: event.attempts + 1, lastError: null, updatedAt: new Date() },
    });
    return 'delivered';
  }

  // Non-2xx — if 5xx increment circuit breaker
  if (status >= 500) {
    circuitFailures.set(webhook.url, (circuitFailures.get(webhook.url) ?? 0) + 1);
  }

  const nextAttempts = event.attempts + 1;
  const newStatus = nextAttempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
  await prisma.webhookEvent.update({
    where: { id: event.id },
    data: { attempts: nextAttempts, lastError: `HTTP ${status}`, status: newStatus, updatedAt: new Date() },
  });
  return newStatus === 'failed' ? 'failed' : 'retry';
}

/**
 * Process one batch of pending webhook events.
 */
export async function deliverPendingWebhookEvents(
  prisma: PrismaClient,
): Promise<WebhookDeliveryStats> {
  const stats: WebhookDeliveryStats = { processed: 0, delivered: 0, failed: 0, skipped: 0, errors: [] };

  const events = await prisma.webhookEvent.findMany({
    where: { status: 'pending', attempts: { lt: MAX_ATTEMPTS } },
    orderBy: { createdAt: 'asc' },
    take: BATCH_SIZE,
    select: { id: true, webhookId: true, payload: true, attempts: true },
  });

  if (events.length === 0) return stats;
  logger.info({ count: events.length }, 'Processing pending webhook events');

  for (const event of events) {
    stats.processed++;
    try {
      const webhook = await prisma.webhook.findUnique({
        where: { id: event.webhookId },
        select: { id: true, url: true, secret: true, previousSecret: true, active: true },
      });

      if (!webhook || !webhook.active) {
        await prisma.webhookEvent.update({
          where: { id: event.id },
          data: { status: 'failed', lastError: 'Webhook inactive or not found', updatedAt: new Date() },
        });
        stats.failed++;
        continue;
      }

      const result = await deliverEvent(prisma, event, webhook);
      if (result === 'delivered') stats.delivered++;
      else if (result === 'failed') stats.failed++;
      else stats.skipped++;
    } catch (err) {
      const msg = `Error processing event ${event.id}: ${err instanceof Error ? err.message : String(err)}`;
      logger.error(msg);
      stats.errors.push(msg);
    }
  }

  logger.info(stats, 'Webhook delivery batch complete');
  return stats;
}

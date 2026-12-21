import type { PrismaClient } from '@prisma/client';
import type { Horizon } from '@stellar/stellar-sdk';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { logger } from '../../utils/logger';
import {
  STELLAR_SUBMISSION_MAX_ATTEMPTS,
  stellarBackoffDelayMs,
} from '../stellar-submission-queue';
import { isHorizonNotFound } from './horizon-errors';

/** BullMQ queue whose repeatable job sweeps submitted tips for ledger confirmation. */
export const STELLAR_CONFIRMATION_QUEUE = 'stellar:poll-confirmation';
export const STELLAR_CONFIRMATION_JOB = 'poll-confirmation';
export const TIP_CONFIRMED_EVENT = 'tip.confirmed';
const DEFAULT_BATCH_SIZE = 100;

export type ConfirmationPrisma = Pick<PrismaClient, 'tip' | '$transaction'>;
export type ConfirmationHorizon = Pick<Horizon.Server, 'transactions'>;

export interface ConfirmationDeps {
  prisma: ConfirmationPrisma;
  horizon: ConfirmationHorizon;
  batchSize?: number;
  now?: () => Date;
}

export interface ConfirmationSummary {
  confirmed: number;
  failed: number;
  pending: number;
}

interface SubmittedTip {
  id: string;
  transactionHash: string | null;
  version: number;
  fromUserId: string;
  creatorId: string;
  amount: number;
  assetCode: string;
  assetIssuer: string | null;
}

async function confirmTip(
  prisma: ConfirmationPrisma,
  tip: SubmittedTip,
  ledger: number,
  now: Date
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.tip.updateMany({
      where: { id: tip.id, status: 'processing', version: tip.version },
      data: { status: 'confirmed', version: { increment: 1 } },
    });
    if (count === 0) return false;

    await tx.referral.updateMany({
      where: { refereeId: tip.fromUserId, status: 'pending' },
      data: { status: 'converted', convertedAt: now },
    });

    const webhooks = await tx.webhook.findMany({
      where: { creatorId: tip.creatorId, active: true, events: { has: TIP_CONFIRMED_EVENT } },
      select: { id: true },
    });
    if (webhooks.length > 0) {
      const payload = JSON.stringify({
        event: TIP_CONFIRMED_EVENT,
        tipId: tip.id,
        creatorId: tip.creatorId,
        amount: tip.amount,
        assetCode: tip.assetCode,
        assetIssuer: tip.assetIssuer,
        transactionHash: tip.transactionHash,
        ledger,
        confirmedAt: now.toISOString(),
      });
      await tx.webhookEvent.createMany({
        data: webhooks.map((webhook) => ({
          webhookId: webhook.id,
          eventType: TIP_CONFIRMED_EVENT,
          payload,
        })),
      });
    }
    return true;
  });
}

async function failTip(prisma: ConfirmationPrisma, tip: SubmittedTip): Promise<boolean> {
  const { count } = await prisma.tip.updateMany({
    where: { id: tip.id, status: 'processing', version: tip.version },
    data: { status: 'failed', version: { increment: 1 } },
  });
  return count > 0;
}

/**
 * Checks every submitted tip (status `processing` with a transaction hash)
 * against Horizon. A successful transaction confirms the tip, converts the
 * sender's pending referral and queues `tip.confirmed` webhook events in one
 * database transaction; a failed one marks the tip failed. Transactions Horizon
 * does not know yet stay `processing` for the next sweep. A Horizon outage
 * fails the job after the rest of the batch is processed, so BullMQ retries it.
 */
export async function pollStellarConfirmations(
  deps: ConfirmationDeps
): Promise<ConfirmationSummary> {
  const now = deps.now ?? (() => new Date());
  const tips: SubmittedTip[] = await deps.prisma.tip.findMany({
    where: { status: 'processing', transactionHash: { not: null } },
    orderBy: { updatedAt: 'asc' },
    take: deps.batchSize ?? DEFAULT_BATCH_SIZE,
    select: {
      id: true,
      transactionHash: true,
      version: true,
      fromUserId: true,
      creatorId: true,
      amount: true,
      assetCode: true,
      assetIssuer: true,
    },
  });

  const summary: ConfirmationSummary = { confirmed: 0, failed: 0, pending: 0 };
  let networkError: unknown = null;

  for (const tip of tips) {
    let record;
    try {
      record = await deps.horizon
        .transactions()
        .transaction(tip.transactionHash as string)
        .call();
    } catch (error) {
      if (isHorizonNotFound(error)) {
        summary.pending += 1;
      } else {
        networkError = error;
        logger.warn({ tipId: tip.id, error: String(error) }, 'Horizon lookup failed');
      }
      continue;
    }

    if (record.successful) {
      if (await confirmTip(deps.prisma, tip, record.ledger_attr, now())) summary.confirmed += 1;
    } else if (await failTip(deps.prisma, tip)) {
      summary.failed += 1;
      logger.error(
        { tipId: tip.id, transactionHash: tip.transactionHash, resultXdr: record.result_xdr },
        'Stellar transaction failed on the ledger'
      );
    }
  }

  if (networkError) throw networkError;
  return summary;
}

export function createConfirmationQueue(connection: ConnectionOptions): Queue {
  return new Queue(STELLAR_CONFIRMATION_QUEUE, { connection });
}

/** Registers the repeatable sweep; re-running with the same interval is a no-op. */
export async function scheduleConfirmationPolling(queue: Queue, intervalMs: number): Promise<void> {
  await queue.upsertJobScheduler(
    STELLAR_CONFIRMATION_JOB,
    { every: intervalMs },
    {
      name: STELLAR_CONFIRMATION_JOB,
      opts: {
        attempts: STELLAR_SUBMISSION_MAX_ATTEMPTS,
        backoff: { type: 'custom' },
        removeOnComplete: 100,
        removeOnFail: 1_000,
      },
    }
  );
}

export function createConfirmationWorker(
  deps: ConfirmationDeps,
  connection: ConnectionOptions
): Worker {
  return new Worker(STELLAR_CONFIRMATION_QUEUE, () => pollStellarConfirmations(deps), {
    connection,
    concurrency: 1,
    settings: { backoffStrategy: stellarBackoffDelayMs },
  });
}

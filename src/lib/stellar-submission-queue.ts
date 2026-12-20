import { Queue } from 'bullmq';
import { logger } from '../utils/logger';

/** BullMQ queue that carries tip submissions to the Stellar worker. */
export const STELLAR_SUBMISSION_QUEUE = 'stellar:submit-transaction';

/** Job name inside STELLAR_SUBMISSION_QUEUE. */
export const STELLAR_SUBMISSION_JOB = 'submit-transaction';

export interface StellarSubmissionJobData {
  tipId: string;
  fromUserId: string;
  creatorId: string;
  amount: number;
  assetCode: string;
  assetIssuer: string | null;
  assetDecimals: number;
}

/** Attempts per submission job before the tip is marked failed. */
export const STELLAR_SUBMISSION_MAX_ATTEMPTS = 5;

/** Retry delay: 2^attemptsMade seconds, capped at 32s (2s, 4s, 8s, 16s). */
export function stellarBackoffDelayMs(attemptsMade: number): number {
  return Math.min(2 ** attemptsMade, 32) * 1_000;
}

let queue: Queue<StellarSubmissionJobData> | null = null;

export function redisConnection() {
  const url = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    ...(url.username && url.username !== 'default' ? { username: url.username } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
  };
}

export function getStellarSubmissionQueue(): Queue<StellarSubmissionJobData> {
  if (!queue) {
    queue = new Queue<StellarSubmissionJobData>(STELLAR_SUBMISSION_QUEUE, {
      connection: redisConnection(),
      defaultJobOptions: {
        attempts: STELLAR_SUBMISSION_MAX_ATTEMPTS,
        backoff: { type: 'custom' },
        removeOnComplete: 1_000,
        removeOnFail: 5_000,
      },
    });
  }
  return queue;
}

/**
 * Queue a pending tip for asynchronous submission to Stellar.
 * The tip id doubles as the job id so a retried request cannot enqueue twice.
 */
export async function enqueueStellarSubmission(data: StellarSubmissionJobData): Promise<void> {
  try {
    await getStellarSubmissionQueue().add(STELLAR_SUBMISSION_JOB, data, {
      jobId: `stellar-submit-${data.tipId}`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ tipId: data.tipId, error: message }, 'Failed to enqueue Stellar submission job');
    throw error;
  }
}

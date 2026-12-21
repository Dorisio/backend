import { Queue } from 'bullmq';
import { getConfig } from '../config/loader';
import { logger } from '../utils/logger';
import { CircuitBreaker } from './circuit-breaker';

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
  /** Correlation id of the request that created the tip, for log tracing. */
  requestId?: string;
}

/** Attempts per submission job before the tip is marked failed. */
export const STELLAR_SUBMISSION_MAX_ATTEMPTS = 5;

/** Retry delay: 2^attemptsMade seconds, capped at 32s (2s, 4s, 8s, 16s). */
export function stellarBackoffDelayMs(attemptsMade: number): number {
  return Math.min(2 ** attemptsMade, 32) * 1_000;
}

let queue: Queue<StellarSubmissionJobData> | null = null;
let redisBreaker: CircuitBreaker | null = null;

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

export function getRedisCircuitBreaker(): CircuitBreaker {
  if (!redisBreaker) {
    const cfg = getConfig();
    redisBreaker = new CircuitBreaker('redis-submission-queue', {
      failureThreshold: cfg.CIRCUIT_BREAKER_VOLUME_THRESHOLD,
      resetTimeoutMs: cfg.CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
      successThreshold: cfg.CIRCUIT_BREAKER_SUCCESS_THRESHOLD,
      timeoutMs: cfg.CIRCUIT_BREAKER_TIMEOUT_MS,
    });
  }
  return redisBreaker;
}

export interface StellarSubmissionQueueDeps {
  queue?: Pick<Queue<StellarSubmissionJobData>, 'add'>;
  breaker?: CircuitBreaker;
}

/**
 * Queue a pending tip for asynchronous submission to Stellar.
 * The tip id doubles as the job id so a retried request cannot enqueue twice.
 */
export async function enqueueStellarSubmission(
  data: StellarSubmissionJobData,
  deps: StellarSubmissionQueueDeps = {}
): Promise<void> {
  try {
    const queueForEnqueue = deps.queue ?? getStellarSubmissionQueue();
    const breaker = deps.breaker ?? getRedisCircuitBreaker();
    await breaker.execute(() =>
      queueForEnqueue.add(STELLAR_SUBMISSION_JOB, data, {
        jobId: `stellar-submit-${data.tipId}`,
      })
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ tipId: data.tipId, error: message }, 'Failed to enqueue Stellar submission job');
    throw error;
  }
}

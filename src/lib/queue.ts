import { logger } from '../utils/logger';

export type JobRetryStatus = 'retrying' | 'exhausted';

export interface FailedJobRecord {
  jobId: string;
  queueName: string;
  jobName: string;
  attempt: number;
  maxAttempts: number;
  retryStatus: JobRetryStatus;
  errorMessage: string;
  stack?: string;
  requestId?: string;
  timestamp: string;
}

export interface LogFailedJobInput {
  jobId: string;
  queueName: string;
  jobName: string;
  attempt: number;
  maxAttempts?: number;
  error: unknown;
  requestId?: string;
  timestamp?: string;
}

export interface BullLikeJob {
  id?: string | number;
  name?: string;
  attemptsMade?: number;
  opts?: { attempts?: number };
  failedReason?: string;
  stacktrace?: string[];
  data?: { requestId?: string; [key: string]: unknown };
  finishedOn?: number;
  timestamp?: number;
}

export interface BullLikeQueue {
  name: string;
  getFailed(start?: number, end?: number): Promise<BullLikeJob[]>;
  getFailedCount?: () => Promise<number>;
}

export interface BullLikeEventEmitter {
  on(event: 'failed', handler: (job: BullLikeJob | undefined, err: Error) => void): unknown;
}

function normalizeError(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) {
    return { message: error.message, stack: error.stack };
  }
  return { message: String(error) };
}

/**
 * Emit a structured Pino error log for any failed background job.
 * Captures job ID, attempt count, retry status, error message, stack trace,
 * ISO timestamp, and optional requestId for request correlation.
 */
export function logFailedJob(input: LogFailedJobInput): FailedJobRecord {
  const maxAttempts = Math.max(1, input.maxAttempts ?? 1);
  const attempt = Math.max(1, input.attempt);
  const retryStatus: JobRetryStatus = attempt < maxAttempts ? 'retrying' : 'exhausted';
  const { message, stack } = normalizeError(input.error);

  const record: FailedJobRecord = {
    jobId: input.jobId,
    queueName: input.queueName,
    jobName: input.jobName,
    attempt,
    maxAttempts,
    retryStatus,
    errorMessage: message,
    ...(stack ? { stack } : {}),
    ...(input.requestId ? { requestId: input.requestId } : {}),
    timestamp: input.timestamp ?? new Date().toISOString(),
  };

  logger.error(record, 'Background job failed');
  return record;
}

/**
 * Attach a structured `'failed'` event handler to a BullMQ Worker or Queue.
 */
export function attachQueueFailureHandlers(
  emitter: BullLikeEventEmitter,
  queueName: string,
): void {
  emitter.on('failed', (job, err) => {
    logFailedJob({
      jobId: job?.id !== undefined ? String(job.id) : 'unknown',
      queueName,
      jobName: job?.name ?? 'unknown',
      attempt: job?.attemptsMade ?? 1,
      maxAttempts: job?.opts?.attempts ?? 1,
      error: err ?? new Error(job?.failedReason ?? 'Unknown job failure'),
      requestId: typeof job?.data?.requestId === 'string' ? job.data.requestId : undefined,
    });
  });
}

function toFailedJobRecord(queueName: string, job: BullLikeJob): FailedJobRecord {
  const maxAttempts = Math.max(1, job.opts?.attempts ?? 1);
  const attempt = Math.max(1, job.attemptsMade ?? 1);
  const retryStatus: JobRetryStatus = attempt < maxAttempts ? 'retrying' : 'exhausted';
  const epochMs = job.finishedOn ?? job.timestamp;

  return {
    jobId: job.id !== undefined ? String(job.id) : 'unknown',
    queueName,
    jobName: job.name ?? 'unknown',
    attempt,
    maxAttempts,
    retryStatus,
    errorMessage: job.failedReason ?? 'Unknown job failure',
    ...(job.stacktrace && job.stacktrace.length > 0 ? { stack: job.stacktrace.join('\n') } : {}),
    ...(typeof job.data?.requestId === 'string' ? { requestId: job.data.requestId } : {}),
    timestamp: epochMs ? new Date(epochMs).toISOString() : new Date().toISOString(),
  };
}

/**
 * Query failed jobs from one or more BullMQ queues backed by Redis.
 * Enforces bounded pagination (limit capped at 100) and avoids leaking job payloads.
 */
export async function getFailedJobsFromQueues(
  queues: readonly BullLikeQueue[],
  options: { queue?: string; limit?: number; offset?: number } = {},
): Promise<{ jobs: FailedJobRecord[]; total: number; limit: number; offset: number }> {
  const limit = Math.max(1, Math.min(100, options.limit ?? 25));
  const offset = Math.max(0, options.offset ?? 0);
  const targetQueues = options.queue
    ? queues.filter((q) => q.name === options.queue)
    : queues;

  const jobs: FailedJobRecord[] = [];
  let total = 0;

  for (const queue of targetQueues) {
    const failed = await queue.getFailed(offset, offset + limit - 1);
    const count = queue.getFailedCount ? await queue.getFailedCount() : failed.length;
    total += count;
    for (const job of failed) {
      jobs.push(toFailedJobRecord(queue.name, job));
    }
  }

  return {
    jobs: jobs.slice(0, limit),
    total,
    limit,
    offset,
  };
}

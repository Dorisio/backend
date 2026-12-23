import { EventEmitter } from 'node:events';
import Fastify from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { logger } from '../utils/logger';
import {
  attachQueueFailureHandlers,
  getFailedJobsFromQueues,
  logFailedJob,
  type BullLikeQueue,
} from './queue';
import { adminJobRoutes } from '../routes/admin-jobs';

describe('logFailedJob', () => {
  it('logs structured context including retrying status, stack, timestamp, and requestId', () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    const err = new Error('Network timeout');

    const record = logFailedJob({
      jobId: 'job-42',
      queueName: 'webhooks',
      jobName: 'dispatch-webhook',
      attempt: 2,
      maxAttempts: 5,
      error: err,
      requestId: 'req-abc',
      timestamp: '2026-12-21T10:00:00.000Z',
    });

    expect(record).toMatchObject({
      jobId: 'job-42',
      queueName: 'webhooks',
      jobName: 'dispatch-webhook',
      attempt: 2,
      maxAttempts: 5,
      retryStatus: 'retrying',
      errorMessage: 'Network timeout',
      requestId: 'req-abc',
      timestamp: '2026-12-21T10:00:00.000Z',
    });
    expect(record.stack).toContain('Network timeout');
    expect(spy).toHaveBeenCalledWith(record, 'Background job failed');
    spy.mockRestore();
  });

  it('marks retryStatus as exhausted when attempt reaches maxAttempts', () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => logger);

    const record = logFailedJob({
      jobId: 'job-99',
      queueName: 'emails',
      jobName: 'send-receipt',
      attempt: 3,
      maxAttempts: 3,
      error: new Error('SMTP rejected'),
    });

    expect(record.retryStatus).toBe('exhausted');
    spy.mockRestore();
  });
});

describe('attachQueueFailureHandlers', () => {
  it('logs BullMQ failed events with full context', () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    const emitter = new EventEmitter();

    attachQueueFailureHandlers(emitter, 'stellar-confirmations');
    emitter.emit(
      'failed',
      {
        id: 'tx-1',
        name: 'poll-confirmation',
        attemptsMade: 1,
        opts: { attempts: 5 },
        data: { requestId: 'req-xyz' },
      },
      new Error('Horizon 503'),
    );

    expect(spy).toHaveBeenCalledTimes(1);
    const [payload] = spy.mock.calls[0];
    expect(payload).toMatchObject({
      jobId: 'tx-1',
      queueName: 'stellar-confirmations',
      jobName: 'poll-confirmation',
      attempt: 1,
      maxAttempts: 5,
      retryStatus: 'retrying',
      errorMessage: 'Horizon 503',
      requestId: 'req-xyz',
    });
    spy.mockRestore();
  });
});

describe('getFailedJobsFromQueues', () => {
  it('returns normalized failed jobs with bounded pagination', async () => {
    const queue: BullLikeQueue = {
      name: 'webhooks',
      getFailedCount: vi.fn().mockResolvedValue(2),
      getFailed: vi.fn().mockResolvedValue([
        {
          id: '101',
          name: 'dispatch',
          attemptsMade: 5,
          opts: { attempts: 5 },
          failedReason: '500 Internal Server Error',
          stacktrace: ['Error: 500 Internal Server Error'],
          data: { requestId: 'req-1', secret: 'should-not-leak' },
          finishedOn: Date.UTC(2026, 11, 21, 9, 0, 0),
        },
      ]),
    };

    const result = await getFailedJobsFromQueues([queue], { limit: 10, offset: 0 });
    expect(result.total).toBe(2);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({
      jobId: '101',
      queueName: 'webhooks',
      retryStatus: 'exhausted',
      requestId: 'req-1',
    });
    expect((result.jobs[0] as unknown as Record<string, unknown>).secret).toBeUndefined();
  });
});

describe('adminJobRoutes', () => {
  function createMockPrisma() {
    return {
      user: { findUnique: vi.fn() },
    } as unknown as PrismaClient & { user: { findUnique: ReturnType<typeof vi.fn> } };
  }

  it('enforces admin auth on GET /api/admin/jobs/failed', async () => {
    const prisma = createMockPrisma();
    const queue: BullLikeQueue = {
      name: 'webhooks',
      getFailed: vi.fn().mockResolvedValue([]),
      getFailedCount: vi.fn().mockResolvedValue(0),
    };
    const app = Fastify();
    await app.register(adminJobRoutes(prisma, [queue]));
    await app.ready();

    // Unauthenticated
    const unauth = await app.inject({ method: 'GET', url: '/api/admin/jobs/failed' });
    expect(unauth.statusCode).toBe(401);

    // Non-admin user
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', role: 'user' });
    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/admin/jobs/failed',
      headers: { 'x-user-id': 'u1' },
    });
    expect(forbidden.statusCode).toBe(403);

    // Admin user
    prisma.user.findUnique.mockResolvedValue({ id: 'a1', role: 'admin' });
    const ok = await app.inject({
      method: 'GET',
      url: '/api/admin/jobs/failed?limit=10',
      headers: { 'x-user-id': 'a1' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ jobs: [], total: 0, limit: 10, offset: 0 });

    await app.close();
  });
});

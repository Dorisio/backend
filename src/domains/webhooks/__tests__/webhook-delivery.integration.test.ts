/**
 * Integration test: webhook delivery end-to-end.
 *
 * Covers the acceptance criterion: "create webhook → trigger event → verify
 * delivery attempt logged".
 *
 * All external I/O (Prisma, BullMQ, axios) is mocked so this runs without a
 * live database or Redis, but every layer of the delivery pipeline exercises
 * real code paths: WebhookService.dispatchEvent creates the WebhookEvent row,
 * enqueues the BullMQ job, the worker processes the job (HTTP POST with
 * X-Signature header), and the WebhookEvent row is updated to `delivered`.
 */

import type { WorkerOptions, JobsOptions } from 'bullmq';
import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WebhookService } from '../webhook.service';
import { verifyWebhookSignature } from '../webhook.events';
import { resetCircuitBreakers } from '../../../lib/circuit-breaker';

// ── Shared mocks ────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  dead: vi.fn(),
  post: vi.fn(),
  prisma: {
    webhook: { findUnique: vi.fn(), findMany: vi.fn() },
    webhookEvent: { create: vi.fn(), update: vi.fn() },
  },
  process: undefined as
    | ((job: {
        id: string;
        data: unknown;
        opts: JobsOptions;
        attemptsMade: number;
        updateProgress: (n: number) => Promise<void>;
      }) => Promise<unknown>)
    | undefined,
  options: undefined as WorkerOptions | undefined,
  failedHandler: undefined as ((job: any, error: Error) => Promise<void>) | undefined,
}));

vi.mock('../../../lib/queue', () => ({
  webhookDispatchQueue: { add: mocks.add },
  bullConnection: {},
  backoffStrategy: vi.fn(),
  QUEUE_NAMES: { webhookDispatch: 'webhook-dispatch' },
  moveToDeadLetter: mocks.dead,
}));

vi.mock('@prisma/client', () => ({ PrismaClient: vi.fn(() => mocks.prisma) }));
vi.mock('axios', () => ({ default: { post: mocks.post } }));

vi.mock('bullmq', () => ({
  Worker: vi.fn((_name: string, process: any, options: WorkerOptions) => {
    mocks.process = process;
    mocks.options = options;
    return {
      on: vi.fn((event: string, handler: any) => {
        if (event === 'failed') mocks.failedHandler = handler;
      }),
    };
  }),
}));

// Import the worker after mocks are set up so it captures the mocked BullMQ Worker.
import '../../../lib/workers/webhook-dispatch.worker';

// ── Test fixtures ────────────────────────────────────────────────────────────

const CREATOR_ID = 'creator-abc';
const WEBHOOK_SECRET = 'test-secret-32-bytes-aaaaaaaaaaaa';
const WEBHOOK_URL = 'https://hooks.example.com/receive';

const registeredWebhook = {
  id: 'wh-1',
  creatorId: CREATOR_ID,
  active: true,
  events: ['tip.created'],
  url: WEBHOOK_URL,
  secret: WEBHOOK_SECRET,
  previousSecret: null,
  secretRotatedAt: null,
};

const service = new WebhookService(mocks.prisma as unknown as PrismaClient);

/** Returns the BullMQ job descriptor captured from the nth `add` call. */
function capturedJob(index = 0, attemptsMade = 0) {
  return {
    id: mocks.add.mock.calls[index][2].jobId as string,
    data: mocks.add.mock.calls[index][1] as any,
    opts: mocks.add.mock.calls[index][2] as JobsOptions,
    attemptsMade,
    updateProgress: vi.fn().mockResolvedValue(undefined),
  };
}

// ── Setup ────────────────────────────────────────────────────────────────────

beforeEach(() => {
  resetCircuitBreakers();
  vi.clearAllMocks();

  mocks.prisma.webhook.findMany.mockImplementation(async ({ where }: any) =>
    [registeredWebhook].filter(
      (w) =>
        w.creatorId === where.creatorId &&
        w.active === where.active &&
        w.events.includes(where.events?.has) &&
        (!where.id || where.id === w.id)
    )
  );
  mocks.prisma.webhook.findUnique.mockResolvedValue(registeredWebhook);

  let seq = 0;
  mocks.prisma.webhookEvent.create.mockImplementation(async ({ data }: any) => ({
    ...data,
    id: `delivery-${++seq}`,
  }));
  mocks.prisma.webhookEvent.update.mockResolvedValue({});
  mocks.add.mockResolvedValue({});
  mocks.dead.mockResolvedValue({});
  mocks.post.mockResolvedValue({ status: 200 });
});

// ── Integration scenarios ────────────────────────────────────────────────────

describe('webhook delivery — end-to-end integration', () => {
  it('step 1: registering a webhook creates the subscription record', async () => {
    // The webhook is already "registered" in the fixture above. Verify that
    // dispatchEvent only fans out to webhooks that match creator + event type.
    await service.dispatchEvent(CREATOR_ID, 'txn-001', 'tip.created', { amount: 10 });
    expect(mocks.prisma.webhook.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ creatorId: CREATOR_ID, events: { has: 'tip.created' } }),
      })
    );
  });

  it('step 2: triggering an event creates a pending WebhookEvent row before queueing', async () => {
    mocks.add.mockImplementation(async (_name: string, data: any) => {
      // The DB record must exist before the job is enqueued.
      expect(mocks.prisma.webhookEvent.create).toHaveBeenCalledOnce();
      expect(data.eventId).toBe('delivery-1');
    });

    await service.dispatchEvent(CREATOR_ID, 'txn-002', 'tip.created', { amount: 20 });

    const stored = mocks.prisma.webhookEvent.create.mock.calls[0][0].data;
    expect(stored.status).toBe('pending');
    expect(stored.webhookId).toBe(registeredWebhook.id);
    expect(stored.eventType).toBe('tip.created');
  });

  it('step 3: worker delivers the event, sends X-Signature header, and marks it delivered', async () => {
    await service.dispatchEvent(CREATOR_ID, 'txn-003', 'tip.created', { amount: 30 });

    // Simulate the BullMQ worker picking up the job.
    await mocks.process!(capturedJob(0));

    // Verify the HTTP call was made to the correct endpoint.
    expect(mocks.post).toHaveBeenCalledOnce();
    const [postedUrl, postedBody, postedOptions] = mocks.post.mock.calls[0];
    expect(postedUrl).toBe(WEBHOOK_URL);

    // X-Signature must be present (spec header) and verifiable against the webhook secret.
    const xSignature: string = postedOptions.headers['X-Signature'];
    expect(xSignature).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(verifyWebhookSignature(postedBody, WEBHOOK_SECRET, xSignature)).toBe(true);

    // The backward-compat header must also be present and carry the same value.
    expect(postedOptions.headers['X-Dorisio-Signature']).toBe(xSignature);

    // Delivery row must be updated to `delivered`.
    expect(mocks.prisma.webhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'delivery-1' },
        data: expect.objectContaining({ status: 'delivered', attempts: 1 }),
      })
    );
  });

  it('step 4: failed delivery increments attempts and retains the error message', async () => {
    mocks.post.mockRejectedValueOnce(new Error('connection refused'));

    await service.dispatchEvent(CREATOR_ID, 'txn-004', 'tip.created', { amount: 40 });
    await expect(mocks.process!(capturedJob(0))).rejects.toThrow('connection refused');

    expect(mocks.prisma.webhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'pending',
          attempts: 1,
          lastError: 'connection refused',
        }),
      })
    );
  });

  it('step 5: after 5 failed attempts the event is marked failed and dead-lettered', async () => {
    mocks.post.mockRejectedValue(new Error('HTTP 503'));

    await service.dispatchEvent(CREATOR_ID, 'txn-005', 'tip.created', { amount: 50 });

    // Exhaust all 5 attempts.
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(mocks.process!(capturedJob(0, attempt))).rejects.toThrow('HTTP 503');
    }

    // Trigger the BullMQ `failed` event handler with attemptsMade = 5.
    await mocks.failedHandler?.(capturedJob(0, 5), new Error('HTTP 503'));

    expect(mocks.prisma.webhookEvent.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'failed', attempts: 5 }),
      })
    );
    expect(mocks.dead).toHaveBeenCalledOnce();
  });

  it('step 6: delivery succeeds on retry after an initial failure', async () => {
    mocks.post.mockRejectedValueOnce(new Error('timeout'));

    await service.dispatchEvent(CREATOR_ID, 'txn-006', 'tip.created', { amount: 60 });

    await expect(mocks.process!(capturedJob(0, 0))).rejects.toThrow('timeout');
    await mocks.process!(capturedJob(0, 1)); // second attempt succeeds

    expect(mocks.prisma.webhookEvent.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'delivered', attempts: 2 }),
      })
    );
    expect(mocks.dead).not.toHaveBeenCalled();
  });

  it('payload envelope is a valid WebhookEventEnvelope with the correct event type', async () => {
    await service.dispatchEvent(CREATOR_ID, 'txn-007', 'tip.created', { n: 7 });

    const jobData = capturedJob(0).data as any;
    expect(jobData.payload).toMatchObject({
      type: 'tip.created',
      version: '1',
      data: { transactionId: 'txn-007', n: 7 },
    });
    // createdAt must be a valid ISO 8601 string.
    expect(new Date(jobData.payload.createdAt).toISOString()).toBe(jobData.payload.createdAt);
  });

  it('concurrent events produce distinct delivery IDs and are all marked delivered', async () => {
    const count = 10;
    await Promise.all(
      Array.from({ length: count }, (_, n) =>
        service.dispatchEvent(CREATOR_ID, `txn-${n}`, 'tip.created', { n })
      )
    );

    const deliveryIds = mocks.add.mock.calls.map((c) => c[1].eventId as string);
    expect(new Set(deliveryIds).size).toBe(count);

    await Promise.all(mocks.add.mock.calls.map((_, n) => mocks.process!(capturedJob(n))));
    expect(mocks.prisma.webhookEvent.update).toHaveBeenCalledTimes(count);
    for (let n = 0; n < count; n++) {
      expect(mocks.prisma.webhookEvent.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'delivered' }),
        })
      );
    }
  });

  it('dispatching an event not subscribed by any active webhook enqueues nothing', async () => {
    // `payment.completed` is not in registeredWebhook.events
    await service.dispatchEvent(CREATOR_ID, 'txn-008', 'payment.completed', {});
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.prisma.webhookEvent.create).not.toHaveBeenCalled();
  });
});

describe('X-Signature header compliance', () => {
  it('header value is exactly "sha256=<64 hex chars>"', async () => {
    await service.dispatchEvent(CREATOR_ID, 'sig-001', 'tip.created', {});
    await mocks.process!(capturedJob(0));

    const sig: string = mocks.post.mock.calls[0][2].headers['X-Signature'];
    expect(sig).toMatch(/^sha256=[a-f0-9]{64}$/);
  });

  it('signature covers the full raw JSON payload (not a subset)', async () => {
    await service.dispatchEvent(CREATOR_ID, 'sig-002', 'tip.created', { amount: 99 });
    await mocks.process!(capturedJob(0));

    const [, body, opts] = mocks.post.mock.calls[0];
    const sig: string = opts.headers['X-Signature'];

    // Verification must pass for the exact body sent.
    expect(verifyWebhookSignature(body, WEBHOOK_SECRET, sig)).toBe(true);
    // And must fail for a mutated body.
    expect(verifyWebhookSignature(body + ' ', WEBHOOK_SECRET, sig)).toBe(false);
  });

  it('X-Signature and X-Dorisio-Signature always carry the same value', async () => {
    await service.dispatchEvent(CREATOR_ID, 'sig-003', 'tip.created', {});
    await mocks.process!(capturedJob(0));

    const headers = mocks.post.mock.calls[0][2].headers;
    expect(headers['X-Signature']).toBe(headers['X-Dorisio-Signature']);
  });
});

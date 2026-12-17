/**
 * Tests for the webhook pending-event recovery sweep.
 *
 * The sweep re-enqueues any WebhookEvent rows that are `pending`, have fewer
 * than 5 attempts, and have not been touched for 5+ minutes (orphaned jobs).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// ── Mocks ────────────────────────────────────────────────────────────────────
// vi.mock factories are hoisted to the top of the file, so variables they
// reference must be declared with vi.hoisted() to be available at hoist time.

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  prisma: {
    webhookEvent: {
      findMany: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock('../../queue', () => ({
  bullConnection: {},
  backoffStrategy: vi.fn(),
  webhookDispatchQueue: { add: mocks.add },
  QUEUE_NAMES: { webhookDispatch: 'webhook-dispatch' },
}));

vi.mock('@prisma/client', () => ({
  PrismaClient: vi.fn(() => mocks.prisma),
}));

vi.mock('bullmq', () => ({
  Worker: vi.fn(() => ({ on: vi.fn() })),
}));

import { recoverPendingWebhookEvents } from '../webhook-recovery.worker';

// ── Setup ────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.webhookEvent.update.mockResolvedValue({});
  mocks.add.mockResolvedValue({});
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe('recoverPendingWebhookEvents', () => {
  it('returns 0 when there are no orphaned events', async () => {
    mocks.prisma.webhookEvent.findMany.mockResolvedValue([]);
    const count = await recoverPendingWebhookEvents();
    expect(count).toBe(0);
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('re-enqueues each orphaned event with the delivery id as jobId', async () => {
    const orphans = [
      { id: 'ev-1', webhookId: 'wh-1', eventType: 'tip.created', payload: '{"type":"tip.created"}' },
      { id: 'ev-2', webhookId: 'wh-2', eventType: 'payment.completed', payload: '{}' },
    ];
    mocks.prisma.webhookEvent.findMany.mockResolvedValue(orphans);

    const count = await recoverPendingWebhookEvents();

    expect(count).toBe(2);
    expect(mocks.add).toHaveBeenCalledTimes(2);

    expect(mocks.add).toHaveBeenCalledWith(
      'dispatch-event',
      expect.objectContaining({ webhookId: 'wh-1', eventId: 'ev-1', eventType: 'tip.created' }),
      expect.objectContaining({ jobId: 'ev-1', attempts: 5 })
    );
    expect(mocks.add).toHaveBeenCalledWith(
      'dispatch-event',
      expect.objectContaining({ webhookId: 'wh-2', eventId: 'ev-2', eventType: 'payment.completed' }),
      expect.objectContaining({ jobId: 'ev-2', attempts: 5 })
    );
  });

  it('bumps updatedAt on each recovered event so the next sweep skips it', async () => {
    mocks.prisma.webhookEvent.findMany.mockResolvedValue([
      { id: 'ev-3', webhookId: 'wh-3', eventType: 'tip.created', payload: '{}' },
    ]);

    await recoverPendingWebhookEvents();

    expect(mocks.prisma.webhookEvent.update).toHaveBeenCalledWith({
      where: { id: 'ev-3' },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it('queries for pending events older than 5 minutes with fewer than 5 attempts', async () => {
    mocks.prisma.webhookEvent.findMany.mockResolvedValue([]);
    const before = Date.now();

    await recoverPendingWebhookEvents();

    const call = mocks.prisma.webhookEvent.findMany.mock.calls[0][0];

    expect(call.where.status).toBe('pending');
    expect(call.where.attempts).toEqual({ lt: 5 });

    // cutoff must be ~5 minutes ago (allow 1 s of test execution slack)
    const cutoff: Date = call.where.updatedAt.lt;
    expect(cutoff.getTime()).toBeLessThanOrEqual(before - 5 * 60 * 1000);
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(Date.now() - 5 * 60 * 1000 - 1000);
  });

  it('continues recovering remaining events when one enqueue fails', async () => {
    mocks.prisma.webhookEvent.findMany.mockResolvedValue([
      { id: 'ev-fail', webhookId: 'wh-x', eventType: 'tip.created', payload: '{}' },
      { id: 'ev-ok', webhookId: 'wh-y', eventType: 'tip.created', payload: '{}' },
    ]);
    mocks.add
      .mockRejectedValueOnce(new Error('Redis unavailable'))
      .mockResolvedValueOnce({});

    const count = await recoverPendingWebhookEvents();

    // Only the successful one is counted.
    expect(count).toBe(1);
    expect(mocks.add).toHaveBeenCalledTimes(2);
  });

  it('parses JSON payload and passes the parsed object to the job', async () => {
    const payload = { type: 'tip.created', data: { amount: 42 } };
    mocks.prisma.webhookEvent.findMany.mockResolvedValue([
      { id: 'ev-json', webhookId: 'wh-j', eventType: 'tip.created', payload: JSON.stringify(payload) },
    ]);

    await recoverPendingWebhookEvents();

    const jobData = mocks.add.mock.calls[0][1];
    expect(jobData.payload).toEqual(payload);
  });

  it('falls back to the raw string when JSON parsing fails', async () => {
    mocks.prisma.webhookEvent.findMany.mockResolvedValue([
      { id: 'ev-raw', webhookId: 'wh-r', eventType: 'tip.created', payload: 'not-json' },
    ]);

    await recoverPendingWebhookEvents();

    const jobData = mocks.add.mock.calls[0][1];
    expect(jobData.payload).toBe('not-json');
  });
});

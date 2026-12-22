import { describe, expect, it, vi } from 'vitest';
import { deliverPendingWebhooks, WEBHOOK_MAX_RETRIES } from './webhook-delivery';

describe('webhook delivery retries', () => {
  it('schedules a retry and moves exhausted events to dead-letter', async () => {
    const now = new Date('2026-12-22T10:00:00Z');
    const events = [
      {
        id: 'evt_retry',
        eventType: 'tip.confirmed',
        payload: '{}',
        attempts: 0,
        webhook: { url: 'https://example.com/hook', secret: 'secret' },
      },
      {
        id: 'evt_dead',
        eventType: 'tip.confirmed',
        payload: '{}',
        attempts: WEBHOOK_MAX_RETRIES - 1,
        webhook: { url: 'https://example.com/hook', secret: 'secret' },
      },
    ];
    const update = vi.fn().mockResolvedValue({});
    const prisma = {
      webhookEvent: {
        findMany: vi.fn().mockResolvedValue(events),
        update,
      },
    };
    const fetcher = vi.fn().mockRejectedValue(new Error('offline'));

    await deliverPendingWebhooks({
      prisma: prisma as any,
      fetcher: fetcher as any,
      now: () => now,
    });

    expect(update).toHaveBeenNthCalledWith(1, {
      where: { id: 'evt_retry' },
      data: expect.objectContaining({
        status: 'pending',
        attempts: 1,
        nextRetryAt: new Date('2026-12-22T10:00:01Z'),
      }),
    });
    expect(update).toHaveBeenNthCalledWith(2, {
      where: { id: 'evt_dead' },
      data: expect.objectContaining({
        status: 'dead_letter',
        attempts: WEBHOOK_MAX_RETRIES,
        nextRetryAt: null,
      }),
    });
  });
});

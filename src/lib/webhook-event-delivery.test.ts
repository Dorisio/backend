import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { deliverPendingWebhookEvents } from './webhook-event-delivery';
import { computeHmacSha256 } from './hmac';

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const mockPrisma = {
  webhookEvent: { findMany: vi.fn(), update: vi.fn() },
  webhook: { findUnique: vi.fn() },
} as unknown as PrismaClient;

const WEBHOOK_URL = 'https://example.com/hook';
const WEBHOOK_SECRET = 'test-secret-32-bytes-aaaaaaaaaa';

const pendingEvent = { id: 'evt-1', webhookId: 'wh-1', payload: '{"type":"tip.created"}', attempts: 0 };
const activeWebhook = { id: 'wh-1', url: WEBHOOK_URL, secret: WEBHOOK_SECRET, previousSecret: null, active: true };

function ok() { return Promise.resolve({ status: 200 }); }
function serverError() { return Promise.resolve({ status: 503 }); }

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('deliverPendingWebhookEvents', () => {
  it('returns empty stats when no pending events exist', async () => {
    vi.mocked(mockPrisma.webhookEvent.findMany).mockResolvedValue([]);
    const stats = await deliverPendingWebhookEvents(mockPrisma);
    expect(stats.processed).toBe(0);
    expect(stats.delivered).toBe(0);
  });

  it('delivers a pending event and marks it delivered on 2xx', async () => {
    vi.mocked(mockPrisma.webhookEvent.findMany).mockResolvedValue([pendingEvent] as any);
    vi.mocked(mockPrisma.webhook.findUnique).mockResolvedValue(activeWebhook as any);
    vi.mocked(mockPrisma.webhookEvent.update).mockResolvedValue({} as any);
    mockFetch.mockResolvedValue({ status: 200 });

    const stats = await deliverPendingWebhookEvents(mockPrisma);

    expect(stats.delivered).toBe(1);
    expect(mockPrisma.webhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'delivered' }) })
    );
  });

  it('sends X-Signature header with sha256= prefix verifiable against the secret', async () => {
    vi.mocked(mockPrisma.webhookEvent.findMany).mockResolvedValue([pendingEvent] as any);
    vi.mocked(mockPrisma.webhook.findUnique).mockResolvedValue(activeWebhook as any);
    vi.mocked(mockPrisma.webhookEvent.update).mockResolvedValue({} as any);
    mockFetch.mockImplementation((_url: string, init: RequestInit) => {
      const sig = (init.headers as Record<string, string>)['X-Signature'];
      expect(sig).toMatch(/^sha256=[a-f0-9]{64}$/);
      const expected = `sha256=${computeHmacSha256(WEBHOOK_SECRET, pendingEvent.payload)}`;
      expect(sig).toBe(expected);
      return Promise.resolve({ status: 200 });
    });

    await deliverPendingWebhookEvents(mockPrisma);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it('increments attempts and keeps pending on non-2xx', async () => {
    vi.mocked(mockPrisma.webhookEvent.findMany).mockResolvedValue([pendingEvent] as any);
    vi.mocked(mockPrisma.webhook.findUnique).mockResolvedValue(activeWebhook as any);
    vi.mocked(mockPrisma.webhookEvent.update).mockResolvedValue({} as any);
    mockFetch.mockResolvedValue({ status: 400 });

    const stats = await deliverPendingWebhookEvents(mockPrisma);

    expect(stats.delivered).toBe(0);
    expect(mockPrisma.webhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ attempts: 1, status: 'pending' }) })
    );
  });

  it('marks event failed after MAX_ATTEMPTS non-2xx responses', async () => {
    const exhaustedEvent = { ...pendingEvent, attempts: 4 };
    vi.mocked(mockPrisma.webhookEvent.findMany).mockResolvedValue([exhaustedEvent] as any);
    vi.mocked(mockPrisma.webhook.findUnique).mockResolvedValue(activeWebhook as any);
    vi.mocked(mockPrisma.webhookEvent.update).mockResolvedValue({} as any);
    mockFetch.mockResolvedValue({ status: 500 });

    const stats = await deliverPendingWebhookEvents(mockPrisma);

    expect(stats.failed).toBe(1);
    expect(mockPrisma.webhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) })
    );
  });

  it('marks event failed when webhook is inactive', async () => {
    vi.mocked(mockPrisma.webhookEvent.findMany).mockResolvedValue([pendingEvent] as any);
    vi.mocked(mockPrisma.webhook.findUnique).mockResolvedValue({ ...activeWebhook, active: false } as any);
    vi.mocked(mockPrisma.webhookEvent.update).mockResolvedValue({} as any);

    const stats = await deliverPendingWebhookEvents(mockPrisma);

    expect(stats.failed).toBe(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('records network error message in lastError', async () => {
    vi.mocked(mockPrisma.webhookEvent.findMany).mockResolvedValue([pendingEvent] as any);
    vi.mocked(mockPrisma.webhook.findUnique).mockResolvedValue(activeWebhook as any);
    vi.mocked(mockPrisma.webhookEvent.update).mockResolvedValue({} as any);
    mockFetch.mockRejectedValue(new Error('connection refused'));

    await deliverPendingWebhookEvents(mockPrisma);

    expect(mockPrisma.webhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastError: 'connection refused' }) })
    );
  });

  it('queries pending events ordered oldest-first with attempt guard', async () => {
    vi.mocked(mockPrisma.webhookEvent.findMany).mockResolvedValue([]);
    await deliverPendingWebhookEvents(mockPrisma);
    expect(mockPrisma.webhookEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: 'pending', attempts: { lt: 5 } },
        orderBy: { createdAt: 'asc' },
      })
    );
  });
});

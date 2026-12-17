import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { expireVerificationRequests } from './verification-request-expiry';

// Mock Prisma client
const mockPrisma = {
  creatorVerificationRequest: {
    findMany: vi.fn(),
    update: vi.fn(),
  },
  creatorVerificationEvent: {
    create: vi.fn(),
  },
} as unknown as PrismaClient;

describe('Verification Request Expiry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should expire submitted requests that have passed expiresAt', async () => {
    const now = new Date();
    const requestId = 'req-123';
    const creatorId = 'creator-456';

    const mockFindMany = vi.mocked(mockPrisma.creatorVerificationRequest.findMany);
    const mockUpdate = vi.mocked(mockPrisma.creatorVerificationRequest.update);
    const mockCreateEvent = vi.mocked(mockPrisma.creatorVerificationEvent.create);

    mockFindMany.mockResolvedValue([
      {
        id: requestId,
        creatorId: creatorId,
      },
    ]);

    mockUpdate.mockResolvedValue({
      id: requestId,
      status: 'expired',
    });

    mockCreateEvent.mockResolvedValue({
      id: 'event-123',
      creatorId: creatorId,
      requestId: requestId,
      action: 'expired',
      reason: 'Verification request expired after expiresAt deadline',
      actorId: null,
      metadata: null,
      createdAt: now,
    });

    const stats = await expireVerificationRequests(mockPrisma);

    expect(stats.requestsExpired).toBe(1);
    expect(stats.eventsCreated).toBe(1);
    expect(stats.errors).toHaveLength(0);

    expect(mockFindMany).toHaveBeenCalledWith({
      where: {
        status: 'submitted',
        expiresAt: {
          lt: expect.any(Date),
        },
      },
      select: {
        id: true,
        creatorId: true,
      },
    });

    expect(mockUpdate).toHaveBeenCalledWith({
      where: { id: requestId },
      data: { status: 'expired' },
    });

    expect(mockCreateEvent).toHaveBeenCalledWith({
      data: {
        creatorId: creatorId,
        requestId: requestId,
        action: 'expired',
        reason: 'Verification request expired after expiresAt deadline',
      },
    });
  });

  it('should handle multiple expired requests', async () => {
    const now = new Date();
    const requests = [
      { id: 'req-1', creatorId: 'creator-1' },
      { id: 'req-2', creatorId: 'creator-2' },
      { id: 'req-3', creatorId: 'creator-3' },
    ];

    const mockFindMany = vi.mocked(mockPrisma.creatorVerificationRequest.findMany);
    const mockUpdate = vi.mocked(mockPrisma.creatorVerificationRequest.update);
    const mockCreateEvent = vi.mocked(mockPrisma.creatorVerificationEvent.create);

    mockFindMany.mockResolvedValue(requests);
    mockUpdate.mockResolvedValue({ id: '', status: 'expired' });
    mockCreateEvent.mockResolvedValue({
      id: 'event-id',
      creatorId: '',
      requestId: '',
      action: 'expired',
      reason: '',
      actorId: null,
      metadata: null,
      createdAt: now,
    });

    const stats = await expireVerificationRequests(mockPrisma);

    expect(stats.requestsExpired).toBe(3);
    expect(stats.eventsCreated).toBe(3);
    expect(stats.errors).toHaveLength(0);
    expect(mockUpdate).toHaveBeenCalledTimes(3);
    expect(mockCreateEvent).toHaveBeenCalledTimes(3);
  });

  it('should return empty stats when no requests are expired', async () => {
    const mockFindMany = vi.mocked(mockPrisma.creatorVerificationRequest.findMany);
    mockFindMany.mockResolvedValue([]);

    const stats = await expireVerificationRequests(mockPrisma);

    expect(stats.requestsExpired).toBe(0);
    expect(stats.eventsCreated).toBe(0);
    expect(stats.errors).toHaveLength(0);
  });

  it('should handle errors gracefully and continue processing', async () => {
    const now = new Date();
    const requests = [
      { id: 'req-1', creatorId: 'creator-1' },
      { id: 'req-2', creatorId: 'creator-2' },
    ];

    const mockFindMany = vi.mocked(mockPrisma.creatorVerificationRequest.findMany);
    const mockUpdate = vi.mocked(mockPrisma.creatorVerificationRequest.update);
    const mockCreateEvent = vi.mocked(mockPrisma.creatorVerificationEvent.create);

    mockFindMany.mockResolvedValue(requests);

    // First request fails on update, second succeeds
    mockUpdate
      .mockRejectedValueOnce(new Error('Database error'))
      .mockResolvedValueOnce({ id: 'req-2', status: 'expired' });

    mockCreateEvent.mockResolvedValue({
      id: 'event-id',
      creatorId: '',
      requestId: '',
      action: 'expired',
      reason: '',
      actorId: null,
      metadata: null,
      createdAt: now,
    });

    const stats = await expireVerificationRequests(mockPrisma);

    expect(stats.requestsExpired).toBe(1);
    expect(stats.eventsCreated).toBe(1);
    expect(stats.errors).toHaveLength(1);
    expect(stats.errors[0]).toContain('Database error');
  });

  it('should be idempotent - safe to re-run on same request', async () => {
    const now = new Date();
    const requestId = 'req-123';
    const creatorId = 'creator-456';

    const mockFindMany = vi.mocked(mockPrisma.creatorVerificationRequest.findMany);
    const mockUpdate = vi.mocked(mockPrisma.creatorVerificationRequest.update);
    const mockCreateEvent = vi.mocked(mockPrisma.creatorVerificationEvent.create);

    // First run - request is submitted
    mockFindMany.mockResolvedValueOnce([{ id: requestId, creatorId: creatorId }]);
    mockUpdate.mockResolvedValueOnce({ id: requestId, status: 'expired' });
    mockCreateEvent.mockResolvedValueOnce({
      id: 'event-1',
      creatorId: creatorId,
      requestId: requestId,
      action: 'expired',
      reason: 'Verification request expired after expiresAt deadline',
      actorId: null,
      metadata: null,
      createdAt: now,
    });

    const stats1 = await expireVerificationRequests(mockPrisma);
    expect(stats1.requestsExpired).toBe(1);

    // Second run - no submitted requests found (status is now "expired")
    vi.clearAllMocks();
    mockFindMany.mockResolvedValueOnce([]);

    const stats2 = await expireVerificationRequests(mockPrisma);
    expect(stats2.requestsExpired).toBe(0);
    expect(stats2.eventsCreated).toBe(0);
  });
});

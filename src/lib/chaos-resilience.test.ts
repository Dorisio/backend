import { describe, expect, it, vi } from 'vitest';
import { installDatabaseCircuitBreaker } from './database-circuit-breaker';
import { CircuitBreaker, CircuitBreakerOpenError } from './circuit-breaker';
import {
  enqueueStellarSubmission,
  type StellarSubmissionJobData,
} from './stellar-submission-queue';
import { DatabaseUnavailableError } from '../utils/errors';

const jobData: StellarSubmissionJobData = {
  tipId: 'tip-1',
  fromUserId: 'user-1',
  creatorId: 'creator-1',
  amount: 10,
  assetCode: 'USDC',
  assetIssuer: 'issuer-1',
  assetDecimals: 7,
};

function breakerAt(
  name: string,
  clock: { now: number },
  failureThreshold = 2
): CircuitBreaker {
  return new CircuitBreaker(name, {
    failureThreshold,
    resetTimeoutMs: 100,
    successThreshold: 1,
    timeoutMs: 1_000,
    now: () => clock.now,
  });
}

describe('chaos resilience', () => {
  it('trips database circuit and returns 503 while DB is down, then recovers', async () => {
    let middleware:
      | ((params: unknown, next: (params: unknown) => Promise<unknown>) => Promise<unknown>)
      | undefined;
    const prisma = {
      $use: vi.fn((handler) => {
        middleware = handler;
      }),
    };
    const clock = { now: 0 };
    const breaker = breakerAt('database', clock);
    installDatabaseCircuitBreaker(prisma as never, breaker);

    const unavailable = Object.assign(new Error('database down'), { code: 'P1001' });
    const next = vi.fn(async () => {
      throw unavailable;
    });

    await expect(middleware?.({}, next)).rejects.toMatchObject({
      statusCode: 503,
      code: 'DATABASE_UNAVAILABLE',
    });
    await expect(middleware?.({}, next)).rejects.toBeInstanceOf(DatabaseUnavailableError);
    await expect(middleware?.({}, next)).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(next).toHaveBeenCalledTimes(2);

    clock.now = 101;
    next.mockResolvedValueOnce({ id: 'user-1' });
    await expect(middleware?.({}, next)).resolves.toEqual({ id: 'user-1' });
    expect(breaker.currentState).toBe('closed');
  });

  it('trips Redis queue circuit, rejects the thundering herd, and recovers', async () => {
    const clock = { now: 0 };
    const breaker = breakerAt('redis', clock);
    const add = vi.fn().mockRejectedValue(new Error('redis down'));
    const queue = { add };

    await expect(
      enqueueStellarSubmission(jobData, { queue: queue as never, breaker })
    ).rejects.toThrow('redis down');
    await expect(
      enqueueStellarSubmission(jobData, { queue: queue as never, breaker })
    ).rejects.toThrow('redis down');
    await expect(
      enqueueStellarSubmission(jobData, { queue: queue as never, breaker })
    ).rejects.toBeInstanceOf(CircuitBreakerOpenError);
    expect(add).toHaveBeenCalledTimes(2);

    clock.now = 101;
    add.mockResolvedValueOnce({ id: 'job-1' });
    await expect(
      enqueueStellarSubmission(jobData, { queue: queue as never, breaker })
    ).resolves.toBeUndefined();
    expect(breaker.currentState).toBe('closed');
  });
});

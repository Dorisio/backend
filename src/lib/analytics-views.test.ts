import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  ANALYTICS_VIEWS,
  getCreatorEarnings,
  getPaymentSummary,
  getUserActivity,
  refreshAnalyticsViews,
} from './analytics-views';

function createMockPrisma() {
  return {
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRawUnsafe: vi.fn().mockResolvedValue(0),
  } as unknown as PrismaClient & {
    $queryRaw: ReturnType<typeof vi.fn>;
    $executeRawUnsafe: ReturnType<typeof vi.fn>;
  };
}

describe('analytics-views', () => {
  it('queries creator_earnings view without multi-table joins', async () => {
    const prisma = createMockPrisma();
    await getCreatorEarnings(prisma, 'creator-1');

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, param] = prisma.$queryRaw.mock.calls[0];
    const sql = strings.join(' ');
    expect(sql).toContain('"creator_earnings"');
    expect(sql).not.toMatch(/\bJOIN\b/i);
    expect(param).toBe('creator-1');
  });

  it('queries payment_summary view with day and optional status filters', async () => {
    const prisma = createMockPrisma();
    await getPaymentSummary(prisma, { days: 7, status: 'succeeded' });

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, daysParam, statusParam] = prisma.$queryRaw.mock.calls[0];
    const sql = strings.join(' ');
    expect(sql).toContain('"payment_summary"');
    expect(sql).not.toMatch(/\bJOIN\b/i);
    expect(daysParam).toBe(7);
    expect(statusParam).toBe('succeeded');
  });

  it('queries user_activity view without multi-table joins', async () => {
    const prisma = createMockPrisma();
    await getUserActivity(prisma, 'user-1');

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, param] = prisma.$queryRaw.mock.calls[0];
    const sql = strings.join(' ');
    expect(sql).toContain('"user_activity"');
    expect(sql).not.toMatch(/\bJOIN\b/i);
    expect(param).toBe('user-1');
  });

  it('refreshes all analytics materialized views concurrently', async () => {
    const prisma = createMockPrisma();
    const result = await refreshAnalyticsViews(prisma);

    expect(result.refreshed).toEqual([...ANALYTICS_VIEWS]);
    expect(prisma.$executeRawUnsafe).toHaveBeenCalledTimes(3);
    expect(prisma.$executeRawUnsafe).toHaveBeenNthCalledWith(
      1,
      'REFRESH MATERIALIZED VIEW CONCURRENTLY "creator_earnings"',
    );
    expect(prisma.$executeRawUnsafe).toHaveBeenNthCalledWith(
      2,
      'REFRESH MATERIALIZED VIEW CONCURRENTLY "payment_summary"',
    );
    expect(prisma.$executeRawUnsafe).toHaveBeenNthCalledWith(
      3,
      'REFRESH MATERIALIZED VIEW CONCURRENTLY "user_activity"',
    );
  });
});

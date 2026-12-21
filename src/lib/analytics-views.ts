import type { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';

export const ANALYTICS_VIEWS = [
  'creator_earnings',
  'payment_summary',
  'user_activity',
] as const;

export type AnalyticsViewName = (typeof ANALYTICS_VIEWS)[number];

export interface CreatorEarningsRow {
  creator_id: string;
  user_id: string;
  tip_count: number;
  confirmed_tip_count: number;
  total_earnings: number;
  avg_tip_amount: number;
  unique_supporters: number;
  payout_count: number;
  total_payouts: number;
  last_tip_at: Date | null;
  refreshed_at: Date;
}

export interface PaymentSummaryRow {
  period_day: Date;
  status: string;
  currency: string;
  payment_count: number;
  total_amount: number;
  avg_amount: number;
  min_amount: number;
  max_amount: number;
  refreshed_at: Date;
}

export interface UserActivityRow {
  user_id: string;
  tips_sent_count: number;
  total_tipped_amount: number;
  payments_count: number;
  total_paid_amount: number;
  active_sessions: number;
  last_activity_at: Date | null;
  refreshed_at: Date;
}

/**
 * Query pre-aggregated creator earnings from the `creator_earnings` materialized view.
 */
export async function getCreatorEarnings(
  prisma: PrismaClient,
  creatorId?: string,
): Promise<CreatorEarningsRow[]> {
  if (creatorId) {
    return prisma.$queryRaw<CreatorEarningsRow[]>`
      SELECT
        creator_id, user_id, tip_count, confirmed_tip_count,
        total_earnings, avg_tip_amount, unique_supporters,
        payout_count, total_payouts, last_tip_at, refreshed_at
      FROM "creator_earnings"
      WHERE creator_id = ${creatorId}
    `;
  }

  return prisma.$queryRaw<CreatorEarningsRow[]>`
    SELECT
      creator_id, user_id, tip_count, confirmed_tip_count,
      total_earnings, avg_tip_amount, unique_supporters,
      payout_count, total_payouts, last_tip_at, refreshed_at
    FROM "creator_earnings"
    ORDER BY total_earnings DESC
  `;
}

/**
 * Query pre-aggregated daily payment summaries from the `payment_summary` materialized view.
 */
export async function getPaymentSummary(
  prisma: PrismaClient,
  options: { days?: number; status?: string } = {},
): Promise<PaymentSummaryRow[]> {
  const days = options.days ?? 30;
  if (options.status) {
    return prisma.$queryRaw<PaymentSummaryRow[]>`
      SELECT
        period_day, status, currency, payment_count,
        total_amount, avg_amount, min_amount, max_amount, refreshed_at
      FROM "payment_summary"
      WHERE period_day >= CURRENT_DATE - (${days}::INTEGER)
        AND status = ${options.status}
      ORDER BY period_day DESC, currency ASC
    `;
  }

  return prisma.$queryRaw<PaymentSummaryRow[]>`
    SELECT
      period_day, status, currency, payment_count,
      total_amount, avg_amount, min_amount, max_amount, refreshed_at
    FROM "payment_summary"
    WHERE period_day >= CURRENT_DATE - (${days}::INTEGER)
    ORDER BY period_day DESC, status ASC, currency ASC
  `;
}

/**
 * Query pre-aggregated user activity metrics from the `user_activity` materialized view.
 */
export async function getUserActivity(
  prisma: PrismaClient,
  userId?: string,
): Promise<UserActivityRow[]> {
  if (userId) {
    return prisma.$queryRaw<UserActivityRow[]>`
      SELECT
        user_id, tips_sent_count, total_tipped_amount,
        payments_count, total_paid_amount, active_sessions,
        last_activity_at, refreshed_at
      FROM "user_activity"
      WHERE user_id = ${userId}
    `;
  }

  return prisma.$queryRaw<UserActivityRow[]>`
    SELECT
      user_id, tips_sent_count, total_tipped_amount,
      payments_count, total_paid_amount, active_sessions,
      last_activity_at, refreshed_at
    FROM "user_activity"
    ORDER BY last_activity_at DESC NULLS LAST
  `;
}

const REFRESH_STATEMENTS: Record<AnalyticsViewName, string> = {
  creator_earnings: 'REFRESH MATERIALIZED VIEW CONCURRENTLY "creator_earnings"',
  payment_summary: 'REFRESH MATERIALIZED VIEW CONCURRENTLY "payment_summary"',
  user_activity: 'REFRESH MATERIALIZED VIEW CONCURRENTLY "user_activity"',
};

/**
 * Refresh all analytics materialized views concurrently (non-blocking for readers).
 * Uses a static allow-list of SQL statements to avoid dynamic identifier interpolation.
 */
export async function refreshAnalyticsViews(
  prisma: PrismaClient,
  views: readonly AnalyticsViewName[] = ANALYTICS_VIEWS,
): Promise<{ refreshed: AnalyticsViewName[]; durationMs: number }> {
  const start = Date.now();
  const refreshed: AnalyticsViewName[] = [];

  for (const view of views) {
    const viewStart = Date.now();
    await prisma.$executeRawUnsafe(REFRESH_STATEMENTS[view]);
    refreshed.push(view);
    logger.info(`Refreshed materialized view "${view}" (${Date.now() - viewStart}ms)`);
  }

  return {
    refreshed,
    durationMs: Date.now() - start,
  };
}

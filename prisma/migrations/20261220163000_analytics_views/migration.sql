-- Issue #259: Materialized views for common analytics queries
-- Pre-aggregates derived metrics to avoid repeated multi-table joins on read paths.
-- Each view has a UNIQUE index so it can be refreshed with
-- `REFRESH MATERIALIZED VIEW CONCURRENTLY` without blocking readers.

-- 1. creator_earnings
-- Per-creator tip earnings, supporter counts, and payout totals.
-- Child tables are pre-aggregated in CTEs to prevent cartesian product inflation.
CREATE MATERIALIZED VIEW IF NOT EXISTS "creator_earnings" AS
WITH tip_agg AS (
  SELECT
    t."creatorId" AS creator_id,
    COUNT(*)::INTEGER AS tip_count,
    COUNT(*) FILTER (WHERE t."status" = 'confirmed')::INTEGER AS confirmed_tip_count,
    COALESCE(SUM(t."amount") FILTER (WHERE t."status" = 'confirmed'), 0)::DOUBLE PRECISION AS total_earnings,
    COALESCE(AVG(t."amount") FILTER (WHERE t."status" = 'confirmed'), 0)::DOUBLE PRECISION AS avg_tip_amount,
    COUNT(DISTINCT t."fromUserId") FILTER (WHERE t."status" = 'confirmed')::INTEGER AS unique_supporters,
    MAX(t."createdAt") AS last_tip_at
  FROM "Tip" t
  GROUP BY t."creatorId"
),
payout_agg AS (
  SELECT
    p."creatorId" AS creator_id,
    COUNT(*)::INTEGER AS payout_count,
    COALESCE(SUM(p."amount") FILTER (WHERE p."status" = 'completed'), 0)::DOUBLE PRECISION AS total_payouts
  FROM "Payout" p
  GROUP BY p."creatorId"
)
SELECT
  c."id" AS creator_id,
  c."userId" AS user_id,
  COALESCE(ta.tip_count, 0) AS tip_count,
  COALESCE(ta.confirmed_tip_count, 0) AS confirmed_tip_count,
  COALESCE(ta.total_earnings, 0) AS total_earnings,
  COALESCE(ta.avg_tip_amount, 0) AS avg_tip_amount,
  COALESCE(ta.unique_supporters, 0) AS unique_supporters,
  COALESCE(pa.payout_count, 0) AS payout_count,
  COALESCE(pa.total_payouts, 0) AS total_payouts,
  ta.last_tip_at,
  NOW() AS refreshed_at
FROM "Creator" c
LEFT JOIN tip_agg ta ON ta.creator_id = c."id"
LEFT JOIN payout_agg pa ON pa.creator_id = c."id";

CREATE UNIQUE INDEX IF NOT EXISTS "idx_creator_earnings_creator_id"
  ON "creator_earnings" (creator_id);

-- 2. payment_summary
-- Daily payment totals and distributions grouped by day, status, and currency.
CREATE MATERIALIZED VIEW IF NOT EXISTS "payment_summary" AS
SELECT
  date_trunc('day', p."createdAt")::DATE AS period_day,
  p."status"::TEXT AS status,
  p."currency" AS currency,
  COUNT(*)::INTEGER AS payment_count,
  COALESCE(SUM(p."amount"), 0)::DOUBLE PRECISION AS total_amount,
  COALESCE(AVG(p."amount"), 0)::DOUBLE PRECISION AS avg_amount,
  COALESCE(MIN(p."amount"), 0)::DOUBLE PRECISION AS min_amount,
  COALESCE(MAX(p."amount"), 0)::DOUBLE PRECISION AS max_amount,
  NOW() AS refreshed_at
FROM "Payment" p
GROUP BY date_trunc('day', p."createdAt")::DATE, p."status"::TEXT, p."currency";

CREATE UNIQUE INDEX IF NOT EXISTS "idx_payment_summary_day_status_currency"
  ON "payment_summary" (period_day, status, currency);

-- 3. user_activity
-- Per-user activity summary combining tips sent, payments made, and sessions.
-- Child tables are pre-aggregated in CTEs to prevent cartesian product inflation.
CREATE MATERIALIZED VIEW IF NOT EXISTS "user_activity" AS
WITH tip_agg AS (
  SELECT
    t."fromUserId" AS user_id,
    COUNT(*)::INTEGER AS tips_sent_count,
    COALESCE(SUM(t."amount") FILTER (WHERE t."status" = 'confirmed'), 0)::DOUBLE PRECISION AS total_tipped_amount,
    MAX(t."createdAt") AS last_tip_at
  FROM "Tip" t
  GROUP BY t."fromUserId"
),
payment_agg AS (
  SELECT
    p."userId" AS user_id,
    COUNT(*)::INTEGER AS payments_count,
    COALESCE(SUM(p."amount") FILTER (WHERE p."status" = 'succeeded'), 0)::DOUBLE PRECISION AS total_paid_amount,
    MAX(p."createdAt") AS last_payment_at
  FROM "Payment" p
  GROUP BY p."userId"
),
session_agg AS (
  SELECT
    s."userId" AS user_id,
    COUNT(*) FILTER (WHERE s."expiresAt" > NOW())::INTEGER AS active_sessions,
    MAX(s."createdAt") AS last_session_at
  FROM "Session" s
  GROUP BY s."userId"
)
SELECT
  u."id" AS user_id,
  COALESCE(ta.tips_sent_count, 0) AS tips_sent_count,
  COALESCE(ta.total_tipped_amount, 0) AS total_tipped_amount,
  COALESCE(pa.payments_count, 0) AS payments_count,
  COALESCE(pa.total_paid_amount, 0) AS total_paid_amount,
  COALESCE(sa.active_sessions, 0) AS active_sessions,
  GREATEST(ta.last_tip_at, pa.last_payment_at, sa.last_session_at) AS last_activity_at,
  NOW() AS refreshed_at
FROM "User" u
LEFT JOIN tip_agg ta ON ta.user_id = u."id"
LEFT JOIN payment_agg pa ON pa.user_id = u."id"
LEFT JOIN session_agg sa ON sa.user_id = u."id";

CREATE UNIQUE INDEX IF NOT EXISTS "idx_user_activity_user_id"
  ON "user_activity" (user_id);

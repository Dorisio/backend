# Analytics Materialized Views

Issue #259.

Pre-aggregated PostgreSQL materialized views for common analytics queries, replacing expensive multi-table joins on read paths.

## Views

Migration: `prisma/migrations/20261220163000_analytics_views/migration.sql`

### 1. `creator_earnings`
- **Source tables**: `"Creator"`, `"Tip"` (CTE), `"Payout"` (CTE)
- **Unique index**: `idx_creator_earnings_creator_id` on `(creator_id)`
- **Columns**: `creator_id`, `user_id`, `tip_count`, `confirmed_tip_count`, `total_earnings`, `avg_tip_amount`, `unique_supporters`, `payout_count`, `total_payouts`, `last_tip_at`, `refreshed_at`

### 2. `payment_summary`
- **Source table**: `"Payment"` grouped by `period_day`, `status`, `currency`
- **Unique index**: `idx_payment_summary_day_status_currency` on `(period_day, status, currency)`
- **Columns**: `period_day`, `status`, `currency`, `payment_count`, `total_amount`, `avg_amount`, `min_amount`, `max_amount`, `refreshed_at`

### 3. `user_activity`
- **Source tables**: `"User"`, `"Tip"` (CTE), `"Payment"` (CTE), `"Session"` (CTE)
- **Unique index**: `idx_user_activity_user_id` on `(user_id)`
- **Columns**: `user_id`, `tips_sent_count`, `total_tipped_amount`, `payments_count`, `total_paid_amount`, `active_sessions`, `last_activity_at`, `refreshed_at`

## Query Helpers & Refresh

Implemented in `src/lib/analytics-views.ts`:
- `getCreatorEarnings(prisma, creatorId?)`
- `getPaymentSummary(prisma, { days?, status? })`
- `getUserActivity(prisma, userId?)`
- `refreshAnalyticsViews(prisma, views?)` — executes `REFRESH MATERIALIZED VIEW CONCURRENTLY` using a static allow-list of view names (no read locks, no dynamic SQL interpolation).

## Refresh Schedule

Registered in `src/lib/cron-jobs.ts` as `analytics-views-refresh` on cron schedule `*/15 * * * *` (every 15 minutes).

# Runbook: database slow or saturated

## Symptoms

- `DorisioHighRequestLatency` — p99 request latency above two seconds
- `DorisioDatabasePoolWaiting` — clients waiting on the pool
- Diagnostics report: pool-waiting sample above zero, cache hit ratio below
  50%, or `DATABASE_*` error codes dominating recent logs

## Automated first pass

Run `pnpm diagnostics`. The report includes the current pool-waiting gauge,
cache hit/miss ratio (a collapsed cache pushes load straight onto Postgres),
5xx count, and the top database error codes from recent logs.

## Immediate actions

1. Check for long-running queries and lock waits from a monitoring SQL client:
   `pg_stat_activity` (`state='active'`, `wait_event_type`), ordered by
   `now() - query_start`. Kill only queries you can identify and that are
   blocking payments.
2. Correlate with recent migrations and index changes
   (`pnpm db:migrate:dry-run` output, `prisma/migrations` history). A missing
   index after a release is the most common cause — roll back the release if
   the regression tracks it.
3. Inspect the slow-query log and Prisma query metrics
   (`docs/QUERY_PERFORMANCE.md`, `docs/INDEXING.md`) for the top offenders;
   verify the relevant indexes exist via the diagnostics in those docs.
4. Scale Postgres resources/read replicas before considering pool-size
   increases; raising pool maxima under saturation worsens queueing.

## Escalation

Sustained saturation is SEV-2; add the database/operations owner immediately
(ladder step 3 in [./index.md](./index.md)). Escalate to SEV-1 when payment
submissions start failing as a downstream effect — then also follow
[./payment-processing.md](./payment-processing.md).

## Verification and recovery

- p99 latency alert clears and pool-waiting returns to zero.
- Cache hit ratio recovers above its baseline; `pnpm diagnostics` reports no
  database findings.
- Re-check queue depths and confirm no statement timeouts remain in logs.

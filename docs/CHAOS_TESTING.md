# Chaos and failure-mode testing

The backend uses circuit breakers for database queries, Redis-backed submission
queueing, and Stellar Horizon calls. The chaos suite in
`src/lib/chaos-resilience.test.ts` and
`src/lib/stellar/submit-transaction.test.ts` injects failures and verifies
that the breaker opens, rejects additional work immediately, and recovers
after the configured reset interval.

Run the suite with:

```bash
pnpm test:run
```

## Failure modes

### Database unavailable

**Failure:** PostgreSQL cannot accept connections or the pool times out.

**Degradation:** The database breaker records the configured Prisma
unavailability codes (`P1001`, `P1002`, `P1008`, `P1017`, and `P2024`). Once
the failure threshold is reached, later queries fail fast with HTTP 503
(`DATABASE_UNAVAILABLE`) instead of waiting for a new database connection.

**Recovery:** After `DB_CIRCUIT_BREAKER_RESET_MS`, the breaker permits one
half-open trial. A configured number of consecutive successes closes it.

**Operator procedure:** Check PostgreSQL reachability, credentials, TLS, and
pool saturation. Restore database connectivity, then verify `/health` and
query a known read endpoint. Do not restart every API instance unless the
breaker is stuck; the reset is automatic.

### Redis unavailable

**Failure:** Redis is unavailable while a tip submission job is queued.

**Degradation:** The submission queue breaker opens after repeated queue
errors. The tip route returns 503 and marks the saved tip `failed`, preventing
an untracked payment from remaining in `pending`. Subsequent requests are
rejected immediately by the open breaker instead of creating a Redis
thundering herd.

**Recovery:** After `CIRCUIT_BREAKER_RESET_TIMEOUT_MS`, the breaker permits
one queue write. A successful write closes it. Existing BullMQ retries remain
available for jobs that were already queued.

**Operator procedure:** Check Redis health and `REDIS_URL`, then restore
Redis. Verify that a new tip can be queued and inspect the failed-tip records
for manual reconciliation. Do not replay a tip without checking whether the
Stellar transaction was already submitted.

### Stellar Horizon unavailable

**Failure:** Horizon rejects requests, times out, or cannot be reached.

**Degradation:** Horizon calls are routed through the Stellar circuit breaker.
After repeated failures, later worker calls fail fast. The submission worker
keeps its normal retry/backoff behavior; transient failures are not treated
as permanent transaction failures.

**Recovery:** After `CIRCUIT_BREAKER_RESET_TIMEOUT_MS`, the breaker permits
one Horizon trial. Consecutive successes close it and normal submissions
resume. The worker's existing transaction-hash recovery avoids duplicate
payment if a prior submission reached the ledger.

**Operator procedure:** Check `STELLAR_HORIZON_URL`, network egress, Horizon
status, and the worker logs. Restore Horizon, then verify a test submission
or a queued job. Reconcile any tip whose transaction hash exists on the
ledger before manually retrying.

## Recovery invariants

- Open breakers reject immediately; they do not call the failed dependency.
- Only one half-open trial is allowed at a time.
- A successful half-open trial advances the breaker; the configured number
  of consecutive successes closes it.
- A failure during a half-open trial reopens the breaker.
- Production breaker settings come from the central configuration schema.
- Chaos tests use a manual clock so reset behavior is deterministic.

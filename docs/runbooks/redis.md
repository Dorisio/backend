# Runbook: Redis cache/queue degradation

## Symptoms

- Cache hit ratio collapse or elevated database load in the diagnostics report
- Read-query latency climbing together with `dorisio_cache_misses_total`
- Queue depth growth or stalled workers

## Automated first pass

Run `pnpm diagnostics`. A collapsed cache hit ratio alongside healthy
database probes is the signature of Redis degradation pushing reads onto
Postgres; the report links this runbook and
[./database-slow.md](./database-slow.md) accordingly.

## Immediate actions

1. Check Redis availability (`redis-cli ping`) and latency, then connection
   counts and eviction/pressure metrics on the instance.
2. If Redis is unavailable, keep the backend up — it is designed to fall
   through to the database — and watch pool-waiting/latency findings closely;
   scale Postgres headroom temporarily if needed.
3. Inspect queue depth and worker liveness; drain or pause queues per the
   dependency's documented recovery path rather than dropping jobs.
4. Restart Redis only after capturing slowlog/eviction output; prefer
   failover to a replica when available.

## Escalation

SEV-2 when payments queue behind workers; otherwise SEV-3. Add the service
owner (ladder step 2 in [./index.md](./index.md)) and keep
[./payment-processing.md](./payment-processing.md) open when tips are affected.

## Verification and recovery

- Cache hit ratio returns toward its baseline in the next diagnostics report.
- Queues drain to baseline and no worker errors remain in recent logs.
- Confirm one safe end-to-end request path through the cache before closing.

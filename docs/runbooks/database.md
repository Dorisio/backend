# Runbook: database outage and migration failures

## Symptoms

- `DorisioPostgresExporterMissing` — critical; database metrics scraping down
- Complete query failures, `DATABASE_UNAVAILABLE` errors in logs
- A migration run aborted (safety gate, failed dump, or transaction rollback
  from `docs/MIGRATIONS.md`)

## Automated first pass

Run `pnpm diagnostics`. Pool-waiting samples above zero with healthy probes
point at saturation (see [./database-slow.md](./database-slow.md)); total
unreachability points at the instance or network.

## Immediate actions

1. Verify PostgreSQL is up and reachable from the backend network
   (`pg_isready`, compose/service status), then check exporter health when
   only monitoring is degraded.
2. For a failed migration: read the runner output — gates block applies
   without a fresh backup or approval by design. Re-run
   `pnpm db:migrate:dry-run`, take/verify the backup (`pnpm verify-backup`),
   then apply or roll back per `docs/MIGRATIONS.md`. Never edit
   `schema_migrations`/`_prisma_migrations` by hand.
3. For data-integrity symptoms, stop writes before investigation and use the
   restore procedures in `docs/DISASTER_RECOVERY.md`; restores into
   production require explicit operator approval.
4. Capture `pg_stat_activity` and error logs before any restart destroys the
   evidence.

## Escalation

Page the database/operations owner immediately (ladder step 3 in
[./index.md](./index.md)). Payment-impacting outages are SEV-1; add the
security contact whenever integrity or credentials are in question.

## Verification and recovery

- Exporter `up{job="postgres"}` returns to 1 and diagnostics reports no
  database findings.
- After a migration fix, confirm schema state with `pnpm db:migrate:dry-run`
  showing the expected pending set (or none) and run one safe transaction.

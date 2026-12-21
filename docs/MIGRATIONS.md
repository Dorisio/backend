# Database migrations

Migrations live in `prisma/migrations/<timestamp>_<name>/migration.sql` and are
applied by the safety-gated runner in `src/db/run-migrations.ts` (never by
running raw SQL by hand). Applied migrations are recorded in the dedicated
`schema_migrations` table so Prisma's own bookkeeping stays untouched.

## Commands

| Command | Purpose |
| --- | --- |
| `pnpm db:migrate:dry-run` | Preview pending migrations, the statements they would run, and all safety findings. Never touches the database. |
| `pnpm db:migrate` | Apply pending migrations behind the safety gates. |
| `pnpm db:migrate:approve` | Same as `db:migrate` plus explicit approval for dangerous statements. |
| `pnpm db:rollback` | Roll back the most recent applied migration (`--steps=N` for more, exposed as `tsx src/db/run-migrations.ts --down --steps=N`). |
| `pnpm db:status` | List applied and pending migrations without modifying the database. |
| `pnpm db:reset` | Drop the local database, re-apply every migration from `prisma/migrations/`, and re-run the seed. Development only — never run against production. |
| `pnpm verify-backup` | Deep-verify backup artifacts and append to the verification history. |

The same operations exist as Make targets: `make migrate-dry-run`, `make
migrate`, `make migrate-rollback`, and `make verify-backup`.

## Dry-run mode

`pnpm db:migrate:dry-run` lists every pending migration with its statement
count, checksum prefix, dangerous/review finding counts, and whether a
`down.sql` rollback script exists, then prints each statement that would be
executed. It also reports whether the backup gate currently passes and why.
`--json` emits the same report machine-readably for CI pipelines. Dry-run does
not require `DATABASE_URL`; without it, every local migration is reported as
pending.

## Safety gates

An apply is blocked unless all of the following hold:

1. **Backup exists.** A backup artifact with a manifest no older than
   `MIGRATION_BACKUP_MAX_AGE_MS` (default 24h) must exist in
   `BACKUP_DIRECTORY` or `BACKUP_SECONDARY_DIRECTORY`. If none does, the runner
   first creates a `pg_dump` backup (executable overridable via
   `MIGRATION_BACKUP_COMMAND`) and writes its manifest; a failed dump aborts
   the run. Set `MIGRATION_REQUIRE_BACKUP=false` only in throwaway development
   databases, and `--force` never in production.
2. **Dangerous operations are approved.** Statements that drop tables/schemas/
   databases, drop columns, truncate, change column types, or run DELETE/UPDATE
   without a WHERE clause are classified *dangerous*. Applying them requires
   `--approve-dangerous` (or `MIGRATION_APPROVE_DANGEROUS=true`), which
   `pnpm db:migrate:approve` passes. Operations that drop indexes,
   constraints, triggers, or functions, replace trigger functions, or run any
   other `ALTER TABLE` are classified *review* and only produce warnings.
3. **Dangerous migrations are reversible.** A migration containing dangerous
   statements must ship a sibling `down.sql`; the runner blocks even approved
   applies otherwise, because there would be no automated rollback.

Every migration is applied inside a transaction. PostgreSQL DDL is
transactional, so a failed migration leaves the schema untouched and is logged
with a `migration_dangerous_operation`/error entry before the process exits
non-zero.

## Alerting

Whenever a dangerous statement is detected — whether the run is blocked,
approved, applied, or rolled back — the runner emits a structured
`migration_dangerous_operation` error log and, when
`ALERTMANAGER_SLACK_WEBHOOK_URL` is set, posts a Slack summary to the shared
warning channel (see [MONITORING.md](./MONITORING.md)). Wire that log event into
your log alerting so approvals are auditable.

## Rollback procedure

1. Prefer the automated path: `pnpm db:rollback`. It executes the migration's
   `down.sql` inside a transaction and removes its `schema_migrations` row.
   Dangerous statements inside `down.sql` also require `--approve-dangerous`.
2. If the migration has no `down.sql` (possible for historical migrations),
   write one first, review it in `pnpm db:migrate:dry-run` output, then run the
   rollback. Do not hand-edit `schema_migrations`.
3. For data loss or a corrupted schema, stop writes, then restore from the most
   recent verified backup artifact (see
   [DISASTER_RECOVERY.md](./DISASTER_RECOVERY.md)); restores into production
   require explicit operator approval, as documented there.
4. After any rollback or restore, re-run `pnpm db:migrate:dry-run` and
   `pnpm verify-backup`, and record the incident per
   [INCIDENT_RESPONSE.md](./INCIDENT_RESPONSE.md).

## Authoring checklist

- Name directories `<timestamp>_<snake_case_name>`; the timestamp ordering is
  the apply order.
- Add `down.sql` next to `migration.sql`; it is mandatory when the migration
  contains any dangerous statement.
- Prefer additive changes (`ADD COLUMN` with defaults, `CREATE INDEX
  CONCURRENTLY` outside transactions where needed) over drops and type
  rewrites.
- Run `pnpm db:migrate:dry-run` locally before opening the PR so reviewers see
  the finding counts.

# Backup and disaster recovery

`BackupService` creates an encrypted AES-256-GCM snapshot, records a SHA-256
digest, and writes the same immutable backup record to at least two independent
`BackupTarget`s. `FileBackupTarget` uses restrictive permissions and atomic
rename; production deployments should provide primary and secondary-region
object-storage targets with server-side retention and key rotation.

Schedule a daily full snapshot and hourly incremental snapshot source. Retain
daily backups for 30 days and monthly backups for 12 months. Run `restore()` in
a staging environment monthly, verify the digest, and alert on any failed
target write. A restore must never overwrite production without an explicit
operator approval.

Target objectives are RPO ≤ 1 hour and RTO ≤ 4 hours. Keep the encryption key
in a KMS/secret manager, rotate it by version, and retain old key versions for
the lifetime of backups that still need to be restored. The service falls back
to the next target if the primary is unavailable and `prune()` removes records
outside the configured retention window.

## Pre-migration backups

Database migrations refuse to run without a fresh backup artifact: a dump file
plus a sibling `<file>.manifest.json` (`id`, `file`, `createdAt`, `sha256`,
`bytes`) under `BACKUP_DIRECTORY` or `BACKUP_SECONDARY_DIRECTORY`, created no
longer than `MIGRATION_BACKUP_MAX_AGE_MS` ago. The migration runner creates a
`pg_dump` artifact itself when none is fresh and aborts if that dump fails.
`pnpm verify-backup` deep-checks every artifact (existence, freshness window,
SHA-256 digest) and appends a record to `BACKUP_VERIFICATION_HISTORY_PATH`; a
failing verification also blocks the next migration. Full safety-gate and
rollback details live in [MIGRATIONS.md](./MIGRATIONS.md).

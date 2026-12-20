import { verifyBackupArtifacts, appendVerificationHistory } from './backup';
import { logger } from '../utils/logger';

/**
 * Backup verification CLI (`pnpm verify-backup`). Deep-checks every backup
 * artifact in the primary and secondary directories (existence, freshness
 * window, SHA-256 digest) and appends a JSONL record to
 * BACKUP_VERIFICATION_HISTORY_PATH. Exits non-zero when no verified, fresh
 * artifact remains — which also blocks the next migration run.
 */

async function main(): Promise<number> {
  const directories = [
    process.env.BACKUP_DIRECTORY ?? './private/backups',
    process.env.BACKUP_SECONDARY_DIRECTORY ?? './private/backups-secondary',
  ];
  const maxAgeMs = Number(process.env.MIGRATION_BACKUP_MAX_AGE_MS ?? 86_400_000);
  const historyPath = process.env.BACKUP_VERIFICATION_HISTORY_PATH ?? './private/backup-verification.jsonl';

  const verification = await verifyBackupArtifacts(directories, { maxAgeMs });
  const record = {
    at: new Date().toISOString(),
    ok: verification.ok,
    checked: verification.results.length,
    failures: verification.results.filter((result) => !(result.exists && result.fresh && result.digestMatches === true)),
  };
  appendVerificationHistory(historyPath, record);

  for (const result of verification.results) {
    logger.info(
      { directory: result.directory, file: result.file, exists: result.exists, fresh: result.fresh, digestMatches: result.digestMatches },
      'Backup artifact verified'
    );
  }
  if (!verification.ok) {
    logger.error({ directories }, 'No fresh backup artifact passed verification; migrations are blocked until a new backup exists');
    return 1;
  }
  logger.info({ directories }, 'Backup verification passed');
  return 0;
}

const invokedDirectly = process.argv[1] && process.argv[1].includes('verify-backup');
if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      logger.error({ error: String(error) }, 'Backup verification crashed');
      process.exit(1);
    });
}

export { main as verifyBackups };

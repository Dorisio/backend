import { resolve } from 'node:path';
import { logger } from '../utils/logger';
import {
  analyzeMigration,
  evaluateGates,
  loadMigrations,
  parseSqlStatements,
  planPending,
  type MigrationAnalysis,
  type MigrationFile,
} from './migration-safety';
import { backupIsFresh, createDatabaseBackup, latestBackup } from './backup';
import { createMigrationStore, type MigrationStore } from './migration-store';
import { alertDangerousOperations } from './migration-alerts';

/**
 * Safe migration runner (docs/MIGRATIONS.md).
 *
 *   tsx src/db/run-migrations.ts --dry-run   Preview pending SQL + safety gates
 *   tsx src/db/run-migrations.ts --status    List applied and pending migrations
 *   tsx src/db/run-migrations.ts --up        Apply pending migrations (gated)
 *   tsx src/db/run-migrations.ts --down      Roll back the last applied migration
 *
 * Gates before any apply:
 *   1. A fresh backup artifact must exist; otherwise one is created via
 *      pg_dump (MIGRATION_BACKUP_COMMAND overrides the executable). A failed
 *      backup aborts the run unless --force is passed (never in production).
 *   2. Dangerous statements (DROP TABLE/COLUMN, TRUNCATE, unbounded
 *      DELETE/UPDATE, lossy type changes) require explicit approval via
 *      --approve-dangerous or MIGRATION_APPROVE_DANGEROUS=true, and ship a
 *      down.sql rollback script. Every dangerous detection alerts via the
 *      structured error log and the Slack webhook when configured.
 *   3. Every migration is applied inside a transaction; Postgres DDL rolls
 *      back cleanly on failure.
 */

interface CliOptions {
  mode: 'up' | 'down' | 'dry-run' | 'status';
  steps: number;
  approveDangerous: boolean;
  force: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): CliOptions | null {
  const options: CliOptions = { mode: 'dry-run', steps: 1, approveDangerous: false, force: false, json: false };
  let sawMode = false;
  for (const arg of argv.slice(2)) {
    if (arg === '--up') {
      options.mode = 'up';
      sawMode = true;
    } else if (arg === '--down') {
      options.mode = 'down';
      sawMode = true;
    } else if (arg === '--dry-run') {
      options.mode = 'dry-run';
      sawMode = true;
    } else if (arg === '--status') {
      options.mode = 'status';
      sawMode = true;
    } else if (arg === '--approve-dangerous') {
      options.approveDangerous = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg.startsWith('--steps=')) {
      const steps = Number(arg.split('=')[1]);
      if (!Number.isInteger(steps) || steps < 1) return null;
      options.steps = steps;
    } else {
      return null;
    }
  }
  return sawMode ? options : null;
}

function envFlag(name: string): boolean {
  const value = process.env[name];
  return value === '1' || value === 'true';
}

function maxBackupAgeMs(): number {
  const parsed = Number(process.env.MIGRATION_BACKUP_MAX_AGE_MS ?? 86_400_000);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 86_400_000;
}

export interface DryRunReport {
  pending: Array<Pick<MigrationAnalysis, 'name' | 'checksum' | 'statementCount' | 'dangerousCount' | 'reviewCount' | 'hasRollback'>>;
  sql: Array<{ name: string; statements: string[] }>;
  gates: ReturnType<typeof evaluateGates>;
  backup: { ok: boolean; reason: string };
}

async function ensureBackup(connectionString: string | undefined, backupDirs: string[], force: boolean): Promise<{ ok: boolean; reason: string }> {
  const maxAgeMs = maxBackupAgeMs();
  const latest = latestBackup(backupDirs);
  if (latest && backupIsFresh(latest.manifest, maxAgeMs)) {
    return { ok: true, reason: `fresh backup ${latest.manifest.file} in ${latest.directory}` };
  }
  if (!connectionString) {
    const reason = latest
      ? `latest backup ${latest.manifest.file} is older than ${Math.round(maxAgeMs / 3_600_000)}h`
      : 'no backup artifact found in BACKUP_DIRECTORY or BACKUP_SECONDARY_DIRECTORY';
    return force ? { ok: true, reason: `${reason}; forced without backup` } : { ok: false, reason };
  }
  logger.info({ directory: backupDirs[0] }, 'No fresh backup found; creating pg_dump backup before migrating');
  try {
    const manifest = await createDatabaseBackup({
      directory: backupDirs[0],
      connectionString,
      command: process.env.MIGRATION_BACKUP_COMMAND,
    });
    return { ok: true, reason: `created backup ${manifest.file}` };
  } catch (error) {
    const reason = `pre-migration backup failed: ${String(error)}`;
    if (force) {
      logger.error({ error: String(error) }, 'Backup failed; continuing because --force was given');
      return { ok: true, reason: `${reason}; forced` };
    }
    return { ok: false, reason };
  }
}

function printReport(report: DryRunReport, asJson: boolean): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Pending migrations: ${report.pending.length}\n`);
  for (const analysis of report.pending) {
    process.stdout.write(
      `\n- ${analysis.name} (${analysis.statementCount} statements, checksum ${analysis.checksum.slice(0, 12)})\n` +
        `  dangerous=${analysis.dangerousCount} review=${analysis.reviewCount} rollback=${analysis.hasRollback ? 'down.sql' : 'none'}\n`
    );
  }
  for (const migration of report.sql) {
    process.stdout.write(`\n--- ${migration.name} would execute ---\n`);
    for (const statement of migration.statements) {
      process.stdout.write(`${statement.replace(/\s+/g, ' ').slice(0, 160)};\n`);
    }
  }
  for (const warning of report.gates.warnings) process.stdout.write(`warning: ${warning}\n`);
  for (const blocker of report.gates.blockers) process.stdout.write(`blocked: ${blocker}\n`);
  process.stdout.write(`backup: ${report.backup.ok ? 'ok' : 'missing'} (${report.backup.reason})\n`);
}

async function appliedNames(store: MigrationStore | null): Promise<Set<string>> {
  if (!store) return new Set();
  const applied = await store.listApplied();
  return new Set(applied.map((record) => record.name));
}

async function run(options: CliOptions): Promise<number> {
  const migrationsDir = resolve(process.cwd(), 'prisma', 'migrations');
  const migrations = loadMigrations(migrationsDir);
  const connectionString = process.env.DATABASE_URL;
  const backupDirs = [process.env.BACKUP_DIRECTORY ?? './private/backups', process.env.BACKUP_SECONDARY_DIRECTORY ?? './private/backups-secondary'];
  const approveDangerous = options.approveDangerous || envFlag('MIGRATION_APPROVE_DANGEROUS');
  const store =
    options.mode === 'dry-run' && !connectionString ? null : connectionString ? createMigrationStore(connectionString) : null;

  if ((options.mode === 'up' || options.mode === 'down') && !connectionString) {
    logger.error('DATABASE_URL is required to apply or roll back migrations');
    return 1;
  }

  const applied = await appliedNames(store);

  if (options.mode === 'down') {
    const appliedList = migrations.filter((migration) => applied.has(migration.name));
    const targets = appliedList.slice(-Math.min(options.steps, appliedList.length)).reverse();
    if (targets.length === 0) {
      process.stdout.write('No applied migrations to roll back.\n');
      await store?.close();
      return 0;
    }
    for (const migration of targets) {
      if (!migration.downSql) {
        logger.error(
          { migration: migration.name },
          'Rollback aborted: migration has no down.sql. See docs/MIGRATIONS.md for the manual rollback procedure'
        );
        await store?.close();
        return 1;
      }
      const analysis = analyzeMigration({ ...migration, sql: migration.downSql });
      if (analysis.dangerousCount > 0) {
        await alertDangerousOperations({
          migration: migration.name,
          findings: analysis.findings,
          action: approveDangerous ? 'approved' : 'blocked',
        });
        if (!approveDangerous) {
          logger.error({ migration: migration.name }, 'Rollback aborted: dangerous statements require --approve-dangerous');
          await store?.close();
          return 1;
        }
      }
      const statements = parseSqlStatements(migration.downSql);
      await store!.rollbackInTransaction(migration, statements);
      await alertDangerousOperations({ migration: migration.name, findings: analysis.findings, action: 'rolled-back' });
    }
    await store?.close();
    return 0;
  }

  if (options.mode === 'status') {
    const appliedList = migrations.filter((migration) => applied.has(migration.name));
    const pendingList = migrations.filter((migration) => !applied.has(migration.name));
    process.stdout.write(`Applied: ${appliedList.length}\nPending: ${pendingList.length}\n`);
    for (const migration of appliedList) process.stdout.write(`  [applied] ${migration.name}\n`);
    for (const migration of pendingList) process.stdout.write(`  [pending] ${migration.name}\n`);
    await store?.close();
    return 0;
  }

  const pending = planPending(migrations, applied);
  const analyses = pending.map((migration) => analyzeMigration(migration));
  const backup = await ensureBackup(connectionString, backupDirs, options.force);
  const requireBackup = process.env.MIGRATION_REQUIRE_BACKUP !== 'false' && process.env.MIGRATION_REQUIRE_BACKUP !== '0';
  const gates = evaluateGates(analyses, {
    backupOk: options.force || !requireBackup ? true : backup.ok,
    backupReason: backup.reason,
    approveDangerous,
  });

  for (const analysis of analyses.filter((entry) => entry.dangerousCount > 0)) {
    await alertDangerousOperations({
      migration: analysis.name,
      findings: analysis.findings,
      action: gates.ok ? 'approved' : 'blocked',
    });
  }

  const report: DryRunReport = {
    pending: analyses.map(({ name, checksum, statementCount, dangerousCount, reviewCount, hasRollback }) => ({
      name,
      checksum,
      statementCount,
      dangerousCount,
      reviewCount,
      hasRollback,
    })),
    sql: pending.map((migration: MigrationFile) => ({ name: migration.name, statements: parseSqlStatements(migration.sql) })),
    gates,
    backup,
  };

  if (options.mode === 'dry-run') {
    printReport(report, options.json);
    await store?.close();
    return 0;
  }

  if (!gates.ok) {
    for (const blocker of gates.blockers) logger.error({ blocker }, 'Migration blocked by safety gate');
    printReport(report, options.json);
    await store?.close();
    return 1;
  }

  for (let index = 0; index < pending.length; index += 1) {
    const migration = pending[index];
    const analysis = analyses[index];
    const statements = parseSqlStatements(migration.sql);
    await store!.applyInTransaction(migration, statements);
    if (analysis.dangerousCount > 0) {
      await alertDangerousOperations({ migration: migration.name, findings: analysis.findings, action: 'applied' });
    }
  }
  process.stdout.write(`Applied ${pending.length} migration(s).\n`);
  await store?.close();
  return 0;
}

const invokedDirectly = process.argv[1] && process.argv[1].includes('run-migrations');
if (invokedDirectly) {
  const options = parseArgs(process.argv);
  if (!options) {
    process.stderr.write('Usage: run-migrations.ts (--up | --down | --dry-run | --status) [--steps=N] [--approve-dangerous] [--force] [--json]\n');
    process.exit(2);
  }
  run(options)
    .then((code) => process.exit(code))
    .catch((error) => {
      logger.error({ error: String(error) }, 'Migration runner crashed');
      process.exit(1);
    });
}

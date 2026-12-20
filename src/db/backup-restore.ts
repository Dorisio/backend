import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { latestBackup, sha256File } from './backup';

/**
 * Restore drill for backup artifacts (docs/DISASTER_RECOVERY.md).
 *
 * Restores the newest artifact into a throw-away database created on the
 * BACKUP_VERIFICATION_DATABASE_URL server, checks that the schema and data
 * came back, then drops the scratch database. Production is never written to:
 * the scratch database has a unique name and is the only one touched.
 */

const execFileAsync = promisify(execFile);

export interface SqlClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
}

export interface RestoreCheckResult {
  ok: boolean;
  file?: string;
  database?: string;
  restoreMs?: number;
  tables?: number;
  migrations?: number | null;
  error?: string;
}

export interface RestoreCheckOptions {
  directories: string[];
  /** Admin connection to the server that hosts the scratch database. */
  adminUrl: string;
  maxRestoreMs: number;
  timeoutMs: number;
  psqlCommand?: string;
  now?: () => Date;
  execImpl?: (command: string, args: string[], options: { timeout: number }) => Promise<unknown>;
  createClient?: (connectionString: string) => SqlClient;
}

export function scratchDatabaseUrl(adminUrl: string, database: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

async function withClient<T>(
  createClient: (connectionString: string) => SqlClient,
  connectionString: string,
  fn: (client: SqlClient) => Promise<T>,
): Promise<T> {
  const client = createClient(connectionString);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export async function verifyBackupRestore(options: RestoreCheckOptions): Promise<RestoreCheckResult> {
  const now = options.now ?? (() => new Date());
  const exec = options.execImpl ?? execFileAsync;
  const createClient = options.createClient ?? ((connectionString) => new Client({ connectionString }));

  const latest = latestBackup(options.directories);
  if (!latest) return { ok: false, error: 'No backup artifact found to restore' };

  const { manifest, directory } = latest;
  const filePath = join(directory, manifest.file);
  const result: RestoreCheckResult = { ok: false, file: manifest.file };

  if ((await sha256File(filePath)) !== manifest.sha256) {
    return { ...result, error: 'Backup digest does not match its manifest' };
  }

  const database = `dorisio_restore_check_${now().getTime()}`;
  result.database = database;
  const scratchUrl = scratchDatabaseUrl(options.adminUrl, database);

  await withClient(createClient, options.adminUrl, (client) => client.query(`CREATE DATABASE "${database}"`));
  try {
    const started = Date.now();
    await exec(
      options.psqlCommand ?? 'psql',
      ['--no-psqlrc', '--quiet', '--set=ON_ERROR_STOP=1', `--file=${filePath}`, `--dbname=${scratchUrl}`],
      { timeout: options.timeoutMs },
    );
    result.restoreMs = Date.now() - started;

    await withClient(createClient, scratchUrl, async (client) => {
      const tables = await client.query(
        "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'",
      );
      result.tables = Number(tables.rows[0]?.n ?? 0);
      const hasMigrations = await client.query("SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present");
      result.migrations = hasMigrations.rows[0]?.present
        ? Number((await client.query('SELECT count(*)::int AS n FROM "_prisma_migrations"')).rows[0]?.n ?? 0)
        : null;
    });

    if (!result.tables) {
      result.error = 'Restored database has no tables';
    } else if (result.migrations === 0) {
      result.error = 'Restored database has an empty migration history';
    } else if (result.restoreMs > options.maxRestoreMs) {
      result.error = `Restore took ${result.restoreMs}ms, over the ${options.maxRestoreMs}ms objective`;
    } else {
      result.ok = true;
    }
  } catch (error) {
    result.error = `Restore failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    await withClient(createClient, options.adminUrl, (client) =>
      client.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`),
    ).catch((error: unknown) => {
      result.ok = false;
      result.error = [result.error, `Could not drop scratch database: ${String(error)}`].filter(Boolean).join('; ');
    });
  }
  return result;
}

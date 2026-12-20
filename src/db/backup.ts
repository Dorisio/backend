import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, appendFileSync, writeFileSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import { logger } from '../utils/logger';

/**
 * Backup artifacts consumed by the migration gates and by
 * `pnpm verify-backup` (docs/DISASTER_RECOVERY.md).
 *
 * An artifact is a dump file plus a sibling `<file>.manifest.json`:
 *
 *   { "id": "...", "file": "backup-2026-12-19T09-00-00.sql",
 *     "createdAt": "2026-12-19T09:00:00.000Z", "sha256": "...", "bytes": 123 }
 *
 * The migration runner refuses to apply migrations unless a fresh, existing
 * backup artifact is present (or one can be created right away).
 */

const execFileAsync = promisify(execFile);

export interface BackupManifest {
  id: string;
  file: string;
  createdAt: string;
  sha256: string;
  bytes: number;
}

export interface BackupVerificationResult {
  directory: string;
  file: string;
  exists: boolean;
  fresh: boolean;
  digestMatches: boolean | null;
  error?: string;
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function manifestPathFor(directory: string, fileName: string): string {
  return join(directory, `${fileName}.manifest.json`);
}

/** Reads every valid manifest sidecar in a backup directory. */export function listBackupManifests(directory: string): BackupManifest[] {
  if (!existsSync(directory)) return [];
  const manifests: BackupManifest[] = [];
  for (const entry of readdirSync(directory)) {
    if (!entry.endsWith('.manifest.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(directory, entry), 'utf8'));
      if (
        typeof parsed?.id === 'string' &&
        typeof parsed?.file === 'string' &&
        typeof parsed?.createdAt === 'string' &&
        typeof parsed?.sha256 === 'string'
      ) {
        manifests.push(parsed as BackupManifest);
      } else {
        logger.warn({ manifest: entry }, 'Backup manifest is missing required fields');
      }
    } catch (error) {
      logger.warn({ manifest: entry, error: String(error) }, 'Backup manifest is not valid JSON');
    }
  }
  return manifests;
}

/** Newest manifest whose dump file still exists, across primary and secondary directories. */
export function latestBackup(directories: string[]): { manifest: BackupManifest; directory: string } | null {
  let best: { manifest: BackupManifest; directory: string } | null = null;
  for (const directory of directories) {
    for (const manifest of listBackupManifests(directory)) {
      if (!existsSync(join(directory, manifest.file))) continue;
      const createdAt = Date.parse(manifest.createdAt);
      if (!Number.isFinite(createdAt)) continue;
      if (!best || createdAt > Date.parse(best.manifest.createdAt)) {
        best = { manifest, directory };
      }
    }
  }
  return best;
}

export function backupIsFresh(manifest: BackupManifest, maxAgeMs: number, now = Date.now()): boolean {
  const createdAt = Date.parse(manifest.createdAt);
  return Number.isFinite(createdAt) && now - createdAt <= maxAgeMs;
}

/** Deep verification: existence, freshness window, and SHA-256 digest per artifact. */
export async function verifyBackupArtifacts(
  directories: string[],
  options: { maxAgeMs: number; now?: number }
): Promise<{ ok: boolean; results: BackupVerificationResult[] }> {
  const now = options.now ?? Date.now();
  const results: BackupVerificationResult[] = [];
  for (const directory of directories) {
    for (const manifest of listBackupManifests(directory)) {
      const filePath = join(directory, manifest.file);
      const result: BackupVerificationResult = {
        directory,
        file: manifest.file,
        exists: existsSync(filePath),
        fresh: backupIsFresh(manifest, options.maxAgeMs, now),
        digestMatches: null,
      };
      if (result.exists) {
        try {
          const digest = await sha256File(filePath);
          result.digestMatches = digest === manifest.sha256;
        } catch (error) {
          result.error = String(error);
        }
      }
      results.push(result);
    }
  }
  const ok = results.some((result) => result.exists && result.fresh && result.digestMatches === true);
  return { ok, results };
}

/** Appends one JSONL record to the verification history (docs/CONFIGURATION.md). */
export function appendVerificationHistory(historyPath: string, record: Record<string, unknown>): void {
  mkdirSync(dirname(historyPath), { recursive: true });
  appendFileSync(historyPath, `${JSON.stringify(record)}\n`, 'utf8');
}

export interface PgDumpOptions {
  directory: string;
  connectionString: string;
  command?: string;
  id?: string;
  now?: () => Date;
  execImpl?: typeof execFileAsync;
}

/**
 * Creates a plaintext `pg_dump` backup plus its manifest sidecar and returns
 * the manifest. Used by the migration runner when no fresh backup exists yet;
 * a failed dump aborts the migration (never apply without a backup).
 */
export async function createDatabaseBackup(options: PgDumpOptions): Promise<BackupManifest> {
  const now = options.now ?? (() => new Date());
  const timestamp = now().toISOString().replace(/[:.]/g, '-');
  const fileName = `backup-${timestamp}.sql`;
  const filePath = join(options.directory, fileName);
  const exec = options.execImpl ?? execFileAsync;

  mkdirSync(options.directory, { recursive: true });
  await exec(options.command ?? 'pg_dump', ['--format=plain', `--file=${filePath}`, options.connectionString]);

  const digest = await sha256File(filePath);
  const bytes = statSync(filePath).size;
  const manifest: BackupManifest = {
    id: options.id ?? `backup-${timestamp}`,
    file: fileName,
    createdAt: now().toISOString(),
    sha256: digest,
    bytes,
  };
  writeFileSync(manifestPathFor(options.directory, fileName), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

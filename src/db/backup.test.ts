import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  appendVerificationHistory,
  backupIsFresh,
  createDatabaseBackup,
  latestBackup,
  sha256File,
  verifyBackupArtifacts,
  type BackupManifest,
} from './backup';

let tempDirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dorisio-backup-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

function digestOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

async function writeArtifact(dir: string, name: string, createdAt: string, content = 'dump-bytes'): Promise<void> {
  await writeFile(join(dir, name), content, 'utf8');
  const manifest: BackupManifest = {
    id: name,
    file: name,
    createdAt,
    sha256: digestOf(content),
    bytes: content.length,
  };
  await writeFile(join(dir, `${name}.manifest.json`), JSON.stringify(manifest), 'utf8');
}

describe('backup artifacts', () => {
  it('finds the newest existing artifact across directories', async () => {
    const primary = await makeDir();
    const secondary = await makeDir();
    await writeArtifact(primary, 'backup-old.sql', '2026-12-01T00:00:00.000Z');
    await writeArtifact(secondary, 'backup-new.sql', '2026-12-18T00:00:00.000Z');

    const latest = latestBackup([primary, secondary]);
    expect(latest?.manifest.file).toBe('backup-new.sql');
    expect(latest?.directory).toBe(secondary);
  });

  it('treats artifacts with missing dump files as unusable', async () => {
    const dir = await makeDir();
    await writeArtifact(dir, 'backup-gone.sql', new Date().toISOString());
    const { rmSync } = await import('node:fs');
    rmSync(join(dir, 'backup-gone.sql'));
    expect(latestBackup([dir])).toBeNull();
  });

  it('enforces the freshness window', () => {
    const manifest: BackupManifest = {
      id: 'b',
      file: 'b.sql',
      createdAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      sha256: 'x',
      bytes: 1,
    };
    expect(backupIsFresh(manifest, 4 * 3_600_000)).toBe(true);
    expect(backupIsFresh(manifest, 1 * 3_600_000)).toBe(false);
  });

  it('verifies digests and reports mismatches', async () => {
    const dir = await makeDir();
    await writeArtifact(dir, 'backup-good.sql', new Date().toISOString(), 'good-dump');
    await writeArtifact(dir, 'backup-bad.sql', new Date().toISOString(), 'tampered-dump');
    // Corrupt the manifest digest for the second artifact.
    const badManifestPath = join(dir, 'backup-bad.sql.manifest.json');
    const badManifest = JSON.parse(await readFile(badManifestPath, 'utf8'));
    badManifest.sha256 = digestOf('original-dump');
    await writeFile(badManifestPath, JSON.stringify(badManifest), 'utf8');

    const verification = await verifyBackupArtifacts([dir], { maxAgeMs: 3_600_000 });
    expect(verification.ok).toBe(true); // the good artifact still passes
    const bad = verification.results.find((result) => result.file === 'backup-bad.sql');
    expect(bad?.digestMatches).toBe(false);
    const good = verification.results.find((result) => result.file === 'backup-good.sql');
    expect(good?.digestMatches).toBe(true);
    expect(await sha256File(join(dir, 'backup-good.sql'))).toBe(digestOf('good-dump'));
  });

  it('records verification history as JSONL', async () => {
    const dir = await makeDir();
    const historyPath = join(dir, 'nested', 'history.jsonl');
    appendVerificationHistory(historyPath, { at: 'now', ok: true });
    appendVerificationHistory(historyPath, { at: 'later', ok: false });
    const lines = (await readFile(historyPath, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1])).toMatchObject({ ok: false });
  });

  it('creates a backup artifact with a matching manifest via the injected dump command', async () => {
    const dir = await makeDir();
    const url = 'postgresql://user:pass@localhost:5432/db';
    const manifest = await createDatabaseBackup({
      directory: dir,
      connectionString: url,
      now: () => new Date('2026-12-19T09:00:00.000Z'),
      execImpl: (async (command: string, args: string[]) => {
        expect(command).toBe('pg_dump');
        const fileArg = args.find((arg) => arg.startsWith('--file='));
        expect(fileArg).toBeTruthy();
        await writeFile(fileArg!.slice('--file='.length), '-- dump header\n', 'utf8');
        return { stdout: '', stderr: '' };
      }) as never,
    });
    expect(manifest.createdAt).toBe('2026-12-19T09:00:00.000Z');
    expect(manifest.sha256).toBe(await sha256File(join(dir, manifest.file)));
    const stored = JSON.parse(await readFile(join(dir, `${manifest.file}.manifest.json`), 'utf8'));
    expect(stored).toMatchObject({ file: manifest.file, sha256: manifest.sha256 });
  });
});

/**
 * Personal data export (issue #400).
 *
 * A user asks for an export; it is generated in the background into a
 * compressed ZIP archive (JSON or CSV inside) under `DATA_EXPORT_DIRECTORY`,
 * and the user gets a signed download link valid for `DATA_EXPORT_LINK_TTL_MS`
 * (7 days by default). Expired archives are deleted by the
 * `data-export-cleanup` cron job.
 *
 * Contents: the account profile, the creator profile (if any), tips sent,
 * tips received, payouts, and aggregate analytics. Other users' identifiers
 * are not included: a creator sees the tips they received, not who sent them.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import archiver from 'archiver';
import type { PrismaClient } from '@prisma/client';
import { getConfig } from '../config/loader';
import { computeHmacSha256 } from './hmac';
import { creatorTag, getQueryCache, modelTag, queryKey, type QueryCache } from '../db/query-cache';
import { logger } from '../utils/logger';

export type ExportFormat = 'json' | 'csv';
export type ExportStatus = 'pending' | 'ready' | 'failed';

export const EXPORT_FORMATS: readonly ExportFormat[] = ['json', 'csv'];

export interface ExportManifest {
  id: string;
  userId: string;
  format: ExportFormat;
  status: ExportStatus;
  requestedAt: string;
  completedAt?: string;
  /** When the download link and archive expire. Set once the export is ready. */
  expiresAt?: string;
  fileName?: string;
  sizeBytes?: number;
  sha256?: string;
  truncated?: string[];
  error?: string;
}

export type ExportPrisma = Pick<PrismaClient, 'user' | 'creator' | 'tip' | 'payout'>;

export interface DataExportOptions {
  directory: string;
  linkTtlMs: number;
  maxRows: number;
  /** HMAC key for download links. */
  signingSecret: string;
  cache?: QueryCache;
  now?: () => Date;
}

export interface UserDataExport {
  exportedAt: string;
  profile: Record<string, unknown> | null;
  creator: Record<string, unknown> | null;
  tipsSent: Record<string, unknown>[];
  tipsReceived: Record<string, unknown>[];
  payouts: Record<string, unknown>[];
  analytics: ExportAnalytics;
  truncated: string[];
}

export interface AmountSummary {
  count: number;
  byAsset: Record<string, { count: number; total: number }>;
  byStatus: Record<string, { count: number; total: number }>;
}

export interface ExportAnalytics {
  tipsSent: AmountSummary;
  tipsReceived: AmountSummary | null;
  payouts: AmountSummary | null;
}

const PROFILE_SELECT = {
  id: true,
  email: true,
  name: true,
  bio: true,
  phoneNumber: true,
  avatar: true,
  role: true,
  verified: true,
  notificationPreferences: true,
  createdAt: true,
  updatedAt: true,
} as const;

const CREATOR_SELECT = {
  id: true,
  username: true,
  displayName: true,
  bio: true,
  avatar: true,
  verified: true,
  verifiedAt: true,
  isPublic: true,
  totalEarnings: true,
  pendingBalance: true,
  createdAt: true,
  updatedAt: true,
} as const;

const TIP_SENT_SELECT = {
  id: true,
  creatorId: true,
  amount: true,
  assetCode: true,
  assetIssuer: true,
  message: true,
  status: true,
  transactionHash: true,
  createdAt: true,
} as const;

// No fromUserId: the supporter's identity is their personal data, not the creator's.
const TIP_RECEIVED_SELECT = {
  id: true,
  amount: true,
  assetCode: true,
  assetIssuer: true,
  message: true,
  status: true,
  moderationState: true,
  transactionHash: true,
  createdAt: true,
} as const;

const PAYOUT_SELECT = {
  id: true,
  amount: true,
  status: true,
  transactionHash: true,
  walletAddress: true,
  createdAt: true,
  updatedAt: true,
} as const;

interface GroupRow {
  _count: { _all: number } | number;
  _sum: { amount: number | null };
  [key: string]: unknown;
}

function summarise(groups: GroupRow[], key: 'assetCode' | null): AmountSummary {
  const summary: AmountSummary = { count: 0, byAsset: {}, byStatus: {} };
  for (const group of groups) {
    const count = typeof group._count === 'number' ? group._count : group._count._all;
    const total = group._sum.amount ?? 0;
    summary.count += count;
    const add = (bucket: Record<string, { count: number; total: number }>, name: string) => {
      const entry = (bucket[name] ??= { count: 0, total: 0 });
      entry.count += count;
      entry.total = Math.round((entry.total + total) * 1e7) / 1e7;
    };
    if (key) add(summary.byAsset, String(group[key]));
    add(summary.byStatus, String(group.status));
  }
  return summary;
}

/** Aggregates are cached; tip and payout writes invalidate them (#398). */
async function loadAnalytics(
  prisma: ExportPrisma,
  cache: QueryCache,
  userId: string,
  creatorId: string | null
): Promise<ExportAnalytics> {
  const tags = [modelTag('Tip'), modelTag('Payout'), ...(creatorId ? [creatorTag(creatorId)] : [])];
  return cache.getOrLoad(
    queryKey('data-export:analytics', { userId, creatorId }),
    async () => {
      const groupTips = prisma.tip.groupBy as unknown as (args: unknown) => Promise<GroupRow[]>;
      const groupPayouts = prisma.payout.groupBy as unknown as (args: unknown) => Promise<GroupRow[]>;
      const [sent, received, payouts] = await Promise.all([
        groupTips({
          by: ['assetCode', 'status'],
          where: { fromUserId: userId },
          _count: { _all: true },
          _sum: { amount: true },
        }),
        creatorId
          ? groupTips({
              by: ['assetCode', 'status'],
              where: { creatorId },
              _count: { _all: true },
              _sum: { amount: true },
            })
          : Promise.resolve(null),
        creatorId
          ? groupPayouts({
              by: ['status'],
              where: { creatorId },
              _count: { _all: true },
              _sum: { amount: true },
            })
          : Promise.resolve(null),
      ]);
      return {
        tipsSent: summarise(sent, 'assetCode'),
        tipsReceived: received ? summarise(received, 'assetCode') : null,
        payouts: payouts ? summarise(payouts, null) : null,
      };
    },
    { resource: 'data-export', tags }
  );
}

/** Reads everything that goes into a user's export. */
export async function collectUserData(
  prisma: ExportPrisma,
  userId: string,
  options: { maxRows: number; cache: QueryCache; now: Date }
): Promise<UserDataExport> {
  const [profile, creator] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: PROFILE_SELECT }),
    prisma.creator.findUnique({ where: { userId }, select: CREATOR_SELECT }),
  ]);
  const creatorId = (creator as { id?: string } | null)?.id ?? null;
  const take = options.maxRows;

  const [tipsSent, tipsReceived, payouts, analytics] = await Promise.all([
    prisma.tip.findMany({
      where: { fromUserId: userId },
      select: TIP_SENT_SELECT,
      orderBy: { createdAt: 'asc' },
      take,
    }),
    creatorId
      ? prisma.tip.findMany({
          where: { creatorId },
          select: TIP_RECEIVED_SELECT,
          orderBy: { createdAt: 'asc' },
          take,
        })
      : Promise.resolve([]),
    creatorId
      ? prisma.payout.findMany({
          where: { creatorId },
          select: PAYOUT_SELECT,
          orderBy: { createdAt: 'asc' },
          take,
        })
      : Promise.resolve([]),
    loadAnalytics(prisma, options.cache, userId, creatorId),
  ]);

  const truncated: string[] = [];
  if (tipsSent.length >= take) truncated.push('tipsSent');
  if (tipsReceived.length >= take) truncated.push('tipsReceived');
  if (payouts.length >= take) truncated.push('payouts');

  return {
    exportedAt: options.now.toISOString(),
    profile: profile as Record<string, unknown> | null,
    creator: creator as Record<string, unknown> | null,
    tipsSent: tipsSent as Record<string, unknown>[],
    tipsReceived: tipsReceived as Record<string, unknown>[],
    payouts: payouts as Record<string, unknown>[],
    analytics,
    truncated,
  };
}

// ── CSV ─────────────────────────────────────────────────────────────────────

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text: string;
  if (value instanceof Date) text = value.toISOString();
  else if (typeof value === 'object') text = JSON.stringify(value);
  else text = String(value);
  // Spreadsheet formula injection: a text cell must not start a formula.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** RFC 4180 CSV with a header row built from `columns`. */
export function toCsv(rows: Record<string, unknown>[], columns: string[]): string {
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows) lines.push(columns.map((column) => csvCell(row[column])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

function analyticsRows(analytics: ExportAnalytics): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  const push = (section: string, summary: AmountSummary | null) => {
    if (!summary) return;
    rows.push({ section, dimension: 'all', key: 'all', count: summary.count, total: '' });
    for (const [key, v] of Object.entries(summary.byAsset)) {
      rows.push({ section, dimension: 'asset', key, count: v.count, total: v.total });
    }
    for (const [key, v] of Object.entries(summary.byStatus)) {
      rows.push({ section, dimension: 'status', key, count: v.count, total: v.total });
    }
  };
  push('tipsSent', analytics.tipsSent);
  push('tipsReceived', analytics.tipsReceived);
  push('payouts', analytics.payouts);
  return rows;
}

/** The files placed in the archive for a given format. */
export function exportFiles(data: UserDataExport, format: ExportFormat): Array<{ name: string; content: string }> {
  const readme = [
    'Dorisio personal data export',
    `Generated: ${data.exportedAt}`,
    `Format: ${format}`,
    data.truncated.length > 0
      ? `Truncated (row limit reached): ${data.truncated.join(', ')}`
      : 'All records included.',
    '',
  ].join('\n');

  if (format === 'json') {
    return [
      { name: 'README.txt', content: readme },
      { name: 'data.json', content: `${JSON.stringify(data, null, 2)}\n` },
    ];
  }

  return [
    { name: 'README.txt', content: readme },
    { name: 'profile.csv', content: toCsv(data.profile ? [data.profile] : [], Object.keys(PROFILE_SELECT)) },
    { name: 'creator.csv', content: toCsv(data.creator ? [data.creator] : [], Object.keys(CREATOR_SELECT)) },
    { name: 'tips_sent.csv', content: toCsv(data.tipsSent, Object.keys(TIP_SENT_SELECT)) },
    { name: 'tips_received.csv', content: toCsv(data.tipsReceived, Object.keys(TIP_RECEIVED_SELECT)) },
    { name: 'payouts.csv', content: toCsv(data.payouts, Object.keys(PAYOUT_SELECT)) },
    {
      name: 'analytics.csv',
      content: toCsv(analyticsRows(data.analytics), ['section', 'dimension', 'key', 'count', 'total']),
    },
  ];
}

/** Writes a deflate-compressed ZIP archive and returns its size. */
export async function writeZipArchive(
  filePath: string,
  files: Array<{ name: string; content: string }>,
  date: Date
): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(filePath);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', () => resolve());
    output.on('error', reject);
    archive.on('error', reject);
    archive.pipe(output);
    for (const file of files) archive.append(file.content, { name: file.name, date });
    void archive.finalize();
  });
  return (await stat(filePath)).size;
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve())
      .on('error', reject);
  });
  return hash.digest('hex');
}

// ── Service ─────────────────────────────────────────────────────────────────

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isExportId(id: string): boolean {
  return ID_PATTERN.test(id);
}

export class DataExportService {
  private readonly jobs = new Map<string, Promise<ExportManifest>>();
  private readonly now: () => Date;
  private readonly cache: QueryCache;

  constructor(
    private readonly prisma: ExportPrisma,
    private readonly options: DataExportOptions
  ) {
    this.now = options.now ?? (() => new Date());
    this.cache = options.cache ?? getQueryCache();
  }

  private manifestPath(id: string): string {
    return path.join(this.options.directory, `${id}.json`);
  }

  private archivePath(id: string): string {
    return path.join(this.options.directory, `${id}.zip`);
  }

  private async saveManifest(manifest: ExportManifest): Promise<void> {
    await mkdir(this.options.directory, { recursive: true });
    const target = this.manifestPath(manifest.id);
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(manifest), { mode: 0o600 });
    await rename(tmp, target);
  }

  async getManifest(id: string): Promise<ExportManifest | null> {
    if (!isExportId(id)) return null;
    try {
      return JSON.parse(await readFile(this.manifestPath(id), 'utf8')) as ExportManifest;
    } catch {
      return null;
    }
  }

  isExpired(manifest: ExportManifest): boolean {
    return !!manifest.expiresAt && Date.parse(manifest.expiresAt) <= this.now().getTime();
  }

  /** Starts an export, or returns the user's export that is still being generated. */
  async request(userId: string, format: ExportFormat): Promise<ExportManifest> {
    for (const id of this.jobs.keys()) {
      const manifest = await this.getManifest(id);
      if (manifest?.userId === userId && manifest.status === 'pending') return manifest;
    }

    const manifest: ExportManifest = {
      id: randomUUID(),
      userId,
      format,
      status: 'pending',
      requestedAt: this.now().toISOString(),
    };
    await this.saveManifest(manifest);

    const job = new Promise<ExportManifest>((resolve) => {
      setImmediate(() => {
        this.generate(manifest).then(resolve, (error: unknown) => {
          logger.error({ exportId: manifest.id, error: String(error) }, 'Data export bookkeeping failed');
          resolve({ ...manifest, status: 'failed', error: 'Export failed' });
        });
      });
    });
    this.jobs.set(manifest.id, job);
    void job.finally(() => this.jobs.delete(manifest.id));
    return manifest;
  }

  /** Resolves when the export finishes (tests, graceful shutdown). */
  async settled(id: string): Promise<ExportManifest | null> {
    const job = this.jobs.get(id);
    return job ? job : this.getManifest(id);
  }

  private async generate(manifest: ExportManifest): Promise<ExportManifest> {
    const archive = this.archivePath(manifest.id);
    const partial = `${archive}.partial`;
    try {
      const now = this.now();
      const data = await collectUserData(this.prisma, manifest.userId, {
        maxRows: this.options.maxRows,
        cache: this.cache,
        now,
      });
      await mkdir(this.options.directory, { recursive: true });
      const sizeBytes = await writeZipArchive(partial, exportFiles(data, manifest.format), now);
      await rename(partial, archive);
      const completedAt = this.now();
      const ready: ExportManifest = {
        ...manifest,
        status: 'ready',
        completedAt: completedAt.toISOString(),
        expiresAt: new Date(completedAt.getTime() + this.options.linkTtlMs).toISOString(),
        fileName: `dorisio-export-${completedAt.toISOString().slice(0, 10)}-${manifest.format}.zip`,
        sizeBytes,
        sha256: await sha256File(archive),
        truncated: data.truncated,
      };
      await this.saveManifest(ready);
      logger.info({ exportId: manifest.id, userId: manifest.userId, sizeBytes }, 'Data export ready');
      return ready;
    } catch (error) {
      await rm(partial, { force: true });
      logger.error({ exportId: manifest.id, error: String(error) }, 'Data export failed');
      const failed: ExportManifest = { ...manifest, status: 'failed', error: 'Export failed' };
      await this.saveManifest(failed);
      return failed;
    }
  }

  private signature(id: string, expiresAt: string): string {
    return computeHmacSha256(`data-export:${this.options.signingSecret}`, `${id}.${expiresAt}`);
  }

  /** Relative download URL, signed until the export expires. */
  downloadPath(manifest: ExportManifest): string | null {
    if (manifest.status !== 'ready' || !manifest.expiresAt) return null;
    const expires = Date.parse(manifest.expiresAt);
    const signature = this.signature(manifest.id, manifest.expiresAt);
    return `/api/v1/export/data/${manifest.id}/download?expires=${expires}&signature=${signature}`;
  }

  /** Verifies a download link's signature against the stored expiry. */
  verifyDownload(manifest: ExportManifest, expires: string | undefined, signature: string | undefined): boolean {
    if (!manifest.expiresAt || !expires || !signature) return false;
    if (String(Date.parse(manifest.expiresAt)) !== expires) return false;
    const expected = Buffer.from(this.signature(manifest.id, manifest.expiresAt), 'hex');
    const received = Buffer.from(signature, 'hex');
    return received.length === expected.length && timingSafeEqual(received, expected);
  }

  openArchive(id: string) {
    return createReadStream(this.archivePath(id));
  }

  /** Deletes expired archives, and failed or abandoned exports older than the link TTL. */
  async purgeExpired(): Promise<number> {
    let entries: string[];
    try {
      entries = await readdir(this.options.directory);
    } catch {
      return 0;
    }
    let removed = 0;
    const now = this.now().getTime();
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const id = entry.slice(0, -'.json'.length);
      if (!isExportId(id) || this.jobs.has(id)) continue;
      const manifest = await this.getManifest(id);
      if (!manifest) continue;
      const stale =
        this.isExpired(manifest) ||
        (manifest.status !== 'ready' &&
          Date.parse(manifest.requestedAt) + this.options.linkTtlMs <= now);
      if (!stale) continue;
      await rm(this.archivePath(id), { force: true });
      await rm(this.manifestPath(id), { force: true });
      removed += 1;
    }
    return removed;
  }
}

export function dataExportOptionsFromConfig(): DataExportOptions {
  const cfg = getConfig();
  return {
    directory: cfg.DATA_EXPORT_DIRECTORY,
    linkTtlMs: cfg.DATA_EXPORT_LINK_TTL_MS,
    maxRows: cfg.DATA_EXPORT_MAX_ROWS,
    signingSecret: cfg.JWT_SECRET,
  };
}

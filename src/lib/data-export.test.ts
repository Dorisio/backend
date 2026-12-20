import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataExportService, toCsv, type DataExportOptions } from './data-export';
import { MemoryQueryCacheStore, QueryCache, installQueryCacheInvalidation } from '../db/query-cache';
import { dataExportRoutes } from '../routes/data-export';

/** Reads every entry of a ZIP archive (stored or deflated) via its central directory. */
function unzip(buffer: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  let eocd = buffer.length - 22;
  while (eocd >= 0 && buffer.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error('not a zip archive');
  const entries = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let i = 0; i < entries; i += 1) {
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeader = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    const localName = buffer.readUInt16LE(localHeader + 26);
    const localExtra = buffer.readUInt16LE(localHeader + 28);
    const start = localHeader + 30 + localName + localExtra;
    const raw = buffer.subarray(start, start + compressedSize);
    files.set(name, (method === 8 ? inflateRawSync(raw) : raw).toString('utf8'));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

type Row = Record<string, any>;

function pick(row: Row, select?: Row) {
  return select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : row;
}

function groupBy(rows: Row[], { by, where }: { by: string[]; where: Row }) {
  const matching = rows.filter((row) => Object.entries(where).every(([k, v]) => row[k] === v));
  const groups = new Map<string, Row>();
  for (const row of matching) {
    const key = by.map((field) => row[field]).join('|');
    const group = groups.get(key) ?? {
      ...Object.fromEntries(by.map((field) => [field, row[field]])),
      _count: { _all: 0 },
      _sum: { amount: 0 },
    };
    group._count._all += 1;
    group._sum.amount += row.amount;
    groups.set(key, group);
  }
  return [...groups.values()];
}

function createPrisma() {
  const db = {
    users: [
      {
        id: 'user_creator',
        email: 'creator@example.com',
        password: 'bcrypt-hash-must-not-leak',
        name: 'Ada',
        bio: '=HYPERLINK("http://evil")',
        phoneNumber: null,
        avatar: null,
        role: 'creator',
        verified: true,
        notificationPreferences: { email: true },
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-02T00:00:00Z'),
      },
      { id: 'user_fan', email: 'fan@example.com', password: 'x', role: 'fan', createdAt: new Date(), updatedAt: new Date() },
    ] as Row[],
    creators: [
      {
        id: 'creator_1',
        userId: 'user_creator',
        username: 'ada',
        displayName: 'Ada L.',
        bio: null,
        avatar: null,
        verified: true,
        verifiedAt: null,
        isPublic: true,
        totalEarnings: 15,
        pendingBalance: 5,
        customFeeOverride: 0.1,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      },
    ] as Row[],
    tips: [
      { id: 'tip_1', fromUserId: 'user_fan', creatorId: 'creator_1', amount: 10, assetCode: 'USDC', assetIssuer: 'GISSUER', message: 'thanks, "great" work', status: 'confirmed', moderationState: 'visible', transactionHash: 'hash1', createdAt: new Date('2026-02-01T00:00:00Z') },
      { id: 'tip_2', fromUserId: 'user_fan', creatorId: 'creator_1', amount: 5, assetCode: 'XLM', assetIssuer: null, message: null, status: 'pending', moderationState: 'visible', transactionHash: null, createdAt: new Date('2026-02-02T00:00:00Z') },
      { id: 'tip_3', fromUserId: 'user_creator', creatorId: 'creator_2', amount: 2, assetCode: 'USDC', assetIssuer: 'GISSUER', message: 'hi', status: 'confirmed', moderationState: 'visible', transactionHash: 'hash3', createdAt: new Date('2026-02-03T00:00:00Z') },
    ] as Row[],
    payouts: [
      { id: 'payout_1', creatorId: 'creator_1', amount: 10, status: 'completed', transactionHash: 'phash', walletAddress: 'GWALLET', errorMessage: 'internal', createdAt: new Date('2026-03-01T00:00:00Z'), updatedAt: new Date('2026-03-01T00:00:00Z') },
    ] as Row[],
  };

  const where = (rows: Row[], w: Row) => rows.filter((row) => Object.entries(w).every(([k, v]) => row[k] === v));

  const prisma: any = {
    user: {
      findUnique: async ({ where: w, select }: any) => {
        const row = db.users.find((u) => u.id === w.id);
        return row ? pick(row, select) : null;
      },
    },
    creator: {
      findUnique: async ({ where: w, select }: any) => {
        const row = db.creators.find((c) => (w.userId ? c.userId === w.userId : c.id === w.id));
        return row ? pick(row, select) : null;
      },
    },
    tip: {
      findMany: vi.fn(async ({ where: w, select, take }: any) => where(db.tips, w).slice(0, take).map((r) => pick(r, select))),
      groupBy: vi.fn(async (args: any) => groupBy(db.tips, args)),
    },
    payout: {
      findMany: async ({ where: w, select, take }: any) => where(db.payouts, w).slice(0, take).map((r) => pick(r, select)),
      groupBy: async (args: any) => groupBy(db.payouts, args),
    },
  };
  return { db, prisma };
}

describe('data export', () => {
  let directory: string;
  let cache: QueryCache;
  let clock: Date;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'dorisio-export-'));
    cache = new QueryCache(new MemoryQueryCacheStore(100), { enabled: true, defaultTtlMs: 60_000, maxTtlMs: 300_000 });
    clock = new Date('2026-06-01T12:00:00Z');
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function service(prisma: any, overrides: Partial<DataExportOptions> = {}) {
    return new DataExportService(prisma, {
      directory,
      linkTtlMs: 7 * 24 * 60 * 60 * 1_000,
      maxRows: 1_000,
      signingSecret: 'test-secret',
      cache,
      now: () => clock,
      ...overrides,
    });
  }

  it('generates a compressed JSON export with profile, tips, payouts and analytics', async () => {
    const { prisma } = createPrisma();
    const exports = service(prisma);

    const pending = await exports.request('user_creator', 'json');
    expect(pending.status).toBe('pending');
    const ready = await exports.settled(pending.id);

    expect(ready).toMatchObject({ status: 'ready', format: 'json', truncated: [] });
    expect(ready?.expiresAt).toBe('2026-06-08T12:00:00.000Z');
    expect(ready?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const chunks: Buffer[] = [];
    for await (const chunk of exports.openArchive(pending.id)) chunks.push(chunk as Buffer);
    const files = unzip(Buffer.concat(chunks));
    expect([...files.keys()].sort()).toEqual(['README.txt', 'data.json']);

    const data = JSON.parse(files.get('data.json')!);
    expect(data.profile).toMatchObject({ id: 'user_creator', email: 'creator@example.com', name: 'Ada' });
    expect(data.profile.password).toBeUndefined();
    expect(data.creator).toMatchObject({ id: 'creator_1', username: 'ada', totalEarnings: 15 });
    expect(data.creator.customFeeOverride).toBeUndefined();
    expect(data.tipsSent.map((t: Row) => t.id)).toEqual(['tip_3']);
    expect(data.tipsReceived.map((t: Row) => t.id)).toEqual(['tip_1', 'tip_2']);
    expect(data.tipsReceived[0].fromUserId).toBeUndefined();
    expect(data.payouts).toEqual([
      expect.objectContaining({ id: 'payout_1', amount: 10, status: 'completed', walletAddress: 'GWALLET' }),
    ]);
    expect(data.payouts[0].errorMessage).toBeUndefined();
    expect(data.analytics.tipsSent).toEqual({
      count: 1,
      byAsset: { USDC: { count: 1, total: 2 } },
      byStatus: { confirmed: { count: 1, total: 2 } },
    });
    expect(data.analytics.tipsReceived.count).toBe(2);
    expect(data.analytics.tipsReceived.byAsset).toEqual({ USDC: { count: 1, total: 10 }, XLM: { count: 1, total: 5 } });
    expect(data.analytics.payouts).toMatchObject({ count: 1, byStatus: { completed: { count: 1, total: 10 } } });
  });

  it('generates CSV files and neutralises spreadsheet formulas', async () => {
    const { prisma } = createPrisma();
    const exports = service(prisma);
    const { id } = await exports.request('user_creator', 'csv');
    await exports.settled(id);

    const chunks: Buffer[] = [];
    for await (const chunk of exports.openArchive(id)) chunks.push(chunk as Buffer);
    const files = unzip(Buffer.concat(chunks));
    expect([...files.keys()].sort()).toEqual([
      'README.txt',
      'analytics.csv',
      'creator.csv',
      'payouts.csv',
      'profile.csv',
      'tips_received.csv',
      'tips_sent.csv',
    ]);

    const profile = files.get('profile.csv')!.split('\r\n');
    expect(profile[0]).toBe('id,email,name,bio,phoneNumber,avatar,role,verified,notificationPreferences,createdAt,updatedAt');
    expect(profile[1]).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(profile[1]).toContain('2026-01-01T00:00:00.000Z');
    expect(files.get('tips_received.csv')).toContain('"thanks, ""great"" work"');
    expect(files.get('tips_received.csv')).not.toContain('user_fan');
    expect(files.get('analytics.csv')).toContain('tipsReceived,asset,XLM,1,5');
  });

  it('reuses the cached analytics until a tip write invalidates them', async () => {
    const { prisma, db } = createPrisma();
    const exports = service(prisma);

    await exports.settled((await exports.request('user_creator', 'json')).id);
    const groupCalls = prisma.tip.groupBy.mock.calls.length;
    await exports.settled((await exports.request('user_creator', 'json')).id);
    expect(prisma.tip.groupBy.mock.calls.length).toBe(groupCalls);

    // A Tip.create through a client with invalidation installed drops the cached aggregates.
    const middleware: Array<(p: any, next: (p: any) => Promise<unknown>) => Promise<unknown>> = [];
    const writer = { $use: (fn: (typeof middleware)[number]) => middleware.push(fn) };
    installQueryCacheInvalidation(writer, cache);
    await middleware[0](
      { model: 'Tip', action: 'create', args: { data: { creatorId: 'creator_1' } } },
      async () => {
        const tip = { id: 'tip_4', fromUserId: 'user_fan', creatorId: 'creator_1', amount: 1, assetCode: 'USDC', status: 'pending', createdAt: new Date() };
        db.tips.push(tip);
        return tip;
      }
    );

    const third = await exports.settled((await exports.request('user_creator', 'json')).id);
    expect(prisma.tip.groupBy.mock.calls.length).toBeGreaterThan(groupCalls);
    expect(third?.status).toBe('ready');
  });

  it('marks exports truncated at the row limit', async () => {
    const { prisma } = createPrisma();
    const exports = service(prisma, { maxRows: 1 });
    const ready = await exports.settled((await exports.request('user_creator', 'json')).id);
    expect(ready?.truncated).toEqual(['tipsSent', 'tipsReceived', 'payouts']);
  });

  it('records a failure without leaking the error', async () => {
    const { prisma } = createPrisma();
    prisma.tip.findMany = async () => {
      throw new Error('db down: secret connection string');
    };
    const exports = service(prisma);
    const failed = await exports.settled((await exports.request('user_creator', 'json')).id);
    expect(failed).toMatchObject({ status: 'failed', error: 'Export failed' });
    expect(await readdir(directory)).toEqual([`${failed!.id}.json`]);
  });

  it('purges archives once their link expired', async () => {
    const { prisma } = createPrisma();
    const exports = service(prisma);
    const { id } = await exports.request('user_creator', 'json');
    await exports.settled(id);
    expect(await exports.purgeExpired()).toBe(0);

    clock = new Date('2026-06-08T12:00:01Z');
    expect(await exports.purgeExpired()).toBe(1);
    expect(await readdir(directory)).toEqual([]);
  });

  it('escapes CSV cells', () => {
    expect(toCsv([{ a: 'x,y', b: null, c: -5, d: '-5' }], ['a', 'b', 'c', 'd'])).toBe('a,b,c,d\r\n"x,y",,-5,\'-5\r\n');
  });

  describe('routes', () => {
    async function buildApp(prisma: any, exports: DataExportService) {
      const app = Fastify();
      await app.register(dataExportRoutes(prisma, exports));
      await app.ready();
      return app;
    }

    it('requires authentication and a valid format', async () => {
      const { prisma } = createPrisma();
      const app = await buildApp(prisma, service(prisma));
      expect((await app.inject({ method: 'GET', url: '/api/v1/export/data' })).statusCode).toBe(401);
      const bad = await app.inject({ method: 'GET', url: '/api/v1/export/data?format=xml', headers: { 'x-user-id': 'user_fan' } });
      expect(bad.statusCode).toBe(400);
    });

    it('returns a status URL, then a signed download link that expires after 7 days', async () => {
      const { prisma } = createPrisma();
      const exports = service(prisma);
      const app = await buildApp(prisma, exports);
      const auth = { 'x-user-id': 'user_creator' };

      const started = await app.inject({ method: 'GET', url: '/api/v1/export/data?format=csv', headers: auth });
      expect(started.statusCode).toBe(202);
      const body = started.json().data;
      expect(body).toMatchObject({ status: 'pending', format: 'csv', downloadUrl: null });
      expect(started.headers.location).toBe(body.statusUrl);

      await exports.settled(body.exportId);
      const status = await app.inject({ method: 'GET', url: body.statusUrl, headers: auth });
      const ready = status.json().data;
      expect(ready).toMatchObject({ status: 'ready', expiresAt: '2026-06-08T12:00:00.000Z' });
      expect(ready.downloadUrl).toMatch(/\/download\?expires=\d+&signature=[0-9a-f]{64}$/);

      // Another user cannot see the export.
      const other = await app.inject({ method: 'GET', url: body.statusUrl, headers: { 'x-user-id': 'user_fan' } });
      expect(other.statusCode).toBe(404);

      const download = await app.inject({ method: 'GET', url: ready.downloadUrl });
      expect(download.statusCode).toBe(200);
      expect(download.headers['content-type']).toBe('application/zip');
      expect(download.headers['content-disposition']).toContain('dorisio-export-2026-06-01-csv.zip');
      expect(unzip(download.rawPayload).get('payouts.csv')).toContain('payout_1');

      const tampered = ready.downloadUrl.replace(/signature=[0-9a-f]+/, `signature=${'f'.repeat(64)}`);
      expect((await app.inject({ method: 'GET', url: tampered })).statusCode).toBe(404);

      clock = new Date('2026-06-08T12:00:00Z');
      expect((await app.inject({ method: 'GET', url: ready.downloadUrl })).statusCode).toBe(410);
      const expired = await app.inject({ method: 'GET', url: body.statusUrl, headers: auth });
      expect(expired.json().data).toMatchObject({ status: 'expired', downloadUrl: null });
    });

    it('returns the export already in progress instead of starting another', async () => {
      const { prisma } = createPrisma();
      const exports = service(prisma);
      const app = await buildApp(prisma, exports);
      const auth = { 'x-user-id': 'user_creator' };
      const first = (await app.inject({ method: 'GET', url: '/api/v1/export/data', headers: auth })).json().data;
      const second = (await app.inject({ method: 'GET', url: '/api/v1/export/data', headers: auth })).json().data;
      expect(second.exportId).toBe(first.exportId);
      await exports.settled(first.exportId);
    });
  });
});

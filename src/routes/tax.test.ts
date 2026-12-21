import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tipsRoutes } from './tips';
import { taxRoutes } from './tax';
import { localTaxCalculator } from '../lib/tax';

type Row = Record<string, any>;

function createPrisma() {
  const db = {
    users: [
      { id: 'fan_1', email: 'fan@example.com', role: 'fan', language: 'en' },
      { id: 'user_creator_1', email: 'creator@example.com', role: 'creator', language: 'es' },
    ] as Row[],
    creators: [{ id: 'creator_1', userId: 'user_creator_1' }] as Row[],
    freezes: [] as Row[],
    wallets: [{ id: 'wallet_1', userId: 'user_creator_1', verified: true }] as Row[],
    assets: [{ id: 'asset_usdc', code: 'USDC', issuer: 'GISSUER', decimals: 7, enabled: true }] as Row[],
    tips: [] as Row[],
    taxReports: [] as Row[],
    notifications: [] as Row[],
    auditLogs: [] as Row[],
  };
  let seq = 0;

  const pick = (row: Row | undefined, select?: Row) => {
    if (!row) return null;
    if (!select) return { ...row };
    return Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]));
  };

  const prisma: any = {
    user: {
      findUnique: async ({ where, select }: any) =>
        pick(db.users.find((u) => u.id === where.id), select),
    },
    creator: {
      findUnique: async ({ where }: any) => db.creators.find((c) => c.id === where.id) ?? null,
      findFirst: async ({ where, select }: any) =>
        pick(db.creators.find((c) => c.userId === where.userId), select),
    },
    accountFreeze: {
      findFirst: async ({ where }: any) => {
        const now = where.OR[1].expiresAt.gt as Date;
        return (
          db.freezes.find(
            (f) =>
              f.creatorId === where.creatorId &&
              f.resolved === where.resolved &&
              (f.expiresAt === null || f.expiresAt > now)
          ) ?? null
        );
      },
    },
    wallet: {
      findFirst: async ({ where }: any) =>
        db.wallets.find((w) => w.userId === where.userId && w.verified === where.verified) ?? null,
    },
    stellarAsset: {
      findFirst: async ({ where }: any) =>
        db.assets.find((a) => a.code === where.code && a.enabled === where.enabled) ?? null,
    },
    tip: {
      create: async ({ data }: any) => {
        if (data.idempotencyKey && db.tips.some((t) => t.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error('duplicate'), { code: 'P2002' });
        }
        const row = { id: `tip_${++seq}`, createdAt: new Date(), ...data };
        db.tips.push(row);
        return row;
      },
      findUnique: async ({ where }: any) =>
        db.tips.find((t) => (where.id ? t.id === where.id : t.idempotencyKey === where.idempotencyKey)) ??
        null,
      findMany: async ({ where, orderBy }: any) => {
        let rows = db.tips.filter(
          (t) =>
            t.creatorId === where.creatorId &&
            t.createdAt >= where.createdAt.gte &&
            t.createdAt <= where.createdAt.lte
        );
        if (orderBy?.createdAt === 'asc') rows = [...rows].sort((a, b) => a.createdAt - b.createdAt);
        return rows;
      },
      update: async ({ where, data }: any) => {
        const row = db.tips.find((t) => t.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    taxReport: {
      findMany: async ({ where }: any) => {
        let rows = db.taxReports.filter((r) => r.creatorId === where.creatorId);
        if (where.jurisdiction) rows = rows.filter((r) => r.jurisdiction === where.jurisdiction);
        if (where.periodStart?.gte) rows = rows.filter((r) => r.periodStart >= where.periodStart.gte);
        if (where.periodEnd?.lte) rows = rows.filter((r) => r.periodEnd <= where.periodEnd.lte);
        return rows;
      },
      upsert: async ({ where, create }: any) => {
        const key = where.creatorId_jurisdiction_periodStart_periodEnd;
        const found = db.taxReports.find(
          (r) =>
            r.creatorId === key.creatorId &&
            r.jurisdiction === key.jurisdiction &&
            r.periodStart.getTime() === key.periodStart.getTime() &&
            r.periodEnd.getTime() === key.periodEnd.getTime()
        );
        if (found) {
          Object.assign(found, create);
          found.notifiedAt = null;
          return found;
        }
        const row = { id: `report_${++seq}`, createdAt: new Date(), ...create };
        db.taxReports.push(row);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = db.taxReports.filter((r) => where.id.in.includes(r.id));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
      update: async ({ where, data }: any) => {
        const row = db.taxReports.find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    notification: {
      create: async ({ data }: any) => {
        const row = { id: `notif_${++seq}`, ...data };
        db.notifications.push(row);
        return row;
      },
    },
    auditLog: {
      create: async ({ data }: any) => {
        db.auditLogs.push(data);
        return data;
      },
    },
    $transaction: async (operations: any) => {
      if (typeof operations === 'function') return operations(prisma);
      const results = await Promise.all(operations);
      return results;
    },
  };

  return { db, prisma };
}

async function buildApp(prisma: any): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(
    tipsRoutes(prisma, { enqueue: vi.fn().mockResolvedValue(undefined), taxCalculator: localTaxCalculator() })
  );
  await app.register(taxRoutes(prisma));
  await app.ready();
  return app;
}

const CREATOR = { 'x-user-id': 'user_creator_1' };
const FAN = { 'x-user-id': 'fan_1' };

describe('creator tax compliance', () => {
  let app: FastifyInstance;
  let ctx: ReturnType<typeof createPrisma>;
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  beforeEach(async () => {
    ctx = createPrisma();
    app = await buildApp(ctx.prisma);
  });

  afterEach(async () => {
    await app.close();
  });

  describe('per-transaction tax liability', () => {
    it('calculates and stores tax on a single tip', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: FAN,
        payload: {
          creatorId: 'creator_1',
          amount: 25,
          assetCode: 'USDC',
          taxCountry: 'us',
          taxRegion: 'ca',
        },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toMatchObject({
        taxAmount: 2.19,
        taxRateBps: 875,
        taxJurisdiction: 'US-CA',
      });
      const stored = ctx.db.tips[0];
      expect(stored.taxAmount).toBe(2.19);
      expect(stored.taxCalculationRef).toBe('local:US-CA:875');
    });

    it('calculates tax for every tip in a batch', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tips/batch',
        headers: FAN,
        payload: {
          tips: [
            { creatorId: 'creator_1', amount: 25, assetCode: 'USDC', taxCountry: 'US', taxRegion: 'CA' },
            { creatorId: 'creator_1', amount: 30, assetCode: 'USDC', taxCountry: 'DE' },
          ],
        },
      });
      expect(res.statusCode).toBe(201);
      const tips = res.json().data.tips;
      expect(tips[0]).toMatchObject({ taxAmount: 2.19, taxJurisdiction: 'US-CA' });
      expect(tips[1]).toMatchObject({ taxAmount: 5.7, taxJurisdiction: 'DE' });
      expect(ctx.db.tips.map((t) => t.taxJurisdiction)).toEqual(['US-CA', 'DE']);
    });

    it('keeps tips untaxed when no jurisdiction is supplied', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: FAN,
        payload: { creatorId: 'creator_1', amount: 10, assetCode: 'USDC' },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toMatchObject({ taxAmount: 0, taxJurisdiction: 'unknown' });
    });

    it('rejects a malformed tax country with a localized message', async () => {
      ctx.db.users[0].language = 'fr';
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: FAN,
        payload: { creatorId: 'creator_1', amount: 10, assetCode: 'USDC', taxCountry: 'usa' },
      });
      ctx.db.users[0].language = 'en';
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details.issues[0].message).toBe(
        'taxCountry doit être un code pays à 2 lettres'
      );
      expect(ctx.db.tips).toHaveLength(0);
    });
  });

  describe('POST /api/v1/creators/me/tax/reports', () => {
    beforeEach(async () => {
      await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: FAN,
        payload: { creatorId: 'creator_1', amount: 25, assetCode: 'USDC', taxCountry: 'US', taxRegion: 'CA' },
      });
      await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: FAN,
        payload: { creatorId: 'creator_1', amount: 30, assetCode: 'USDC', taxCountry: 'DE' },
      });
    });

    it('stores one report per jurisdiction and notifies the creator in their language', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/creators/me/tax/reports',
        headers: CREATOR,
        payload: { from: yesterday, to: today },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json().data;
      expect(body.reports).toEqual([
        {
          jurisdiction: 'DE',
          transactionCount: 1,
          grossAmount: 30,
          taxAmount: 5.7,
          currency: 'USDC',
        },
        {
          jurisdiction: 'US-CA',
          transactionCount: 1,
          grossAmount: 25,
          taxAmount: 2.19,
          currency: 'USDC',
        },
      ]);

      expect(ctx.db.taxReports).toHaveLength(2);
      expect(ctx.db.taxReports[0]).toMatchObject({
        creatorId: 'creator_1',
        jurisdiction: 'DE',
        grossAmount: 30,
        taxAmount: 5.7,
        transactionCount: 1,
      });
      expect(ctx.db.notifications).toHaveLength(1);
      expect(ctx.db.notifications[0]).toMatchObject({
        userId: 'user_creator_1',
        type: 'tax.obligation',
        status: 'sent',
      });
      expect(ctx.db.notifications[0].title).toBe(
        `Obligaciones fiscales del ${yesterday} al ${today}`
      );
      expect(ctx.db.notifications[0].body).toContain('7.89');
      expect(ctx.db.notifications[0].body).toContain('2 jurisdicción(es)');
      expect(ctx.db.auditLogs).toContainEqual(
        expect.objectContaining({ action: 'creator.tax_report_generated', userId: 'user_creator_1' })
      );
    });

    it('reports an empty period with a localized notice instead of rows', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/creators/me/tax/reports',
        headers: CREATOR,
        payload: { from: '2020-01-01', to: '2020-01-31' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.reports).toEqual([]);
      expect(res.json().data.notice).toBe('No se encontraron transacciones gravables para este periodo');
      expect(ctx.db.notifications).toHaveLength(0);
    });

    it('rejects inverted ranges with a localized message', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/creators/me/tax/reports',
        headers: CREATOR,
        payload: { from: today, to: yesterday },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toBe(
        'from y to deben ser fechas válidas YYYY-MM-DD y from debe ser anterior o igual a to'
      );
    });

    it('requires a creator profile', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/creators/me/tax/reports',
        headers: FAN,
        payload: { from: yesterday, to: today },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.message).toBe('Creator profile not found');
    });
  });

  describe('GET /api/v1/creators/me/tax/reports and POST .../tax/notify', () => {
    beforeEach(async () => {
      await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: FAN,
        payload: { creatorId: 'creator_1', amount: 25, assetCode: 'USDC', taxCountry: 'US', taxRegion: 'CA' },
      });
      await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: FAN,
        payload: { creatorId: 'creator_1', amount: 30, assetCode: 'USDC', taxCountry: 'DE' },
      });
      await app.inject({
        method: 'POST',
        url: '/api/v1/creators/me/tax/reports',
        headers: CREATOR,
        payload: { from: yesterday, to: today },
      });
    });

    it('lists stored reports and filters by jurisdiction', async () => {
      const all = await app.inject({
        method: 'GET',
        url: `/api/v1/creators/me/tax/reports?from=${yesterday}&to=${today}`,
        headers: CREATOR,
      });
      expect(all.statusCode).toBe(200);
      expect(all.json().data.reports).toHaveLength(2);

      const filtered = await app.inject({
        method: 'GET',
        url: `/api/v1/creators/me/tax/reports?from=${yesterday}&to=${today}&jurisdiction=DE`,
        headers: CREATOR,
      });
      expect(filtered.json().data.reports).toHaveLength(1);
      expect(filtered.json().data.reports[0]).toMatchObject({
        jurisdiction: 'DE',
        taxAmount: 5.7,
      });
    });

    it('sends an obligation notification on demand and marks reports notified', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/creators/me/tax/notify',
        headers: CREATOR,
        payload: { from: yesterday, to: today },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.notificationId).toBeTruthy();
      expect(ctx.db.notifications).toHaveLength(2);
      expect(ctx.db.taxReports.every((r) => r.notifiedAt instanceof Date)).toBe(true);
      expect(ctx.db.auditLogs).toContainEqual(
        expect.objectContaining({ action: 'creator.tax_notification_sent' })
      );
    });
  });
});

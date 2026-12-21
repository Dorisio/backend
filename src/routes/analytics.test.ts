import Fastify from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { analyticsRoutes } from './analytics';

type Row = Record<string, any>;

function createPrisma() {
  const db = {
    users: [{ id: 'user_1', name: 'Fan One' }] as Row[],
    creators: [{ id: 'creator_1', userId: 'user_1' }] as Row[],
    countResult: 0,
    aggregateResult: { _sum: { amount: 0 }, _avg: { amount: 0 } } as Row,
    groupByResult: [] as Row[],
    findManyResult: [] as Row[],
    userFindManyResult: [] as Row[],
    args: {} as Record<string, any>,
  };

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => db.users.find((u) => u.id === where.id) ?? null,
      findMany: async (args: any) => {
        db.args.userFindMany = args;
        const ids: string[] = args?.where?.id?.in ?? [];
        return db.userFindManyResult.filter((u) => ids.includes(u.id));
      },
    },
    creator: {
      findUnique: async ({ where }: any) =>
        db.creators.find((c) =>
          where.id !== undefined ? c.id === where.id : c.userId === where.userId
        ) ?? null,
    },
    tip: {
      count: async (args: any) => {
        db.args.count = args;
        return db.countResult;
      },
      aggregate: async (args: any) => {
        db.args.aggregate = args;
        return db.aggregateResult;
      },
      groupBy: async (args: any) => {
        db.args.groupBy = args;
        return db.groupByResult;
      },
      findMany: async (args: any) => {
        db.args.findMany = args;
        return db.findManyResult;
      },
    },
  };

  return { db, prisma };
}

async function buildApp(prisma: any) {
  const app = Fastify();
  await app.register(analyticsRoutes(prisma));
  await app.ready();
  return app;
}

const authHeader = { 'x-user-id': 'user_1' };
const MS_PER_DAY = 86_400_000;

describe('analytics endpoints', () => {
  let ctx: ReturnType<typeof createPrisma>;

  beforeEach(() => {
    ctx = createPrisma();
  });

  it('requires an authenticated caller', async () => {
    const app = await buildApp(ctx.prisma);
    for (const url of [
      '/api/v1/analytics/summary',
      '/api/v1/analytics/earnings',
      '/api/v1/analytics/supporters',
      '/api/v1/analytics/frequency',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(401);
    }
    await app.close();
  });

  it('rejects callers that are not creators', async () => {
    ctx.db.creators = [];
    const app = await buildApp(ctx.prisma);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/summary',
      headers: authHeader,
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('rejects an out-of-range period', async () => {
    const app = await buildApp(ctx.prisma);
    for (const url of ['/api/v1/analytics/summary?days=0', '/api/v1/analytics/summary?days=366']) {
      const res = await app.inject({ method: 'GET', url, headers: authHeader });
      expect(res.statusCode).toBe(400);
    }
    await app.close();
  });

  describe('GET /api/v1/analytics/summary', () => {
    it('aggregates earnings, tip count, supporters and average', async () => {
      ctx.db.countResult = 5;
      ctx.db.aggregateResult = { _sum: { amount: 150 }, _avg: { amount: 30 } };
      ctx.db.groupByResult = [{ fromUserId: 'user_2' }, { fromUserId: 'user_3' }];

      const app = await buildApp(ctx.prisma);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/summary?days=7',
        headers: authHeader,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.success).toBe(true);
      expect(body.data).toMatchObject({
        periodDays: 7,
        totalEarnings: 150,
        tipCount: 5,
        uniqueSupporters: 2,
        avgTip: 30,
      });

      const where = ctx.db.args.count.where;
      expect(where.creatorId).toBe('creator_1');
      expect(where.status.in).toEqual(['confirmed', 'completed', 'succeeded']);
      expect(where.createdAt.gte).toBeInstanceOf(Date);
      await app.close();
    });
  });

  describe('GET /api/v1/analytics/earnings', () => {
    it('returns a daily breakdown covering every day of the period', async () => {
      ctx.db.findManyResult = [
        { createdAt: new Date(), amount: 10 },
        { createdAt: new Date(), amount: 15 },
        { createdAt: new Date(Date.now() - MS_PER_DAY), amount: 7 },
      ];

      const app = await buildApp(ctx.prisma);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/earnings?days=2',
        headers: authHeader,
      });

      expect(res.statusCode).toBe(200);
      const { periodDays, earnings } = res.json().data;
      expect(periodDays).toBe(2);
      expect(earnings).toHaveLength(2);

      const today = new Date().toISOString().slice(0, 10);
      expect(earnings[1]).toEqual({ date: today, total: 25, count: 2 });
      expect(earnings[0].total).toBe(7);
      expect(earnings[0].count).toBe(1);
      expect(earnings[0].date).not.toBe(today);
      await app.close();
    });
  });

  describe('GET /api/v1/analytics/supporters', () => {
    it('lists top supporters ranked by total amount', async () => {
      ctx.db.groupByResult = [
        { fromUserId: 'user_2', _sum: { amount: 80 }, _count: { _all: 3 } },
        { fromUserId: 'user_1', _sum: { amount: 20 }, _count: { _all: 1 } },
      ];
      ctx.db.userFindManyResult = [
        { id: 'user_2', name: 'Bob' },
        { id: 'user_1', name: 'Ana' },
      ];

      const app = await buildApp(ctx.prisma);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/supporters',
        headers: authHeader,
      });

      expect(res.statusCode).toBe(200);
      const { limit, supporters } = res.json().data;
      expect(limit).toBe(10);
      expect(ctx.db.args.groupBy.take).toBe(10);
      expect(ctx.db.args.groupBy.orderBy).toEqual({ _sum: { amount: 'desc' } });
      expect(supporters[0]).toEqual({
        rank: 1,
        userId: 'user_2',
        name: 'Bob',
        totalAmount: 80,
        tipCount: 3,
      });
      expect(supporters[1].rank).toBe(2);
      await app.close();
    });

    it('accepts only the documented limits', async () => {
      const app = await buildApp(ctx.prisma);
      const ok = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/supporters?limit=50',
        headers: authHeader,
      });
      expect(ok.statusCode).toBe(200);
      expect(ctx.db.args.groupBy.take).toBe(50);

      const bad = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/supporters?limit=15',
        headers: authHeader,
      });
      expect(bad.statusCode).toBe(400);
      await app.close();
    });
  });

  describe('GET /api/v1/analytics/frequency', () => {
    it('computes average, min and max tips per day', async () => {
      ctx.db.findManyResult = [
        { createdAt: new Date() },
        { createdAt: new Date() },
        { createdAt: new Date(Date.now() - MS_PER_DAY) },
      ];

      const app = await buildApp(ctx.prisma);
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/frequency?days=2',
        headers: authHeader,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().data).toEqual({
        periodDays: 2,
        totalTips: 3,
        avgPerDay: 1.5,
        minPerDay: 1,
        maxPerDay: 2,
      });
      await app.close();
    });
  });
});

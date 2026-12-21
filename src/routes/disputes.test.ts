import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { disputesRoutes } from './disputes';
import { ErrorCodes } from '../utils/errors';

interface MockDispute {
  id: string;
  paymentId: string;
  creatorId: string | null;
  providerRef?: string | null;
  amount: number;
  currency: string;
  reason: string;
  reasonDetails?: string | null;
  status: 'reported' | 'investigating' | 'resolved' | 'dismissed';
  createdAt: Date;
  creator?: { id: string; username: string; displayName: string | null } | null;
}

function createInMemoryDisputesPrisma(
  disputes: MockDispute[] = [],
  users: Record<string, { id: string; role: string }> = {
    admin_1: { id: 'admin_1', role: 'admin' },
    user_1: { id: 'user_1', role: 'user' },
  }
) {
  const matchesWhere = (d: MockDispute, where: any = {}): boolean => {
    if (where.AND) return where.AND.every((part: any) => matchesWhere(d, part));
    if (where.OR) return where.OR.some((part: any) => matchesWhere(d, part));
    if (where.id?.lt !== undefined && !(d.id < where.id.lt)) return false;
    if (where.createdAt?.lt && !(d.createdAt < where.createdAt.lt)) return false;
    if (where.createdAt instanceof Date && d.createdAt.getTime() !== where.createdAt.getTime()) {
      return false;
    }
    if (where.creatorId !== undefined && d.creatorId !== where.creatorId) return false;
    if (where.reason !== undefined && d.reason !== where.reason) return false;
    if (where.status !== undefined && d.status !== where.status) return false;
    if (where.createdAt?.gte && d.createdAt < where.createdAt.gte) return false;
    if (where.createdAt?.lte && d.createdAt > where.createdAt.lte) return false;
    return true;
  };

  return {
    user: {
      findUnique: vi.fn().mockImplementation(async ({ where }: any) => users[where.id] ?? null),
    },
    dispute: {
      findMany: vi.fn().mockImplementation(async ({ where, orderBy, take, skip }: any = {}) => {
        let rows = disputes.filter((d) => matchesWhere(d, where));
        if (Array.isArray(orderBy)) {
          // Newest first, then id descending.
          rows = rows.sort(
            (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id)
          );
        } else if (orderBy?.createdAt === 'asc') {
          rows = rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        } else if (orderBy?.createdAt === 'desc') {
          rows = rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        }
        const start = skip ?? 0;
        const end = take !== undefined ? start + take : undefined;
        return rows.slice(start, end);
      }),
      count: vi.fn().mockImplementation(async ({ where }: any = {}) => {
        return disputes.filter((d) => matchesWhere(d, where)).length;
      }),
    },
  };
}

const sampleCreators = {
  c1: { id: 'creator_1', username: 'alice', displayName: 'Alice' },
  c2: { id: 'creator_2', username: 'bob', displayName: 'Bob' },
};

const sampleDisputes: MockDispute[] = [
  {
    id: 'dsp_1',
    paymentId: 'pay_1',
    creatorId: 'creator_1',
    amount: 50,
    currency: 'USD',
    reason: 'fraudulent',
    status: 'reported',
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    creator: sampleCreators.c1,
  },
  {
    id: 'dsp_2',
    paymentId: 'pay_2',
    creatorId: 'creator_1',
    amount: 75,
    currency: 'USD',
    reason: 'fraudulent',
    status: 'investigating',
    createdAt: new Date('2026-12-01T14:00:00.000Z'),
    creator: sampleCreators.c1,
  },
  {
    id: 'dsp_3',
    paymentId: 'pay_3',
    creatorId: 'creator_2',
    amount: 25,
    currency: 'USD',
    reason: 'duplicate',
    status: 'resolved',
    createdAt: new Date('2026-12-02T09:00:00.000Z'),
    creator: sampleCreators.c2,
  },
  {
    id: 'dsp_4',
    paymentId: 'pay_4',
    creatorId: 'creator_1',
    amount: 100,
    currency: 'USD',
    reason: 'unrecognized',
    status: 'dismissed',
    createdAt: new Date('2026-12-10T12:00:00.000Z'),
    creator: sampleCreators.c1,
  },
  {
    id: 'dsp_5',
    paymentId: 'pay_5',
    creatorId: null,
    amount: 30,
    currency: 'USD',
    reason: 'fraudulent',
    status: 'reported',
    createdAt: new Date('2026-12-10T16:00:00.000Z'),
    creator: null,
  },
];

describe('Payment disputes analytics & tracking (#255)', () => {
  it('enforces admin authentication on GET /api/admin/disputes/analytics', async () => {
    const prisma = createInMemoryDisputesPrisma(sampleDisputes);
    const app = Fastify();
    app.register(disputesRoutes(prisma as any));

    const unauth = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes/analytics',
    });
    expect(unauth.statusCode).toBe(401);

    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes/analytics',
      headers: { 'x-user-id': 'user_1' },
    });
    expect(forbidden.statusCode).toBe(403);

    await app.close();
  });

  it('validates date range and interval query parameters', async () => {
    const prisma = createInMemoryDisputesPrisma(sampleDisputes);
    const app = Fastify();
    app.register(disputesRoutes(prisma as any));

    const badFrom = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes/analytics?from=not-a-date',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(badFrom.statusCode).toBe(400);
    expect(badFrom.json().error.code).toBe(ErrorCodes.VALIDATION_ERROR);

    const badOrder = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes/analytics?from=2026-12-15T00:00:00Z&to=2026-12-01T00:00:00Z',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(badOrder.statusCode).toBe(400);

    const badInterval = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes/analytics?interval=hourly',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(badInterval.statusCode).toBe(400);

    await app.close();
  });

  it('returns zeroed analytics when no disputes match', async () => {
    const prisma = createInMemoryDisputesPrisma([]);
    const app = Fastify();
    app.register(disputesRoutes(prisma as any));

    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes/analytics',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.totalDisputes).toBe(0);
    expect(data.totalAmount).toBe(0);
    expect(data.byReason).toEqual([]);
    expect(data.byCreator).toEqual([]);
    expect(data.trends).toEqual([]);
    expect(data.systemicIssues.hasSystemicIssues).toBe(false);

    await app.close();
  });

  it('aggregates total disputes, byReason, byCreator, trends, and systemic issues', async () => {
    const prisma = createInMemoryDisputesPrisma(sampleDisputes);
    const app = Fastify();
    app.register(disputesRoutes(prisma as any));

    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes/analytics',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();

    expect(data.totalDisputes).toBe(5);
    expect(data.totalAmount).toBe(280);
    expect(data.openDisputes).toBe(3);
    expect(data.resolvedDisputes).toBe(2);

    expect(data.byReason[0]).toEqual({
      reason: 'fraudulent',
      count: 3,
      percentage: 60,
      totalAmount: 155,
    });
    expect(data.byReason).toHaveLength(3);

    expect(data.byCreator[0]).toEqual({
      creatorId: 'creator_1',
      username: 'alice',
      displayName: 'Alice',
      count: 3,
      percentage: 60,
      totalAmount: 225,
      topReason: 'fraudulent',
    });

    expect(data.trends).toEqual([
      {
        period: '2026-12-01',
        count: 2,
        totalAmount: 125,
        byReason: { fraudulent: 2 },
      },
      {
        period: '2026-12-02',
        count: 1,
        totalAmount: 25,
        byReason: { duplicate: 1 },
      },
      {
        period: '2026-12-10',
        count: 2,
        totalAmount: 130,
        byReason: { unrecognized: 1, fraudulent: 1 },
      },
    ]);

    expect(data.systemicIssues.hasSystemicIssues).toBe(true);
    expect(data.systemicIssues.dominantReasons.map((r: any) => r.reason)).toContain('fraudulent');
    expect(data.systemicIssues.creatorHotspots.map((c: any) => c.creatorId)).toContain('creator_1');
    expect(
      data.systemicIssues.alerts.some((a: any) => a.type === 'dominant_reason' && a.severity === 'critical')
    ).toBe(true);

    await app.close();
  });

  it('supports date range, creatorId, reason, and interval filtering', async () => {
    const prisma = createInMemoryDisputesPrisma(sampleDisputes);
    const app = Fastify();
    app.register(disputesRoutes(prisma as any));

    const filteredByDate = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes/analytics?from=2026-12-02T00:00:00.000Z&to=2026-12-11T00:00:00.000Z&interval=month',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(filteredByDate.statusCode).toBe(200);
    const dateData = filteredByDate.json().data;
    expect(dateData.totalDisputes).toBe(3);
    expect(dateData.trends).toEqual([
      {
        period: '2026-12',
        count: 3,
        totalAmount: 155,
        byReason: { duplicate: 1, unrecognized: 1, fraudulent: 1 },
      },
    ]);

    const filteredByCreator = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/disputes/analytics?creatorId=creator_2',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(filteredByCreator.statusCode).toBe(200);
    const creatorData = filteredByCreator.json().data;
    expect(creatorData.totalDisputes).toBe(1);
    expect(creatorData.byCreator).toHaveLength(1);
    expect(creatorData.byCreator[0].creatorId).toBe('creator_2');

    await app.close();
  });

  it('detects a recent dispute spike in systemic issues', async () => {
    const spikeDisputes: MockDispute[] = [
      {
        id: 's1',
        paymentId: 'p1',
        creatorId: 'creator_2',
        amount: 10,
        currency: 'USD',
        reason: 'general',
        status: 'reported',
        createdAt: new Date('2026-12-01T10:00:00Z'),
        creator: sampleCreators.c2,
      },
      {
        id: 's2',
        paymentId: 'p2',
        creatorId: 'creator_2',
        amount: 10,
        currency: 'USD',
        reason: 'general',
        status: 'reported',
        createdAt: new Date('2026-12-02T10:00:00Z'),
        creator: sampleCreators.c2,
      },
      {
        id: 's3',
        paymentId: 'p3',
        creatorId: 'creator_2',
        amount: 10,
        currency: 'USD',
        reason: 'duplicate',
        status: 'reported',
        createdAt: new Date('2026-12-03T10:00:00Z'),
        creator: sampleCreators.c2,
      },
      {
        id: 's4',
        paymentId: 'p4',
        creatorId: 'creator_2',
        amount: 10,
        currency: 'USD',
        reason: 'duplicate',
        status: 'reported',
        createdAt: new Date('2026-12-03T11:00:00Z'),
        creator: sampleCreators.c2,
      },
      {
        id: 's5',
        paymentId: 'p5',
        creatorId: 'creator_2',
        amount: 10,
        currency: 'USD',
        reason: 'unrecognized',
        status: 'reported',
        createdAt: new Date('2026-12-03T12:00:00Z'),
        creator: sampleCreators.c2,
      },
    ];
    const prisma = createInMemoryDisputesPrisma(spikeDisputes);
    const app = Fastify();
    app.register(disputesRoutes(prisma as any));

    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes/analytics',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(res.statusCode).toBe(200);
    const { systemicIssues } = res.json().data;
    expect(systemicIssues.recentSpike).toEqual({
      detected: true,
      latestPeriod: '2026-12-03',
      latestCount: 3,
      baselineAverage: 1,
    });
    expect(systemicIssues.alerts.some((a: any) => a.type === 'dispute_spike')).toBe(true);

    await app.close();
  });

  it('allows admins to query disputes by reason, creator, status, and date range', async () => {
    const prisma = createInMemoryDisputesPrisma(sampleDisputes);
    const app = Fastify();
    app.register(disputesRoutes(prisma as any));

    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes?reason=fraudulent&creatorId=creator_1',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.total).toBe(2);
    expect(data.disputes.map((d: any) => d.id)).toEqual(['dsp_2', 'dsp_1']);

    const badStatus = await app.inject({
      method: 'GET',
      url: '/api/admin/disputes?status=bogus',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(badStatus.statusCode).toBe(400);

    await app.close();
  });
});

describe('GET /api/v1/admin/disputes keyset pagination (#404)', () => {
  const at = (day: number) => new Date(Date.UTC(2026, 11, day));
  const row = (id: string, day: number, reason = 'fraudulent'): MockDispute => ({
    id,
    paymentId: `pay_${id}`,
    creatorId: 'creator_1',
    amount: 10,
    currency: 'USD',
    reason,
    status: 'reported',
    createdAt: at(day),
  });

  async function setup() {
    // Two pairs share a timestamp, so the id tie-break matters at page edges.
    const rows = [row('a', 1), row('b', 2), row('c', 2), row('d', 3), row('e', 3, 'duplicate')];
    const app = Fastify();
    await app.register(disputesRoutes(createInMemoryDisputesPrisma(rows) as any));
    const get = (query: string) =>
      app.inject({
        method: 'GET',
        url: `/api/v1/admin/disputes?${query}`,
        headers: { 'x-user-id': 'admin_1' },
      });
    return { app, get, rows };
  }

  async function walk(get: (query: string) => Promise<any>, filter = '') {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await get(`limit=2${filter}${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.statusCode).toBe(200);
      const { data } = res.json();
      seen.push(...data.disputes.map((d: MockDispute) => d.id));
      cursor = data.nextCursor;
    } while (cursor);
    return seen;
  }

  it('visits every row once, newest first', async () => {
    const { app, get } = await setup();
    expect(await walk(get)).toEqual(['e', 'd', 'c', 'b', 'a']);
    await app.close();
  });

  it('keeps filters and the total across pages', async () => {
    const { app, get } = await setup();
    expect(await walk(get, '&reason=fraudulent')).toEqual(['d', 'c', 'b', 'a']);
    const first = (await get('limit=2&reason=fraudulent')).json().data;
    const next = (await get(`limit=2&reason=fraudulent&cursor=${first.nextCursor}`)).json().data;
    expect(next.total).toBe(4);
    await app.close();
  });

  it('is not shifted by rows added after the first page', async () => {
    const { app, get, rows } = await setup();
    const first = (await get('limit=2')).json().data;
    rows.push(row('f', 9));
    const next = (await get(`limit=2&cursor=${first.nextCursor}`)).json().data;
    expect(next.disputes.map((d: MockDispute) => d.id)).toEqual(['c', 'b']);
    await app.close();
  });

  it('rejects bad cursors and cursor combined with offset', async () => {
    const { app, get } = await setup();
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const bad of [
      'not-a-cursor',
      encode({ id: 'a' }),
      encode({ id: { not: null }, values: { createdAt: at(1).toISOString() } }),
      encode({ id: 'a', values: { createdAt: 'yesterday' } }),
    ]) {
      expect((await get(`cursor=${bad}`)).statusCode).toBe(400);
    }
    const first = (await get('limit=2')).json().data;
    expect((await get(`offset=2&cursor=${first.nextCursor}`)).statusCode).toBe(400);
    await app.close();
  });

  it('still supports offset for existing clients', async () => {
    const { app, get } = await setup();
    const data = (await get('limit=2&offset=2')).json().data;
    expect(data.disputes.map((d: MockDispute) => d.id)).toEqual(['c', 'b']);
    await app.close();
  });
});

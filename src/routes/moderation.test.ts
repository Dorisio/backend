import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { moderationRoutes } from './moderation';

type Row = Record<string, any>;

// Minimal in-memory Prisma stand-in for the exact queries the routes issue.
function createPrisma() {
  const db = {
    users: [
      { id: 'admin', role: 'admin' },
      { id: 'reporter', role: 'fan' },
      { id: 'other', role: 'fan' },
    ] as Row[],
    reports: [] as Row[],
    appeals: [] as Row[],
    actions: [] as Row[],
  };
  let seq = 0;

  const matches = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([key, cond]) =>
      cond && typeof cond === 'object' && 'in' in cond ? cond.in.includes(row[key]) : row[key] === cond,
    );

  const withReport = (appeal: Row | undefined, include?: Row) =>
    appeal && include?.report ? { ...appeal, report: db.reports.find((r) => r.id === appeal.reportId) } : appeal;

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => db.users.find((u) => u.id === where.id) ?? null,
    },
    report: {
      findUnique: async ({ where }: any) => db.reports.find((r) => r.id === where.id) ?? null,
      count: async ({ where }: any) => db.reports.filter((r) => matches(r, where)).length,
      findMany: async ({ where, skip = 0, take }: any) =>
        db.reports
          .filter((r) => matches(r, where))
          .sort((a, b) => b.priorityRank - a.priorityRank || a.createdAt - b.createdAt)
          .slice(skip, skip + take)
          .map((r) => ({ ...r, _count: { appeals: db.appeals.filter((a) => a.reportId === r.id).length } })),
      updateMany: async ({ where, data }: any) => {
        const rows = db.reports.filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
      update: async ({ where, data }: any) => Object.assign(db.reports.find((r) => r.id === where.id), data),
    },
    reportAppeal: {
      findFirst: async ({ where }: any) => db.appeals.find((a) => matches(a, where)) ?? null,
      findUnique: async ({ where, include }: any) =>
        withReport(db.appeals.find((a) => a.id === where.id), include) ?? null,
      count: async ({ where }: any) => db.appeals.filter((a) => matches(a, where)).length,
      findMany: async ({ where, skip = 0, take, include }: any) =>
        db.appeals.filter((a) => matches(a, where)).slice(skip, skip + take).map((a) => withReport(a, include)),
      create: async ({ data }: any) => {
        const row = { id: randomUUID(), notes: null, reviewedBy: null, reviewedAt: null, ...data };
        db.appeals.push(row);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = db.appeals.filter((a) => matches(a, where));
        rows.forEach((a) => Object.assign(a, data));
        return { count: rows.length };
      },
    },
    moderationAction: {
      create: async ({ data }: any) => {
        db.actions.push(data);
        return data;
      },
    },
    $transaction: async (fn: (tx: any) => Promise<unknown>) => fn(prisma),
  };

  const addReport = (overrides: Row = {}) => {
    const row = {
      id: randomUUID(),
      reporterId: 'reporter',
      targetType: 'tip',
      targetId: 'tip_1',
      reportType: 'spam',
      reason: 'spam',
      status: 'reported',
      decision: 'none',
      priority: 'normal',
      priorityRank: 2,
      resolution: null,
      resolvedBy: null,
      resolvedAt: null,
      assignedTo: null,
      createdAt: ++seq,
      ...overrides,
    };
    db.reports.push(row);
    return row;
  };

  return { prisma, db, addReport };
}

let ctx: ReturnType<typeof createPrisma>;

async function build() {
  const app = Fastify();
  await app.register(moderationRoutes(ctx.prisma));
  return app;
}

const as = (userId: string) => ({ 'x-user-id': userId });

beforeEach(() => {
  ctx = createPrisma();
});

describe('GET /api/v1/moderation/reports', () => {
  it('lists open reports most urgent first, then oldest first', async () => {
    const low = ctx.addReport({ priority: 'low', priorityRank: 1 });
    const urgentOld = ctx.addReport({ priority: 'urgent', priorityRank: 4 });
    const urgentNew = ctx.addReport({ priority: 'urgent', priorityRank: 4 });
    ctx.addReport({ status: 'resolved', priorityRank: 4 });

    const res = await (await build()).inject({ url: '/api/v1/moderation/reports', headers: as('admin') });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.reports.map((r: Row) => r.id)).toEqual([urgentOld.id, urgentNew.id, low.id]);
    expect(res.json().data.pagination.total).toBe(3);
  });

  it('requires an authenticated admin', async () => {
    const app = await build();
    expect((await app.inject('/api/v1/moderation/reports')).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/v1/moderation/reports', headers: as('reporter') })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/v1/moderation/reports', headers: as('ghost') })).statusCode).toBe(401);
  });

  it('rejects a closed status filter and bad paging', async () => {
    const app = await build();
    const bad = ['status=resolved', 'pageSize=0', 'pageSize=101', 'page=0'];
    for (const q of bad) {
      const res = await app.inject({ url: `/api/v1/moderation/reports?${q}`, headers: as('admin') });
      expect(res.statusCode).toBe(400);
    }
  });
});

describe('report lifecycle', () => {
  it('moves reported → investigating → resolved and records each step', async () => {
    const report = ctx.addReport();
    const app = await build();

    const review = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/reports/${report.id}/review`,
      headers: as('admin'),
    });
    expect(review.statusCode).toBe(200);
    expect(review.json().data).toMatchObject({ status: 'investigating', assignedTo: 'admin' });

    const resolve = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/reports/${report.id}/resolve`,
      headers: as('admin'),
      payload: { decision: 'approve', resolution: 'Content removed' },
    });
    expect(resolve.statusCode).toBe(200);
    expect(resolve.json().data).toMatchObject({
      status: 'resolved',
      decision: 'approved',
      resolution: 'Content removed',
      resolvedBy: 'admin',
    });
    expect(ctx.db.actions.map((a) => a.action)).toEqual(['report.claimed', 'report.resolved']);
  });

  it('rejecting a report dismisses it with a denied decision', async () => {
    const report = ctx.addReport();
    const res = await (await build()).inject({
      method: 'POST',
      url: `/api/v1/moderation/reports/${report.id}/resolve`,
      headers: as('admin'),
      payload: { decision: 'reject' },
    });
    expect(res.json().data).toMatchObject({ status: 'dismissed', decision: 'denied' });
    expect(ctx.db.actions[0].action).toBe('report.dismissed');
  });

  it('refuses to resolve an already closed report or claim a non-new one', async () => {
    const closed = ctx.addReport({ status: 'resolved', decision: 'approved' });
    const app = await build();

    const resolve = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/reports/${closed.id}/resolve`,
      headers: as('admin'),
      payload: { decision: 'reject' },
    });
    const review = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/reports/${closed.id}/review`,
      headers: as('admin'),
    });

    expect(resolve.statusCode).toBe(409);
    expect(review.statusCode).toBe(409);
    expect(closed.decision).toBe('approved');
  });

  it('validates the decision and returns 404 for unknown reports', async () => {
    const report = ctx.addReport();
    const app = await build();
    const bad = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/reports/${report.id}/resolve`,
      headers: as('admin'),
      payload: { decision: 'maybe' },
    });
    const missing = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/reports/${randomUUID()}/resolve`,
      headers: as('admin'),
      payload: { decision: 'approve' },
    });
    expect(bad.statusCode).toBe(400);
    expect(missing.statusCode).toBe(404);
  });

  it('rejects malformed report and appeal IDs with 400 before the handler runs', async () => {
    const app = await build();

    const review = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/reports/not-a-uuid/review',
    });
    expect(review.statusCode).toBe(400);
    expect(review.json()).toMatchObject({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Invalid id format' },
    });

    const appeal = await app.inject({
      method: 'POST',
      url: '/api/v1/reports/nope/appeals',
      headers: as('reporter'),
      payload: { message: 'Please look again' },
    });
    expect(appeal.statusCode).toBe(400);

    const resolveAppeal = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/appeals/nope/resolve',
      headers: as('admin'),
      payload: { decision: 'accept' },
    });
    expect(resolveAppeal.statusCode).toBe(400);
  });
});

describe('appeal workflow', () => {
  const fileAppeal = (app: any, reportId: string, user = 'reporter', message = 'Please look again') =>
    app.inject({
      method: 'POST',
      url: `/api/v1/reports/${reportId}/appeals`,
      headers: as(user),
      payload: { message },
    });

  it('lets the reporter appeal a closed report once', async () => {
    const report = ctx.addReport({ status: 'dismissed', decision: 'denied' });
    const app = await build();

    const first = await fileAppeal(app, report.id);
    const second = await fileAppeal(app, report.id);

    expect(first.statusCode).toBe(201);
    expect(first.json().data).toMatchObject({ status: 'pending', appellantId: 'reporter' });
    expect(second.statusCode).toBe(409);
    expect(ctx.db.actions.map((a) => a.action)).toEqual(['appeal.filed']);
  });

  it('rejects appeals from non-reporters, on open reports, or without a message', async () => {
    const closed = ctx.addReport({ status: 'dismissed', decision: 'denied' });
    const open = ctx.addReport();
    const app = await build();

    expect((await fileAppeal(app, closed.id, 'other')).statusCode).toBe(403);
    expect((await fileAppeal(app, open.id)).statusCode).toBe(409);
    expect((await fileAppeal(app, closed.id, 'reporter', '   ')).statusCode).toBe(400);
    expect(ctx.db.appeals).toHaveLength(0);
  });

  it('accepting an appeal re-opens the report for review', async () => {
    const report = ctx.addReport({ status: 'dismissed', decision: 'denied', resolvedBy: 'admin', resolvedAt: new Date() });
    const app = await build();
    const appealId = (await fileAppeal(app, report.id)).json().data.id;

    const queue = await app.inject({ url: '/api/v1/moderation/appeals', headers: as('admin') });
    expect(queue.json().data.appeals.map((a: Row) => a.id)).toEqual([appealId]);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/appeals/${appealId}/resolve`,
      headers: as('admin'),
      payload: { decision: 'accept', notes: 'Fair point' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: 'accepted', reviewedBy: 'admin', notes: 'Fair point' });
    expect(report).toMatchObject({ status: 'investigating', decision: 'none', resolvedBy: null });
    expect(ctx.db.actions[ctx.db.actions.length - 1]).toMatchObject({ action: 'appeal.resolved' });
  });

  it('rejecting an appeal leaves the report closed and cannot be decided twice', async () => {
    const report = ctx.addReport({ status: 'resolved', decision: 'approved' });
    const app = await build();
    const appealId = (await fileAppeal(app, report.id)).json().data.id;

    const resolve = (decision: string) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/moderation/appeals/${appealId}/resolve`,
        headers: as('admin'),
        payload: { decision },
      });

    expect((await resolve('reject')).json().data.status).toBe('rejected');
    expect((await resolve('accept')).statusCode).toBe(409);
    expect(report).toMatchObject({ status: 'resolved', decision: 'approved' });
  });

  it('only admins can decide appeals', async () => {
    const report = ctx.addReport({ status: 'resolved', decision: 'approved' });
    const app = await build();
    const appealId = (await fileAppeal(app, report.id)).json().data.id;

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/appeals/${appealId}/resolve`,
      headers: as('reporter'),
      payload: { decision: 'accept' },
    });
    expect(res.statusCode).toBe(403);
  });
});

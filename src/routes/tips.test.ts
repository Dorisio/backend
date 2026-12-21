import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tipsRoutes } from './tips';
import { idempotencyHook } from './platform';

type Row = Record<string, any>;

function createPrisma() {
  const db = {
    users: [{ id: 'fan_1', role: 'fan' }] as Row[],
    creators: [{ id: 'creator_1', userId: 'user_creator_1' }] as Row[],
    freezes: [] as Row[],
    wallets: [{ id: 'wallet_1', userId: 'user_creator_1', verified: true }] as Row[],
    assets: [
      { id: 'asset_usdc', code: 'USDC', issuer: 'GISSUER', decimals: 7, enabled: true },
    ] as Row[],
    tips: [] as Row[],
    tipFindManyResult: [] as Row[],
    lastTipFindManyArgs: null as any,
  };
  let seq = 0;

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => db.users.find((u) => u.id === where.id) ?? null,
    },
    creator: {
      findUnique: async ({ where }: any) => db.creators.find((c) => c.id === where.id) ?? null,
    },
    accountFreeze: {
      findFirst: async ({ where }: any) => {
        const now = where.OR[1].expiresAt.gt as Date;
        return (
          db.freezes.find(
            (f) =>
              f.creatorId === where.creatorId &&
              f.resolved === where.resolved &&
              (f.expiresAt === null || f.expiresAt > now),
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
          throw Object.assign(new Error('duplicate idempotency key'), { code: 'P2002' });
        }
        const row = { id: `tip_${++seq}`, ...data };
        db.tips.push(row);
        return row;
      },
      findUnique: async ({ where }: any) => {
        if (where.id !== undefined) return db.tips.find((t) => t.id === where.id) ?? null;
        return db.tips.find((t) => t.idempotencyKey === where.idempotencyKey) ?? null;
      },
      update: async ({ where, data }: any) => {
        const row = db.tips.find((t) => t.id === where.id);
        Object.assign(row, data);
        return row;
      },
      findMany: async (args: any) => {
        db.lastTipFindManyArgs = args;
        const take = typeof args.take === 'number' ? args.take : db.tipFindManyResult.length;
        return db.tipFindManyResult.slice(0, take);
      },
    },
  };

  return { db, prisma };
}

async function buildApp(prisma: any, enqueue: any, withIdempotencyHook = false) {
  const app = Fastify();
  if (withIdempotencyHook) app.addHook('preHandler', idempotencyHook(prisma));
  await app.register(tipsRoutes(prisma, { enqueue }));
  await app.ready();
  return app;
}

const validBody = { creatorId: 'creator_1', amount: 25, assetCode: 'USDC', message: 'nice work' };

describe('POST /api/v1/tips', () => {
  let ctx: ReturnType<typeof createPrisma>;
  let enqueue: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    ctx = createPrisma();
    enqueue = vi.fn().mockResolvedValue(undefined);
  });

  it('requires an authenticated caller', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({ method: 'POST', url: '/api/v1/tips', payload: validBody });

    expect(res.statusCode).toBe(401);
    expect(ctx.db.tips).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
    await app.close();
  });

  it('rejects invalid input', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    for (const bad of [
      { ...validBody, amount: 0 },
      { ...validBody, amount: -5 },
      { ...validBody, amount: 1_000_001 },
      { ...validBody, creatorId: '' },
      { creatorId: 'creator_1' },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tips',
        headers: { 'x-user-id': 'fan_1' },
        payload: bad,
      });
      expect(res.statusCode).toBe(400);
    }
    expect(ctx.db.tips).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
    await app.close();
  });

  it('returns 404 for an unknown creator', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'fan_1' },
      payload: { ...validBody, creatorId: 'creator_missing' },
    });
    expect(res.statusCode).toBe(404);
    expect(ctx.db.tips).toHaveLength(0);
    await app.close();
  });

  it('rejects a frozen creator but allows an expired freeze', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    ctx.db.freezes.push({ creatorId: 'creator_1', resolved: false, expiresAt: null });

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'fan_1' },
      payload: validBody,
    });
    expect(blocked.statusCode).toBe(403);
    expect(ctx.db.tips).toHaveLength(0);

    ctx.db.freezes[0].expiresAt = new Date(Date.now() - 60_000);
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'fan_1' },
      payload: validBody,
    });
    expect(allowed.statusCode).toBe(201);
    await app.close();
  });

  it('rejects a creator without a verified wallet', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    ctx.db.wallets[0].verified = false;
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'fan_1' },
      payload: validBody,
    });
    expect(res.statusCode).toBe(403);
    expect(ctx.db.tips).toHaveLength(0);
    await app.close();
  });

  it('rejects an unknown or disabled asset', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'fan_1' },
      payload: { ...validBody, assetCode: 'NOPE' },
    });
    expect(res.statusCode).toBe(400);

    ctx.db.assets[0].enabled = false;
    const disabled = await app.inject({
      method: 'POST',
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'fan_1' },
      payload: validBody,
    });
    expect(disabled.statusCode).toBe(400);
    expect(ctx.db.tips).toHaveLength(0);
    await app.close();
  });

  it('creates a pending tip and queues the Stellar submission job', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'fan_1' },
      payload: validBody,
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      fromUserId: 'fan_1',
      creatorId: 'creator_1',
      amount: 25,
      assetCode: 'USDC',
      assetId: 'asset_usdc',
      assetDecimals: 7,
      message: 'nice work',
      status: 'pending',
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({
      tipId: body.data.id,
      fromUserId: 'fan_1',
      creatorId: 'creator_1',
      amount: 25,
      assetCode: 'USDC',
      assetIssuer: 'GISSUER',
      assetDecimals: 7,
    });
    await app.close();
  });

  it('replays the original tip for a repeated idempotency key', async () => {
    const app = await buildApp(ctx.prisma, enqueue, true);
    const headers = { 'x-user-id': 'fan_1', 'x-idempotency-key': 'idem-key-1' };

    const first = await app.inject({ method: 'POST', url: '/api/v1/tips', headers, payload: validBody });
    const second = await app.inject({ method: 'POST', url: '/api/v1/tips', headers, payload: validBody });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json().data.id).toBe(first.json().data.id);
    expect(ctx.db.tips).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('returns the existing tip when a concurrent duplicate loses the unique race', async () => {
    ctx.db.tips.push({ id: 'tip_existing', idempotencyKey: 'race-key', status: 'pending' });
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'fan_1' },
      payload: { ...validBody, idempotencyKey: 'race-key' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).toBe('tip_existing');
    expect(enqueue).not.toHaveBeenCalled();
    await app.close();
  });

  it('marks the tip failed and returns 503 when the queue is unavailable', async () => {
    enqueue.mockRejectedValueOnce(new Error('redis down'));
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'fan_1' },
      payload: validBody,
    });
    expect(res.statusCode).toBe(503);
    expect(ctx.db.tips).toHaveLength(1);
    expect(ctx.db.tips[0].status).toBe('failed');
    await app.close();
  });
});

describe('GET /api/v1/tips', () => {
  let ctx: ReturnType<typeof createPrisma>;
  const enqueue = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    ctx = createPrisma();
    enqueue.mockClear();
  });

  it('requires an authenticated caller', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({ method: 'GET', url: '/api/v1/tips' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('rejects an invalid amount or date range', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    const headers = { 'x-user-id': 'fan_1' };
    for (const url of [
      '/api/v1/tips?minAmount=50&maxAmount=10',
      '/api/v1/tips?startDate=2026-02-01&endDate=2026-01-01',
      '/api/v1/tips?status=not_a_status',
    ]) {
      const res = await app.inject({ method: 'GET', url, headers });
      expect(res.statusCode).toBe(400);
    }
    expect(ctx.db.lastTipFindManyArgs).toBeNull();
    await app.close();
  });

  it('applies filters scoped to the caller and orders newest first', async () => {
    ctx.db.tipFindManyResult = [
      { id: 'tip_2', createdAt: new Date('2026-01-02T00:00:00Z'), status: 'confirmed', amount: 40 },
    ];
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tips?status=confirmed&minAmount=10&maxAmount=100&startDate=2026-01-01&endDate=2026-02-01',
      headers: { 'x-user-id': 'fan_1' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data.items).toHaveLength(1);
    expect(body.data.hasMore).toBe(false);
    expect(body.data.nextCursor).toBeNull();

    const where = ctx.db.lastTipFindManyArgs.where;
    expect(where.fromUserId).toBe('fan_1');
    expect(where.status).toBe('confirmed');
    expect(where.amount).toEqual({ gte: 10, lte: 100 });
    expect(where.createdAt.gte).toBeInstanceOf(Date);
    expect(where.createdAt.lte).toBeInstanceOf(Date);
    expect(ctx.db.lastTipFindManyArgs.orderBy).toEqual([
      { createdAt: 'desc' },
      { id: 'desc' },
    ]);
    await app.close();
  });

  it('paginates with a keyset cursor on (createdAt, id)', async () => {
    ctx.db.tipFindManyResult = [
      { id: 'tip_3', createdAt: new Date('2026-01-03T00:00:00Z'), status: 'pending', amount: 30 },
      { id: 'tip_2', createdAt: new Date('2026-01-02T00:00:00Z'), status: 'pending', amount: 20 },
    ];
    const app = await buildApp(ctx.prisma, enqueue);
    const headers = { 'x-user-id': 'fan_1' };

    const first = await app.inject({ method: 'GET', url: '/api/v1/tips?limit=1', headers });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json();
    expect(firstBody.data.items).toHaveLength(1);
    expect(firstBody.data.hasMore).toBe(true);
    expect(firstBody.data.nextCursor).toBeTruthy();
    expect(ctx.db.lastTipFindManyArgs.take).toBe(2);

    const second = await app.inject({
      method: 'GET',
      url: `/api/v1/tips?limit=1&cursor=${encodeURIComponent(firstBody.data.nextCursor)}`,
      headers,
    });
    expect(second.statusCode).toBe(200);
    expect(ctx.db.lastTipFindManyArgs.where.OR).toEqual([
      { createdAt: { lt: expect.any(Date) } },
      { createdAt: expect.any(Date), id: { lt: 'tip_3' } },
    ]);
    await app.close();
  });

  it('rejects a malformed cursor', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tips?cursor=not-a-cursor',
      headers: { 'x-user-id': 'fan_1' },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe('GET /api/v1/creators/:id/tips', () => {
  let ctx: ReturnType<typeof createPrisma>;
  const enqueue = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    ctx = createPrisma();
    enqueue.mockClear();
  });

  it('returns 404 for an unknown creator', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({ method: 'GET', url: '/api/v1/creators/missing/tips' });
    expect(res.statusCode).toBe(404);
    expect(ctx.db.lastTipFindManyArgs).toBeNull();
    await app.close();
  });

  it('lists only the creator visible tips', async () => {
    ctx.db.tipFindManyResult = [
      { id: 'tip_9', createdAt: new Date('2026-01-05T00:00:00Z'), status: 'confirmed', amount: 5 },
    ];
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/creators/creator_1/tips?status=confirmed',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0].id).toBe('tip_9');
    expect(ctx.db.lastTipFindManyArgs.where).toMatchObject({
      creatorId: 'creator_1',
      moderationState: 'visible',
      status: 'confirmed',
    });
    await app.close();
  });
});

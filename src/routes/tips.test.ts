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
    },
  };

  // Like Prisma's array form: all writes succeed or none are kept.
  prisma.$transaction = async (operations: Promise<unknown>[]) => {
    const results = await Promise.allSettled(operations);
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    const written = results.map((r) => (r.status === 'fulfilled' ? r.value : undefined));
    if (failed) {
      db.tips = db.tips.filter((tip) => !written.includes(tip));
      throw failed.reason;
    }
    return written;
  };

  return { db, prisma };
}

async function buildApp(prisma: any, enqueue: any, withIdempotencyHook = false) {
  const app = Fastify();
  if (withIdempotencyHook) app.addHook('preHandler', idempotencyHook(prisma));
  await app.register(
    tipsRoutes(prisma, {
      enqueue,
      feeEstimator: async () => 0.00001,
    })
  );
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

  it('previews the fee without creating a tip', async () => {
    const app = await buildApp(ctx.prisma, enqueue);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tips/preview',
      headers: { 'x-user-id': 'fan_1' },
      payload: validBody,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({
      amount: 25,
      assetCode: 'USDC',
      fee: 0.00001,
      totalAmount: 25.00001,
    });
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
      fee: 0.00001,
      totalAmount: 25.00001,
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
      requestId: expect.any(String),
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

describe('POST /api/v1/tips/batch', () => {
  let ctx: ReturnType<typeof createPrisma>;
  let enqueue: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    ctx = createPrisma();
    enqueue = vi.fn().mockResolvedValue(undefined);
  });

  async function post(tips: unknown, headers: Record<string, string> = { 'x-user-id': 'fan_1' }) {
    const app = await buildApp(ctx.prisma, enqueue, true);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tips/batch',
      headers,
      payload: { tips },
    });
    await app.close();
    return res;
  }

  it('creates and queues 50 tips', async () => {
    const res = await post(Array.from({ length: 50 }, () => validBody));
    expect(res.statusCode).toBe(201);
    expect(res.json().data.tips).toHaveLength(50);
    expect(res.json().data.queueFailures).toEqual([]);
    expect(ctx.db.tips).toHaveLength(50);
    expect(enqueue).toHaveBeenCalledTimes(50);
  });

  it('requires an authenticated caller', async () => {
    const res = await post([validBody], {});
    expect(res.statusCode).toBe(401);
    expect(ctx.db.tips).toHaveLength(0);
  });

  it('accepts 1 to 100 tips only', async () => {
    expect((await post([])).statusCode).toBe(400);
    expect((await post(Array.from({ length: 101 }, () => validBody))).statusCode).toBe(400);
    expect(ctx.db.tips).toHaveLength(0);
  });

  it('creates nothing and reports each invalid entry', async () => {
    const res = await post([
      validBody,
      { ...validBody, amount: -1 },
      { ...validBody, creatorId: 'creator_missing' },
      { ...validBody, assetCode: 'NOPE' },
    ]);
    expect(res.statusCode).toBe(400);
    const body = JSON.stringify(res.json());
    expect(body).toContain('Creator not found');
    expect(body).toContain('Asset is not supported');
    expect(body).toContain('amount');
    expect(ctx.db.tips).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects a repeated or already used idempotency key without creating anything', async () => {
    const keyed = { ...validBody, idempotencyKey: 'k1' };
    expect((await post([keyed, keyed])).statusCode).toBe(400);
    expect((await post([keyed])).statusCode).toBe(201);
    const reused = await post([validBody, keyed]);
    expect(reused.statusCode).toBe(409);
    expect(ctx.db.tips).toHaveLength(1);
  });

  it('is not replayed as a single tip by the idempotency header', async () => {
    ctx.db.tips.push({ id: 'old', idempotencyKey: 'header-key' });
    const res = await post([validBody], { 'x-user-id': 'fan_1', 'x-idempotency-key': 'header-key' });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.tips).toHaveLength(1);
  });

  it('marks tips that cannot be queued as failed', async () => {
    enqueue.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('redis down'));
    const partial = await post([validBody, validBody]);
    expect(partial.statusCode).toBe(201);
    expect(partial.json().data.queueFailures).toEqual([{ index: 1, tipId: 'tip_2' }]);
    expect(ctx.db.tips.map((t) => t.status)).toEqual(['pending', 'failed']);

    enqueue.mockRejectedValue(new Error('redis down'));
    expect((await post([validBody])).statusCode).toBe(503);
  });
});

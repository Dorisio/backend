import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollStellarConfirmations, TIP_CONFIRMED_EVENT } from '../../lib/stellar/confirmation-poller';
import { tipsRoutes } from '../../routes/tips';
import { buildApp, createTestDb } from './helpers';

function seedTipWorld(db: any) {
  db.users.push(
    { id: 'fan_1', email: 'fan@example.com', role: 'fan', authVersion: 0 },
    { id: 'creator_user_1', email: 'creator@example.com', role: 'creator', authVersion: 0 }
  );
  db.creators.push({
    id: 'creator_1',
    userId: 'creator_user_1',
    username: 'ada',
    displayName: 'Ada',
    verified: true,
    isPublic: true,
    totalEarnings: 0,
    pendingBalance: 0,
  });
  db.wallets.push({ id: 'wallet_1', userId: 'creator_user_1', verified: true });
  db.webhooks.push({
    id: 'wh_1',
    creatorId: 'creator_1',
    url: 'https://example.com/hook',
    events: [TIP_CONFIRMED_EVENT],
    secret: 'whsec',
    active: true,
  });
}

const successfulHorizon = {
  transactions: () => ({
    transaction: () => ({
      call: async () => ({ successful: true, ledger_attr: 424_242 }),
    }),
  }),
};

describe('integration: tip creation and confirmation', () => {
  let app: any;
  let ctx: ReturnType<typeof createTestDb>;
  let enqueue: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    ctx = createTestDb();
    seedTipWorld(ctx.db);
    enqueue = vi.fn().mockResolvedValue(undefined);
    app = await buildApp(tipsRoutes(ctx.prisma, { enqueue }));
  });

  afterEach(async () => {
    await app.close();
  });

  const createTip = (payload: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/tips',
      headers: { 'x-user-id': 'fan_1', ...headers },
      payload: { creatorId: 'creator_1', amount: 25, assetCode: 'USDC', message: 'nice work', ...payload },
    });

  it('creates a pending tip, queues the Stellar job, and confirms it through the poller', async () => {
    const res = await createTip();
    expect(res.statusCode).toBe(201);

    const tip = ctx.db.tips[0];
    expect(tip).toMatchObject({ status: 'pending', amount: 25, fromUserId: 'fan_1', creatorId: 'creator_1' });

    // The submission job carries the originating request id for log tracing.
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0]).toMatchObject({ tipId: tip.id, requestId: expect.any(String) });

    // Simulate the worker's submission, then sweep confirmations via Horizon.
    tip.status = 'processing';
    tip.transactionHash = 'hash_abc';

    const summary = await pollStellarConfirmations({ prisma: ctx.prisma, horizon: successfulHorizon as any });

    expect(summary).toEqual({ confirmed: 1, failed: 0, pending: 0 });
    expect(ctx.db.tips[0]).toMatchObject({ status: 'confirmed', transactionHash: 'hash_abc' });
    // Confirmation queues a delivery event for the creator's webhook.
    expect(ctx.db.webhookEvents).toHaveLength(1);
    expect(ctx.db.webhookEvents[0]).toMatchObject({ webhookId: 'wh_1', eventType: TIP_CONFIRMED_EVENT });
    expect(JSON.parse(ctx.db.webhookEvents[0].payload)).toMatchObject({ tipId: tip.id, ledger: 424_242 });
  });

  it('rejects tips to a frozen creator', async () => {
    ctx.db.freezes.push({ creatorId: 'creator_1', resolved: false, expiresAt: null });

    const res = await createTip();
    expect(res.statusCode).toBe(403);
    expect(ctx.db.tips).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects tips when the caller is not authenticated', async () => {
    const res = await createTip({}, { 'x-user-id': '' });
    expect(res.statusCode).toBe(401);
    expect(ctx.db.tips).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { creatorOperationsRoutes } from '../../routes/creator-operations';
import { webhookRoutes } from '../../routes/webhooks-incoming';
import { computeHmacSha256 } from '../../lib/hmac';
import { buildApp, createTestDb } from './helpers';

const HOOK_URL = 'https://example.com/hooks/dorisio';

describe('integration: webhook registration and delivery', () => {
  let app: any;
  let ctx: ReturnType<typeof createTestDb>;

  beforeEach(async () => {
    ctx = createTestDb();
    ctx.db.users.push({ id: 'creator_user_1', email: 'c@example.com', role: 'creator', authVersion: 0 });
    ctx.db.creators.push({
      id: 'creator_1',
      userId: 'creator_user_1',
      username: 'ada',
      displayName: 'Ada',
      verified: true,
      isPublic: true,
      totalEarnings: 0,
      pendingBalance: 0,
    });
    app = await buildApp(creatorOperationsRoutes(ctx.prisma), webhookRoutes(ctx.prisma));
  });

  afterEach(async () => {
    await app.close();
  });

  it('registers a webhook and accepts a correctly signed delivery', async () => {
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      headers: { 'x-user-id': 'creator_user_1' },
      payload: { url: HOOK_URL, events: ['tip.confirmed'] },
    });
    expect(registered.statusCode).toBe(201);
    expect(registered.json().data).toMatchObject({ url: HOOK_URL, active: true });
    expect(ctx.db.webhooks).toHaveLength(1);
    const webhook = ctx.db.webhooks[0];
    expect(webhook.secret).toMatch(/^[a-f0-9]{64}$/);

    const delivery = { type: 'tip.confirmed', tipId: 'tip_1' };
    const signature = computeHmacSha256(webhook.secret, JSON.stringify(delivery));
    const received = await app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/incoming/${webhook.id}`,
      headers: { 'x-webhook-signature': `sha256=${signature}` },
      payload: delivery,
    });

    expect(received.statusCode).toBe(202);
    expect(received.json()).toEqual({ received: true });
    expect(ctx.db.webhookEvents).toHaveLength(1);
    expect(ctx.db.webhookEvents[0]).toMatchObject({ webhookId: webhook.id, status: 'pending' });
  });

  it('rejects deliveries with a tampered signature', async () => {
    ctx.db.webhooks.push({
      id: 'wh_existing',
      creatorId: 'creator_1',
      url: HOOK_URL,
      events: ['tip.confirmed'],
      secret: 'a'.repeat(64),
      active: true,
    });

    const received = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/incoming/wh_existing',
      headers: { 'x-webhook-signature': `sha256=${'b'.repeat(64)}` },
      payload: { type: 'tip.confirmed' },
    });

    expect(received.statusCode).toBe(401);
    expect(ctx.db.webhookEvents).toHaveLength(0);
  });

  it('rejects deliveries to unknown or inactive webhooks', async () => {
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/incoming/wh_missing',
      payload: { type: 'tip.confirmed' },
    });
    expect(unknown.statusCode).toBe(401);

    ctx.db.webhooks.push({
      id: 'wh_inactive',
      creatorId: 'creator_1',
      url: HOOK_URL,
      events: [],
      secret: 'c'.repeat(64),
      active: false,
    });
    const inactive = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/incoming/wh_inactive',
      payload: { type: 'tip.confirmed' },
    });
    expect(inactive.statusCode).toBe(401);
    expect(ctx.db.webhookEvents).toHaveLength(0);
  });

  it('validates webhook registration input', async () => {
    const badUrl = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      headers: { 'x-user-id': 'creator_user_1' },
      payload: { url: 'not-a-url', events: ['tip.confirmed'] },
    });
    expect(badUrl.statusCode).toBe(400);

    const noEvents = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      headers: { 'x-user-id': 'creator_user_1' },
      payload: { url: HOOK_URL, events: [] },
    });
    expect(noEvents.statusCode).toBe(400);
    expect(ctx.db.webhooks).toHaveLength(0);
  });
});

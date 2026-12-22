import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { adminWebhookRoutes } from './admin-webhooks';

describe('admin dead-letter webhook routes', () => {
  it('lists and replays dead-letter events for admins', async () => {
    const events = [
      {
        id: 'evt_1',
        status: 'dead_letter',
        attempts: 5,
        lastError: 'offline',
        nextRetryAt: null,
      },
    ];
    const prisma: any = {
      user: {
        findUnique: async ({ where }: any) =>
          where.id === 'admin_1' ? { id: 'admin_1', role: 'admin' } : null,
      },
      webhookEvent: {
        findMany: async () => events,
        findUnique: async ({ where }: any) =>
          events.find((event) => event.id === where.id) ?? null,
        update: async ({ where, data }: any) => {
          const event = events.find((entry) => entry.id === where.id);
          Object.assign(event, data);
          return event;
        },
      },
    };
    const app = Fastify();
    await app.register(adminWebhookRoutes(prisma));
    await app.ready();

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/webhooks/dead-letter',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.events).toHaveLength(1);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/webhooks/dead-letter/evt_1/replay',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(replay.statusCode).toBe(200);
    expect(events[0]).toMatchObject({
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      lastError: null,
    });
    await app.close();
  });
});

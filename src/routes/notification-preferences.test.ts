import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  invalidateNotificationPreferencesCache,
  shouldSendNotification,
} from '../lib/notification-preferences';
import { notificationPreferenceRoutes } from './notification-preferences';

describe('User Notification Preferences (#367)', () => {
  beforeEach(() => {
    invalidateNotificationPreferencesCache();
  });

  function makePrisma(initialPreferences: Record<string, unknown> = {}) {
    const state = {
      id: 'user_1',
      role: 'fan',
      notificationPreferences: { ...initialPreferences },
    };

    return {
      state,
      user: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where.id !== state.id) return null;
          return {
            id: state.id,
            role: state.role,
            notificationPreferences: state.notificationPreferences,
          };
        }),
        update: vi.fn().mockImplementation(async ({ where, data }: any) => {
          if (where.id !== state.id) throw new Error('Not found');
          state.notificationPreferences = { ...data.notificationPreferences };
          return {
            id: state.id,
            notificationPreferences: state.notificationPreferences,
          };
        }),
      },
    };
  }

  it('returns default preferences, updates them, persists JSON, and serves cached reads', async () => {
    const prisma = makePrisma();
    const app = Fastify();
    await app.register(notificationPreferenceRoutes(prisma as any));
    await app.ready();

    const initial = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/notifications',
      headers: { 'x-user-id': 'user_1' },
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().data.preferences).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);

    const updated = await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings/notifications',
      headers: { 'x-user-id': 'user_1' },
      payload: {
        emailDigest: false,
        marketingEmails: false,
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data.preferences).toMatchObject({
      emailDigest: false,
      marketingEmails: false,
      pushEnabled: true,
    });
    expect(prisma.state.notificationPreferences).toMatchObject({
      emailDigest: false,
      marketingEmails: false,
    });

    const verified = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/notifications',
      headers: { 'x-user-id': 'user_1' },
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json().data.preferences.emailDigest).toBe(false);
    expect(verified.json().data.preferences.pushEnabled).toBe(true);

    expect(await shouldSendNotification(prisma as any, 'user_1', 'email', 'emailDigest')).toBe(false);
    expect(await shouldSendNotification(prisma as any, 'user_1', 'push', 'tipReceived')).toBe(true);

    await app.close();
  });

  it('rejects invalid JSON schema payloads on PATCH', async () => {
    const prisma = makePrisma();
    const app = Fastify();
    await app.register(notificationPreferenceRoutes(prisma as any));
    await app.ready();

    const invalid = await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings/notifications',
      headers: { 'x-user-id': 'user_1' },
      payload: {
        emailDigest: 'yes',
        unknownField: true,
      },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('VALIDATION_ERROR');

    await app.close();
  });

  it('respects unsubscribe requests when evaluating notification delivery', async () => {
    const prisma = makePrisma();
    const app = Fastify();
    await app.register(notificationPreferenceRoutes(prisma as any));
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/notifications/unsubscribe',
      headers: { 'x-user-id': 'user_1' },
      payload: { category: 'all' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.preferences.unsubscribedAll).toBe(true);

    expect(await shouldSendNotification(prisma as any, 'user_1', 'email', 'tipReceived')).toBe(false);
    expect(await shouldSendNotification(prisma as any, 'user_1', 'push', 'payoutUpdates')).toBe(false);

    await app.close();
  });
});

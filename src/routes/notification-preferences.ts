import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  DEFAULT_PREFERENCES_CACHE_TTL_MS,
  getUserNotificationPreferences,
  NotificationPreferencesUpdateSchema,
  resolveNotificationPreferences,
  setCachedNotificationPreferences,
} from '../lib/notification-preferences';
import { formatError, formatSuccess } from '../types/response';
import { resolveActor } from '../utils/actor';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';

type NotificationSettingsPrisma = Pick<PrismaClient, 'user'>;

const UnsubscribeBodySchema = z
  .object({
    category: z
      .enum(['all', 'emailDigest', 'marketingEmails', 'pushEnabled', 'tipReceived', 'payoutUpdates'])
      .default('all'),
  })
  .strict();

export interface NotificationPreferenceRoutesOptions {
  cacheTtlMs?: number;
}

/**
 * User notification preference endpoints (#367):
 * - `GET /api/v1/settings/notifications`
 * - `PATCH /api/v1/settings/notifications`
 * - `POST /api/v1/settings/notifications/unsubscribe`
 */
export function notificationPreferenceRoutes(
  prisma: NotificationSettingsPrisma,
  options: NotificationPreferenceRoutesOptions = {}
) {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_PREFERENCES_CACHE_TTL_MS;

  return async (app: FastifyInstance) => {
    app.get('/api/v1/settings/notifications', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const preferences = await getUserNotificationPreferences(prisma, actor.id, cacheTtlMs);
      if (!preferences) {
        return reply.status(404).send(formatError('User not found', ErrorCodes.NOT_FOUND));
      }

      return reply.status(200).send(formatSuccess({ preferences }));
    });

    app.patch('/api/v1/settings/notifications', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const parsed = NotificationPreferencesUpdateSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('Invalid notification preferences payload', ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues,
          })
        );
      }

      const existing = await prisma.user.findUnique({
        where: { id: actor.id },
        select: { notificationPreferences: true },
      });
      if (!existing) {
        return reply.status(404).send(formatError('User not found', ErrorCodes.NOT_FOUND));
      }

      const current = resolveNotificationPreferences(existing.notificationPreferences);
      const updated = {
        ...current,
        ...parsed.data,
      };

      // Re-enabling any channel explicitly clears a global unsubscribe unless
      // the caller also requested `unsubscribedAll: true`.
      if (
        parsed.data.unsubscribedAll === undefined &&
        current.unsubscribedAll &&
        Object.entries(parsed.data).some(([key, value]) => key !== 'unsubscribedAll' && value === true)
      ) {
        updated.unsubscribedAll = false;
      }

      await prisma.user.update({
        where: { id: actor.id },
        data: { notificationPreferences: updated as any },
      });

      setCachedNotificationPreferences(actor.id, updated, cacheTtlMs);
      logger.info({ userId: actor.id, preferences: updated }, 'Notification preferences updated');

      return reply.status(200).send(formatSuccess({ preferences: updated }));
    });

    app.post('/api/v1/settings/notifications/unsubscribe', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const parsed = UnsubscribeBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('Invalid unsubscribe request', ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues,
          })
        );
      }

      const existing = await prisma.user.findUnique({
        where: { id: actor.id },
        select: { notificationPreferences: true },
      });
      if (!existing) {
        return reply.status(404).send(formatError('User not found', ErrorCodes.NOT_FOUND));
      }

      const current = resolveNotificationPreferences(existing.notificationPreferences);
      const { category } = parsed.data;
      const updated =
        category === 'all'
          ? {
              ...current,
              emailDigest: false,
              pushEnabled: false,
              marketingEmails: false,
              unsubscribedAll: true,
            }
          : {
              ...current,
              [category]: false,
            };

      await prisma.user.update({
        where: { id: actor.id },
        data: { notificationPreferences: updated as any },
      });

      setCachedNotificationPreferences(actor.id, updated, cacheTtlMs);
      logger.info({ userId: actor.id, category }, 'User unsubscribed from notifications');

      return reply.status(200).send(formatSuccess({ preferences: updated }));
    });
  };
}

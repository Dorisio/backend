import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';

/**
 * User notification preferences stored in `User.notificationPreferences` (#367).
 * All notification channels default to enabled initially; `unsubscribedAll`
 * defaults to `false`.
 */
export interface NotificationPreferences {
  emailDigest: boolean;
  pushEnabled: boolean;
  marketingEmails: boolean;
  tipReceived: boolean;
  payoutUpdates: boolean;
  securityAlerts: boolean;
  unsubscribedAll: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: Readonly<NotificationPreferences> = Object.freeze({
  emailDigest: true,
  pushEnabled: true,
  marketingEmails: true,
  tipReceived: true,
  payoutUpdates: true,
  securityAlerts: true,
  unsubscribedAll: false,
});

export const NotificationPreferencesUpdateSchema = z
  .object({
    emailDigest: z.boolean().optional(),
    pushEnabled: z.boolean().optional(),
    marketingEmails: z.boolean().optional(),
    tipReceived: z.boolean().optional(),
    payoutUpdates: z.boolean().optional(),
    securityAlerts: z.boolean().optional(),
    unsubscribedAll: z.boolean().optional(),
  })
  .strict();

export type NotificationPreferencesUpdate = z.infer<typeof NotificationPreferencesUpdateSchema>;

export type NotificationChannel = 'email' | 'push';
export type NotificationCategory =
  | 'emailDigest'
  | 'marketingEmails'
  | 'tipReceived'
  | 'payoutUpdates'
  | 'securityAlerts';

/** Default cache TTL matching a standard 15-minute access session. */
export const DEFAULT_PREFERENCES_CACHE_TTL_MS = 15 * 60 * 1000;

interface CacheEntry {
  preferences: NotificationPreferences;
  expiresAt: number;
}

const preferencesCache = new Map<string, CacheEntry>();

/**
 * Merges a raw JSON value from `User.notificationPreferences` with defaults.
 */
export function resolveNotificationPreferences(raw: unknown): NotificationPreferences {
  const source =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  return {
    emailDigest:
      typeof source.emailDigest === 'boolean'
        ? source.emailDigest
        : DEFAULT_NOTIFICATION_PREFERENCES.emailDigest,
    pushEnabled:
      typeof source.pushEnabled === 'boolean'
        ? source.pushEnabled
        : DEFAULT_NOTIFICATION_PREFERENCES.pushEnabled,
    marketingEmails:
      typeof source.marketingEmails === 'boolean'
        ? source.marketingEmails
        : DEFAULT_NOTIFICATION_PREFERENCES.marketingEmails,
    tipReceived:
      typeof source.tipReceived === 'boolean'
        ? source.tipReceived
        : DEFAULT_NOTIFICATION_PREFERENCES.tipReceived,
    payoutUpdates:
      typeof source.payoutUpdates === 'boolean'
        ? source.payoutUpdates
        : DEFAULT_NOTIFICATION_PREFERENCES.payoutUpdates,
    securityAlerts:
      typeof source.securityAlerts === 'boolean'
        ? source.securityAlerts
        : DEFAULT_NOTIFICATION_PREFERENCES.securityAlerts,
    unsubscribedAll:
      typeof source.unsubscribedAll === 'boolean'
        ? source.unsubscribedAll
        : DEFAULT_NOTIFICATION_PREFERENCES.unsubscribedAll,
  };
}

export function getCachedNotificationPreferences(userId: string): NotificationPreferences | null {
  const entry = preferencesCache.get(userId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    preferencesCache.delete(userId);
    return null;
  }
  return { ...entry.preferences };
}

export function setCachedNotificationPreferences(
  userId: string,
  preferences: NotificationPreferences,
  ttlMs: number = DEFAULT_PREFERENCES_CACHE_TTL_MS
): void {
  preferencesCache.set(userId, {
    preferences: { ...preferences },
    expiresAt: Date.now() + ttlMs,
  });
}

export function invalidateNotificationPreferencesCache(userId?: string): void {
  if (userId) {
    preferencesCache.delete(userId);
  } else {
    preferencesCache.clear();
  }
}

type NotificationPreferencesPrisma = Pick<PrismaClient, 'user'>;

/**
 * Loads notification preferences for a user, serving from the session-TTL cache
 * when fresh and falling back to Prisma otherwise.
 */
export async function getUserNotificationPreferences(
  prisma: NotificationPreferencesPrisma,
  userId: string,
  ttlMs: number = DEFAULT_PREFERENCES_CACHE_TTL_MS
): Promise<NotificationPreferences | null> {
  const cached = getCachedNotificationPreferences(userId);
  if (cached) return cached;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { notificationPreferences: true },
  });
  if (!user) return null;

  const resolved = resolveNotificationPreferences(user.notificationPreferences);
  setCachedNotificationPreferences(userId, resolved, ttlMs);
  return resolved;
}

/**
 * Evaluates whether a notification should be delivered to a user based on their
 * stored preferences and unsubscribe state.
 */
export function evaluateNotificationPreference(
  preferences: NotificationPreferences,
  channel: NotificationChannel,
  category?: NotificationCategory
): boolean {
  if (preferences.unsubscribedAll) {
    return false;
  }

  if (channel === 'push' && !preferences.pushEnabled) {
    return false;
  }

  if (category) {
    return preferences[category];
  }

  if (channel === 'email') {
    return preferences.emailDigest;
  }

  return preferences.pushEnabled;
}

/**
 * Convenience helper for notification dispatchers to check user preferences
 * before sending an email or push notification.
 */
export async function shouldSendNotification(
  prisma: NotificationPreferencesPrisma,
  userId: string,
  channel: NotificationChannel,
  category?: NotificationCategory
): Promise<boolean> {
  const preferences = await getUserNotificationPreferences(prisma, userId);
  if (!preferences) return false;
  return evaluateNotificationPreference(preferences, channel, category);
}

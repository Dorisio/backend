import type { FastifyRequest } from 'fastify';
import type { Prisma, PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';

export const SecurityEventTypes = {
  AUTH_LOGIN: 'auth.login',
  AUTH_LOGIN_FAILED: 'auth.login_failed',
  AUTH_LOGOUT: 'auth.logout',
  AUTH_2FA_SETUP: 'auth.2fa_setup',
  AUTH_2FA_VERIFIED: 'auth.2fa_verified',
  AUTH_2FA_DISABLED: 'auth.2fa_disabled',
  AUTH_2FA_FAILED: 'auth.2fa_failed',
  PERMISSION_CHANGED: 'permission.changed',
  ACCESS_DENIED: 'access.denied',
  SUSPICIOUS_ACTIVITY: 'security.suspicious_activity',
} as const;

export type SecurityEventType =
  | (typeof SecurityEventTypes)[keyof typeof SecurityEventTypes]
  | (string & NonNullable<unknown>);

export type SecuritySeverity = 'info' | 'warning' | 'critical';

export interface SecurityAlert {
  pattern: 'many_failed_logins' | 'unusual_login_ip';
  severity: SecuritySeverity;
  message: string;
  userId?: string | null;
  ip?: string | null;
}

export interface LogSecurityEventInput {
  userId?: string | null;
  eventType: SecurityEventType;
  description: string;
  ip?: string | null;
  userAgent?: string | null;
  severity?: SecuritySeverity;
  metadata?: Prisma.InputJsonValue;
}

export interface SecurityEventOptions {
  failedLoginThreshold?: number;
  failedLoginWindowMs?: number;
  onAlert?: (alert: SecurityAlert) => void | Promise<void>;
}

const DEFAULT_FAILED_LOGIN_THRESHOLD = 5;
const DEFAULT_FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;

/**
 * Extracts client IP and User-Agent from a Fastify request.
 */
export function extractRequestContext(request: Pick<FastifyRequest, 'headers' | 'ip'>): {
  ip: string | null;
  userAgent: string | null;
} {
  const forwardedFor = request.headers['x-forwarded-for'];
  let ip: string | null = null;
  if (typeof forwardedFor === 'string' && forwardedFor.trim().length > 0) {
    ip = forwardedFor.split(',')[0].trim();
  } else if (typeof request.ip === 'string' && request.ip.trim().length > 0) {
    ip = request.ip.trim();
  }

  const rawUa = request.headers['user-agent'];
  const userAgent =
    typeof rawUa === 'string' && rawUa.trim().length > 0 ? rawUa.trim() : null;

  return { ip, userAgent };
}

/**
 * Persists a security event to `SecurityEvent`, logs it, and checks for
 * suspicious patterns (many failed logins or unusual login IP).
 */
export async function logSecurityEvent(
  prisma: Pick<PrismaClient, 'securityEvent'>,
  input: LogSecurityEventInput,
  options: SecurityEventOptions = {}
) {
  const severity: SecuritySeverity =
    input.severity ??
    (input.eventType === SecurityEventTypes.AUTH_LOGIN_FAILED ||
    input.eventType === SecurityEventTypes.AUTH_2FA_FAILED ||
    input.eventType === SecurityEventTypes.ACCESS_DENIED
      ? 'warning'
      : 'info');

  const event = await prisma.securityEvent.create({
    data: {
      userId: input.userId ?? null,
      eventType: input.eventType,
      description: input.description,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      severity,
      metadata: input.metadata ?? undefined,
    },
  });

  logger.info(
    {
      securityEvent: true,
      id: event.id,
      userId: event.userId,
      eventType: event.eventType,
      ip: event.ip,
      severity: event.severity,
    },
    event.description
  );

  const alerts: SecurityAlert[] = [];

  if (input.eventType !== SecurityEventTypes.SUSPICIOUS_ACTIVITY) {
    const threshold = options.failedLoginThreshold ?? DEFAULT_FAILED_LOGIN_THRESHOLD;
    const windowMs = options.failedLoginWindowMs ?? DEFAULT_FAILED_LOGIN_WINDOW_MS;

    if (input.eventType === SecurityEventTypes.AUTH_LOGIN_FAILED && (input.userId || input.ip)) {
      const since = new Date(Date.now() - windowMs);
      const recentFailures = await prisma.securityEvent.count({
        where: {
          eventType: SecurityEventTypes.AUTH_LOGIN_FAILED,
          timestamp: { gte: since },
          ...(input.userId ? { userId: input.userId } : { ip: input.ip }),
        },
      });

      if (recentFailures >= threshold) {
        alerts.push({
          pattern: 'many_failed_logins',
          severity: 'critical',
          message: `Suspicious activity: ${recentFailures} failed login attempts detected`,
          userId: input.userId ?? null,
          ip: input.ip ?? null,
        });
      }
    }

    if (input.eventType === SecurityEventTypes.AUTH_LOGIN && input.userId && input.ip) {
      const priorLogins = await prisma.securityEvent.findMany({
        where: {
          userId: input.userId,
          eventType: SecurityEventTypes.AUTH_LOGIN,
          id: { not: event.id },
          ip: { not: null },
        },
        select: { ip: true },
        take: 25,
      });

      if (priorLogins.length > 0 && !priorLogins.some((row) => row.ip === input.ip)) {
        alerts.push({
          pattern: 'unusual_login_ip',
          severity: 'warning',
          message: `Unusual login IP detected for user ${input.userId}: ${input.ip}`,
          userId: input.userId,
          ip: input.ip,
        });
      }
    }

    for (const alert of alerts) {
      logger.warn({ securityAlert: true, ...alert }, alert.message);
      await prisma.securityEvent.create({
        data: {
          userId: alert.userId ?? null,
          eventType: SecurityEventTypes.SUSPICIOUS_ACTIVITY,
          description: alert.message,
          ip: alert.ip ?? null,
          userAgent: input.userAgent ?? null,
          severity: alert.severity,
          metadata: { pattern: alert.pattern, triggerEventId: event.id },
        },
      });
      if (options.onAlert) {
        await options.onAlert(alert);
      }
    }
  }

  return { event, alerts };
}

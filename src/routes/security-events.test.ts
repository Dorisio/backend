import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  logSecurityEvent,
  SecurityEventTypes,
} from '../lib/security-events';
import { securityAccessLogHook, securityEventsRoutes } from './security-events';

function createInMemorySecurityPrisma(users: Record<string, { id: string; role: string }> = {}) {
  const events: Array<any> = [];
  let seq = 1;

  const matchesWhere = (event: any, where: any = {}) => {
    if (where.userId && event.userId !== where.userId) return false;
    if (where.eventType && event.eventType !== where.eventType) return false;
    if (where.ip !== undefined) {
      if (typeof where.ip === 'object' && where.ip.not === null) {
        if (event.ip === null) return false;
      } else if (event.ip !== where.ip) {
        return false;
      }
    }
    if (where.severity && event.severity !== where.severity) return false;
    if (where.id?.not && event.id === where.id.not) return false;
    if (where.timestamp?.gte && event.timestamp < where.timestamp.gte) return false;
    if (where.timestamp?.lte && event.timestamp > where.timestamp.lte) return false;
    return true;
  };

  return {
    events,
    user: {
      findUnique: vi.fn().mockImplementation(async ({ where }: any) => users[where.id] ?? null),
    },
    securityEvent: {
      create: vi.fn().mockImplementation(async ({ data }: any) => {
        const record = {
          id: `sec_${seq++}`,
          userId: data.userId ?? null,
          eventType: data.eventType,
          description: data.description,
          ip: data.ip ?? null,
          userAgent: data.userAgent ?? null,
          severity: data.severity ?? 'info',
          metadata: data.metadata ?? null,
          timestamp: data.timestamp ?? new Date(),
        };
        events.push(record);
        return record;
      }),
      count: vi.fn().mockImplementation(async ({ where }: any) => {
        return events.filter((e) => matchesWhere(e, where)).length;
      }),
      findMany: vi.fn().mockImplementation(async ({ where, take, skip }: any = {}) => {
        const filtered = events
          .filter((e) => matchesWhere(e, where))
          .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
        const start = skip ?? 0;
        const end = take ? start + take : undefined;
        return filtered.slice(start, end);
      }),
    },
  };
}

describe('Security event logging and alerting (#320)', () => {
  it('logs security events with IP address and user agent', async () => {
    const prisma = createInMemorySecurityPrisma();

    const { event } = await logSecurityEvent(prisma as any, {
      userId: 'user_1',
      eventType: SecurityEventTypes.AUTH_2FA_SETUP,
      description: 'User enabled 2FA',
      ip: '203.0.113.10',
      userAgent: 'Mozilla/5.0',
    });

    expect(event).toMatchObject({
      userId: 'user_1',
      eventType: 'auth.2fa_setup',
      ip: '203.0.113.10',
      userAgent: 'Mozilla/5.0',
      severity: 'info',
    });
  });

  it('triggers an alert after many failed login attempts', async () => {
    const prisma = createInMemorySecurityPrisma();
    const onAlert = vi.fn();

    for (let i = 0; i < 4; i++) {
      const res = await logSecurityEvent(
        prisma as any,
        {
          userId: 'user_1',
          eventType: SecurityEventTypes.AUTH_LOGIN_FAILED,
          description: 'Invalid password',
          ip: '198.51.100.42',
          userAgent: 'curl/8.0',
        },
        { failedLoginThreshold: 5, onAlert }
      );
      expect(res.alerts).toHaveLength(0);
    }

    const fifth = await logSecurityEvent(
      prisma as any,
      {
        userId: 'user_1',
        eventType: SecurityEventTypes.AUTH_LOGIN_FAILED,
        description: 'Invalid password',
        ip: '198.51.100.42',
        userAgent: 'curl/8.0',
      },
      { failedLoginThreshold: 5, onAlert }
    );

    expect(fifth.alerts).toHaveLength(1);
    expect(fifth.alerts[0].pattern).toBe('many_failed_logins');
    expect(onAlert).toHaveBeenCalledTimes(1);
    expect(
      prisma.events.some((e) => e.eventType === SecurityEventTypes.SUSPICIOUS_ACTIVITY)
    ).toBe(true);
  });

  it('triggers an alert when a user logs in from an unusual IP', async () => {
    const prisma = createInMemorySecurityPrisma();
    const onAlert = vi.fn();

    await logSecurityEvent(
      prisma as any,
      {
        userId: 'user_2',
        eventType: SecurityEventTypes.AUTH_LOGIN,
        description: 'User logged in',
        ip: '192.0.2.10',
        userAgent: 'Chrome/120',
      },
      { onAlert }
    );
    expect(onAlert).not.toHaveBeenCalled();

    const unusual = await logSecurityEvent(
      prisma as any,
      {
        userId: 'user_2',
        eventType: SecurityEventTypes.AUTH_LOGIN,
        description: 'User logged in from new IP',
        ip: '203.0.113.99',
        userAgent: 'Chrome/120',
      },
      { onAlert }
    );

    expect(unusual.alerts).toHaveLength(1);
    expect(unusual.alerts[0].pattern).toBe('unusual_login_ip');
    expect(onAlert).toHaveBeenCalledTimes(1);
  });

  it('logs failed access (401/403) via hook and lets admins query by userId and eventType', async () => {
    const prisma = createInMemorySecurityPrisma({
      admin_1: { id: 'admin_1', role: 'admin' },
      user_1: { id: 'user_1', role: 'user' },
    });

    const app = Fastify();
    app.addHook('onResponse', securityAccessLogHook(prisma as any));
    app.register(securityEventsRoutes(prisma as any));

    // Non-admin attempt -> 403 -> logged as access.denied
    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/security-events',
      headers: {
        'x-user-id': 'user_1',
        'x-forwarded-for': '203.0.113.5',
        'user-agent': 'TestAgent/1.0',
      },
    });
    expect(forbidden.statusCode).toBe(403);

    await logSecurityEvent(prisma as any, {
      userId: 'user_1',
      eventType: SecurityEventTypes.AUTH_LOGOUT,
      description: 'User logged out',
      ip: '203.0.113.5',
      userAgent: 'TestAgent/1.0',
    });

    // Admin queries filtered by userId and eventType
    const adminRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/security-events?userId=user_1&eventType=access.denied',
      headers: { 'x-user-id': 'admin_1' },
    });

    expect(adminRes.statusCode).toBe(200);
    const body = adminRes.json();
    expect(body.data.total).toBe(1);
    expect(body.data.events[0]).toMatchObject({
      userId: 'user_1',
      eventType: 'access.denied',
      ip: '203.0.113.5',
      userAgent: 'TestAgent/1.0',
    });
  });
});

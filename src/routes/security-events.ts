import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { ACTOR_HEADER, requireAdmin } from '../utils/actor';
import {
  extractRequestContext,
  logSecurityEvent,
  SecurityEventTypes,
} from '../lib/security-events';

type SecurityEventsPrisma = Pick<PrismaClient, 'user' | 'securityEvent'>;

/**
 * Fastify `onResponse` hook that records failed access attempts (401 / 403)
 * with client IP and User-Agent.
 */
export function securityAccessLogHook(prisma: Pick<PrismaClient, 'securityEvent'>) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (reply.statusCode !== 401 && reply.statusCode !== 403) return;
    const { ip, userAgent } = extractRequestContext(request);
    const headerUserId = request.headers[ACTOR_HEADER];
    const userId =
      typeof headerUserId === 'string' && headerUserId.trim().length > 0
        ? headerUserId.trim()
        : null;

    await logSecurityEvent(prisma, {
      userId,
      eventType: SecurityEventTypes.ACCESS_DENIED,
      description: `Access denied (${reply.statusCode}) on ${request.method} ${request.url}`,
      ip,
      userAgent,
      severity: reply.statusCode === 403 ? 'warning' : 'info',
      metadata: {
        statusCode: reply.statusCode,
        method: request.method,
        url: request.url,
      },
    });
  };
}

export function securityEventsRoutes(prisma: SecurityEventsPrisma) {
  return async (app: FastifyInstance) => {
    app.get('/api/v1/admin/security-events', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;

      const query = (request.query ?? {}) as Record<string, unknown>;
      const where: Record<string, unknown> = {};

      if (typeof query.userId === 'string' && query.userId.trim()) {
        where.userId = query.userId.trim();
      }
      if (typeof query.eventType === 'string' && query.eventType.trim()) {
        where.eventType = query.eventType.trim();
      }
      if (typeof query.ip === 'string' && query.ip.trim()) {
        where.ip = query.ip.trim();
      }
      if (typeof query.severity === 'string' && query.severity.trim()) {
        where.severity = query.severity.trim();
      }

      const timestampFilter: Record<string, Date> = {};
      if (typeof query.from === 'string' && query.from.trim()) {
        const fromDate = new Date(query.from);
        if (Number.isNaN(fromDate.getTime())) {
          return reply
            .status(400)
            .send(formatError('Invalid "from" date filter', ErrorCodes.VALIDATION_ERROR));
        }
        timestampFilter.gte = fromDate;
      }
      if (typeof query.to === 'string' && query.to.trim()) {
        const toDate = new Date(query.to);
        if (Number.isNaN(toDate.getTime())) {
          return reply
            .status(400)
            .send(formatError('Invalid "to" date filter', ErrorCodes.VALIDATION_ERROR));
        }
        timestampFilter.lte = toDate;
      }
      if (Object.keys(timestampFilter).length > 0) {
        where.timestamp = timestampFilter;
      }

      const rawLimit = Number(query.limit ?? 50);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;
      const rawOffset = Number(query.offset ?? 0);
      const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0;

      const [events, total] = await Promise.all([
        prisma.securityEvent.findMany({
          where,
          orderBy: { timestamp: 'desc' },
          take: limit,
          skip: offset,
        }),
        prisma.securityEvent.count({ where }),
      ]);

      return reply.status(200).send(formatSuccess({ events, total, limit, offset }));
    });
  };
}

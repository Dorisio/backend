import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requireAdmin } from '../utils/actor';
import { createKeysetQuery, getCursorFromItem } from '../utils/pagination';
import { DisputeStatusSchema, parseStatusOrReply } from '../lib/status-enums';
import {
  computeDisputeAnalytics,
  DISPUTE_TREND_INTERVALS,
  type DisputeTrendInterval,
} from '../lib/dispute-analytics';

type DisputesPrisma = Pick<PrismaClient, 'user' | 'dispute'>;

function parseDateParam(
  raw: unknown,
  fieldName: string,
  reply: FastifyReply
): Date | undefined | null {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    reply
      .status(400)
      .send(formatError(`Invalid "${fieldName}" date filter`, ErrorCodes.VALIDATION_ERROR));
    return null;
  }
  const parsed = new Date(raw.trim());
  if (Number.isNaN(parsed.getTime())) {
    reply
      .status(400)
      .send(formatError(`Invalid "${fieldName}" date filter`, ErrorCodes.VALIDATION_ERROR));
    return null;
  }
  return parsed;
}

function parseDateRange(
  query: Record<string, unknown>,
  reply: FastifyReply
): { from?: Date; to?: Date } | null {
  const fromRaw = query.from ?? query.startDate;
  const toRaw = query.to ?? query.endDate;

  const from = parseDateParam(fromRaw, query.from !== undefined ? 'from' : 'startDate', reply);
  if (from === null) return null;

  const to = parseDateParam(toRaw, query.to !== undefined ? 'to' : 'endDate', reply);
  if (to === null) return null;

  if (from && to && from.getTime() > to.getTime()) {
    reply
      .status(400)
      .send(
        formatError(
          '"from" date must be earlier than or equal to "to" date',
          ErrorCodes.VALIDATION_ERROR
        )
      );
    return null;
  }

  return { from, to };
}

function parseInterval(
  raw: unknown,
  reply: FastifyReply
): DisputeTrendInterval | null {
  if (raw === undefined || raw === null || raw === '') return 'day';
  if (
    typeof raw === 'string' &&
    (DISPUTE_TREND_INTERVALS as readonly string[]).includes(raw.trim())
  ) {
    return raw.trim() as DisputeTrendInterval;
  }
  reply
    .status(400)
    .send(
      formatError(
        `interval must be one of: ${DISPUTE_TREND_INTERVALS.join(', ')}`,
        ErrorCodes.VALIDATION_ERROR
      )
    );
  return null;
}

function buildDisputeWhere(
  query: Record<string, unknown>,
  dateRange: { from?: Date; to?: Date }
): Record<string, unknown> {
  const where: Record<string, unknown> = {};

  if (typeof query.creatorId === 'string' && query.creatorId.trim()) {
    where.creatorId = query.creatorId.trim();
  }
  if (typeof query.reason === 'string' && query.reason.trim()) {
    where.reason = query.reason.trim();
  }
  if (dateRange.from || dateRange.to) {
    const createdAt: Record<string, Date> = {};
    if (dateRange.from) createdAt.gte = dateRange.from;
    if (dateRange.to) createdAt.lte = dateRange.to;
    where.createdAt = createdAt;
  }

  return where;
}

export function disputesRoutes(prisma: DisputesPrisma) {
  const analyticsHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = await requireAdmin(prisma, request, reply);
    if (!actor) return reply;

    const query = (request.query ?? {}) as Record<string, unknown>;
    const dateRange = parseDateRange(query, reply);
    if (!dateRange) return reply;

    const interval = parseInterval(query.interval ?? query.granularity, reply);
    if (!interval) return reply;

    const where = buildDisputeWhere(query, dateRange);

    const disputes = await prisma.dispute.findMany({
      where,
      select: {
        id: true,
        creatorId: true,
        amount: true,
        currency: true,
        reason: true,
        status: true,
        createdAt: true,
        creator: {
          select: {
            id: true,
            username: true,
            displayName: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    const analytics = computeDisputeAnalytics(disputes, interval);

    return reply.status(200).send(
      formatSuccess({
        ...analytics,
        filters: {
          from: dateRange.from ? dateRange.from.toISOString() : null,
          to: dateRange.to ? dateRange.to.toISOString() : null,
          creatorId: typeof where.creatorId === 'string' ? where.creatorId : null,
          reason: typeof where.reason === 'string' ? where.reason : null,
          interval,
        },
      })
    );
  };

  const listHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = await requireAdmin(prisma, request, reply);
    if (!actor) return reply;

    const query = (request.query ?? {}) as Record<string, unknown>;
    const dateRange = parseDateRange(query, reply);
    if (!dateRange) return reply;

    const where = buildDisputeWhere(query, dateRange);

    if (query.status !== undefined && query.status !== '') {
      const status = parseStatusOrReply(reply, DisputeStatusSchema, query.status, 'status');
      if (!status) return reply;
      where.status = status;
    }

    const rawLimit = Number(query.limit ?? 50);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200)
      : 50;
    const rawOffset = Number(query.offset ?? 0);
    const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0;

    // `cursor` (from `nextCursor`) is preferred; `offset` stays for older clients.
    const cursor = typeof query.cursor === 'string' && query.cursor ? query.cursor : undefined;
    if (cursor && query.offset !== undefined) {
      return reply
        .status(400)
        .send(formatError('Use either "cursor" or "offset"', ErrorCodes.VALIDATION_ERROR));
    }

    let page;
    try {
      page = createKeysetQuery({ where }, cursor);
    } catch {
      return reply
        .status(400)
        .send(formatError('Invalid "cursor"', ErrorCodes.VALIDATION_ERROR));
    }

    const [rows, total] = await Promise.all([
      prisma.dispute.findMany({
        ...page,
        include: {
          creator: {
            select: {
              id: true,
              username: true,
              displayName: true,
            },
          },
        },
        // One extra row shows whether there is another page.
        take: limit + 1,
        skip: offset,
      }),
      prisma.dispute.count({ where }),
    ]);

    const disputes = rows.slice(0, limit);
    const last = disputes[disputes.length - 1];
    const nextCursor = rows.length > limit && last ? getCursorFromItem(last) : null;

    return reply.status(200).send(
      formatSuccess({
        disputes,
        total,
        limit,
        offset,
        nextCursor,
      })
    );
  };

  return async (app: FastifyInstance) => {
    app.get('/api/admin/disputes/analytics', analyticsHandler);
    app.get('/api/v1/admin/disputes/analytics', analyticsHandler);
    app.get('/api/admin/disputes', listHandler);
    app.get('/api/v1/admin/disputes', listHandler);
  };
}

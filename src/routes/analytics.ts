import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';

/**
 * Creator tip analytics (#388).
 *
 * Every endpoint is scoped to the authenticated caller's own creator row.
 * Earnings figures only count settled tips (confirmed / completed /
 * succeeded); failed, refunded and in-flight tips are excluded. The
 * frequency endpoint measures activity, so it counts every tip.
 */

type AnalyticsPrisma = Pick<PrismaClient, 'user' | 'creator' | 'tip'>;

/** Tip statuses that represent money the creator has earned. */
const EARNED_STATUSES = ['confirmed', 'completed', 'succeeded'] as const;

const MS_PER_DAY = 86_400_000;
const DEFAULT_PERIOD_DAYS = 30;
const MAX_PERIOD_DAYS = 365;
const SUPPORTER_LIMITS = [10, 50, 100] as const;

const PeriodQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(MAX_PERIOD_DAYS).optional(),
});

const SupportersQuerySchema = z.object({
  limit: z
    .coerce.number()
    .int()
    .refine((v) => (SUPPORTER_LIMITS as readonly number[]).includes(v), {
      message: 'limit must be one of: 10, 50, 100',
    })
    .optional(),
});

/** UTC midnight of the first day in a `days`-long window ending today. */
function periodStart(days: number): Date {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return start;
}

/** UTC day keys (YYYY-MM-DD) covering the window, oldest first. */
function dayKeys(days: number): string[] {
  const keys: string[] = [];
  const cursor = periodStart(days);
  for (let i = 0; i < days; i++) {
    keys.push(new Date(cursor.getTime() + i * MS_PER_DAY).toISOString().slice(0, 10));
  }
  return keys;
}

function dayKeyOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDays(query: unknown): number | null {
  const parsed = PeriodQuerySchema.safeParse(query ?? {});
  if (!parsed.success) return null;
  return parsed.data.days ?? DEFAULT_PERIOD_DAYS;
}

/**
 * Resolves the caller and their creator row; sends 401/403 and returns null
 * when the caller is missing or is not a creator.
 */
async function resolveOwnCreator(
  prisma: AnalyticsPrisma,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<{ id: string } | null> {
  const actor = await resolveActor(prisma, request, reply);
  if (!actor) return null;
  const creator = await prisma.creator.findUnique({
    where: { userId: actor.id },
    select: { id: true },
  });
  if (!creator) {
    reply
      .status(403)
      .send(formatError('Only creators can view analytics', ErrorCodes.FORBIDDEN));
    return null;
  }
  return creator;
}

function invalidPeriod(reply: FastifyReply) {
  return reply
    .status(400)
    .send(formatError('days must be an integer between 1 and 365', ErrorCodes.VALIDATION_ERROR));
}

export function analyticsRoutes(prisma: AnalyticsPrisma) {
  return async (app: FastifyInstance) => {
    /**
     * GET /api/v1/analytics/summary — total earnings, tip count, unique
     * supporters and average tip over the period (`?days=`, default 30).
     */
    app.get('/api/v1/analytics/summary', async (request, reply) => {
      const creator = await resolveOwnCreator(prisma, request, reply);
      if (!creator) return;

      const days = parseDays(request.query);
      if (days === null) return invalidPeriod(reply);

      const where: Prisma.TipWhereInput = {
        creatorId: creator.id,
        status: { in: [...EARNED_STATUSES] },
        createdAt: { gte: periodStart(days) },
      };

      const [count, agg, supporters] = await Promise.all([
        prisma.tip.count({ where }),
        prisma.tip.aggregate({ where, _sum: { amount: true }, _avg: { amount: true } }),
        prisma.tip.groupBy({ by: ['fromUserId'], where }),
      ]);

      return reply.status(200).send(
        formatSuccess({
          periodDays: days,
          totalEarnings: agg._sum.amount ?? 0,
          tipCount: count,
          uniqueSupporters: supporters.length,
          avgTip: agg._avg.amount ?? 0,
        })
      );
    });

    /**
     * GET /api/v1/analytics/earnings — daily earnings breakdown for the
     * period; every day in the window is present, zero-earnings days
     * included, so charts need no gap filling.
     */
    app.get('/api/v1/analytics/earnings', async (request, reply) => {
      const creator = await resolveOwnCreator(prisma, request, reply);
      if (!creator) return;

      const days = parseDays(request.query);
      if (days === null) return invalidPeriod(reply);

      const start = periodStart(days);
      const rows = await prisma.tip.findMany({
        where: {
          creatorId: creator.id,
          status: { in: [...EARNED_STATUSES] },
          createdAt: { gte: start },
        },
        select: { createdAt: true, amount: true },
      });

      const buckets = new Map(dayKeys(days).map((date) => [date, { total: 0, count: 0 }]));
      for (const row of rows) {
        const bucket = buckets.get(dayKeyOf(row.createdAt));
        if (!bucket) continue;
        bucket.total += row.amount;
        bucket.count += 1;
      }

      const earnings = [...buckets].map(([date, bucket]) => ({
        date,
        total: bucket.total,
        count: bucket.count,
      }));

      return reply.status(200).send(formatSuccess({ periodDays: days, earnings }));
    });

    /**
     * GET /api/v1/analytics/supporters — top supporters by total tipped
     * amount, all time. `?limit=` accepts 10 (default), 50 or 100.
     */
    app.get('/api/v1/analytics/supporters', async (request, reply) => {
      const creator = await resolveOwnCreator(prisma, request, reply);
      if (!creator) return;

      const parsed = SupportersQuerySchema.safeParse(request.query ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('limit must be one of: 10, 50, 100', ErrorCodes.VALIDATION_ERROR)
        );
      }
      const limit = parsed.data.limit ?? 10;

      const groups = await prisma.tip.groupBy({
        by: ['fromUserId'],
        where: {
          creatorId: creator.id,
          status: { in: [...EARNED_STATUSES] },
        },
        _sum: { amount: true },
        _count: { _all: true },
        orderBy: { _sum: { amount: 'desc' } },
        take: limit,
      });

      const users = await prisma.user.findMany({
        where: { id: { in: groups.map((group) => group.fromUserId) } },
        select: { id: true, name: true },
      });
      const nameById = new Map(users.map((user) => [user.id, user.name]));

      const supporters = groups.map((group, index) => ({
        rank: index + 1,
        userId: group.fromUserId,
        name: nameById.get(group.fromUserId) ?? null,
        totalAmount: group._sum.amount ?? 0,
        tipCount: group._count._all,
      }));

      return reply.status(200).send(formatSuccess({ limit, supporters }));
    });

    /**
     * GET /api/v1/analytics/frequency — tip activity per day over the
     * period: average, minimum and maximum tips per day (all statuses).
     */
    app.get('/api/v1/analytics/frequency', async (request, reply) => {
      const creator = await resolveOwnCreator(prisma, request, reply);
      if (!creator) return;

      const days = parseDays(request.query);
      if (days === null) return invalidPeriod(reply);

      const rows = await prisma.tip.findMany({
        where: { creatorId: creator.id, createdAt: { gte: periodStart(days) } },
        select: { createdAt: true },
      });

      const counts = new Map(dayKeys(days).map((date) => [date, 0]));
      for (const row of rows) {
        const key = dayKeyOf(row.createdAt);
        const current = counts.get(key);
        if (current !== undefined) counts.set(key, current + 1);
      }

      const values = [...counts.values()];
      const total = values.reduce((sum, value) => sum + value, 0);

      return reply.status(200).send(
        formatSuccess({
          periodDays: days,
          totalTips: total,
          avgPerDay: total / days,
          minPerDay: Math.min(...values),
          maxPerDay: Math.max(...values),
        })
      );
    });
  };
}

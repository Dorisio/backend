import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';
import { decodeCursor, encodeCursor } from '../utils/pagination';
import { TipStatusSchema } from '../lib/status-enums';
import {
  enqueueStellarSubmission,
  type StellarSubmissionJobData,
} from '../lib/stellar-submission-queue';

type TipsPrisma = Pick<
  PrismaClient,
  'user' | 'creator' | 'accountFreeze' | 'wallet' | 'stellarAsset' | 'tip'
>;

export interface TipsRouteDeps {
  /** Overridable for tests; defaults to the BullMQ queue. */
  enqueue?: (data: StellarSubmissionJobData) => Promise<void>;
}

/** Largest single tip accepted, in units of the asset. */
export const MAX_TIP_AMOUNT = 1_000_000;

export const CreateTipSchema = z.object({
  creatorId: z.string().trim().min(1),
  amount: z.number().finite().positive().max(MAX_TIP_AMOUNT),
  assetCode: z.string().trim().min(1).max(12).default('USDC'),
  message: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

export type CreateTipInput = z.infer<typeof CreateTipSchema>;

const DateStringSchema = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'must be a valid ISO date');

export const ListTipsQuerySchema = z
  .object({
    status: TipStatusSchema.optional(),
    minAmount: z.coerce.number().finite().min(0).optional(),
    maxAmount: z.coerce.number().finite().min(0).optional(),
    startDate: DateStringSchema.optional(),
    endDate: DateStringSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().trim().min(1).optional(),
  })
  .refine(
    (q) =>
      q.minAmount === undefined ||
      q.maxAmount === undefined ||
      q.minAmount <= q.maxAmount,
    { message: 'minAmount must be less than or equal to maxAmount', path: ['minAmount'] }
  )
  .refine(
    (q) =>
      q.startDate === undefined ||
      q.endDate === undefined ||
      Date.parse(q.startDate) < Date.parse(q.endDate),
    { message: 'startDate must be before endDate', path: ['startDate'] }
  );

export type ListTipsQuery = z.infer<typeof ListTipsQuerySchema>;

const DEFAULT_LIST_LIMIT = 20;

/** Maps validated query filters onto a Prisma Tip where clause. Returns null for a malformed cursor. */
function buildListWhere(base: Prisma.TipWhereInput, q: ListTipsQuery): Prisma.TipWhereInput | null {
  const where: Prisma.TipWhereInput = { ...base };
  if (q.status) where.status = q.status;
  if (q.minAmount !== undefined || q.maxAmount !== undefined) {
    where.amount = {
      ...(q.minAmount !== undefined ? { gte: q.minAmount } : {}),
      ...(q.maxAmount !== undefined ? { lte: q.maxAmount } : {}),
    };
  }
  if (q.startDate || q.endDate) {
    where.createdAt = {
      ...(q.startDate ? { gte: new Date(q.startDate) } : {}),
      ...(q.endDate ? { lte: new Date(q.endDate) } : {}),
    };
  }
  if (q.cursor) {
    // Keyset page boundary on (createdAt DESC, id DESC): rows strictly after
    // the cursor position, so pages never skip or repeat a tip.
    let decoded;
    try {
      decoded = decodeCursor(q.cursor);
    } catch {
      return null;
    }
    const createdAt =
      typeof decoded.values?.createdAt === 'number'
        ? new Date(decoded.values.createdAt)
        : null;
    where.OR = createdAt
      ? [
          { createdAt: { lt: createdAt } },
          { createdAt, id: { lt: decoded.id } },
        ]
      : [{ id: { lt: decoded.id } }];
  }
  return where;
}

function parseListQuery(
  query: unknown
):
  | { ok: true; value: ListTipsQuery }
  | { ok: false; issues: Array<{ path: string; message: string }> } {
  const parsed = ListTipsQuerySchema.safeParse(query ?? {});
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * POST /api/v1/tips — create a pending tip and queue its Stellar submission.
 *
 * The caller is resolved through resolveActor (request.user or the trusted
 * x-user-id gateway header). The platform idempotency hook has already stored
 * the idempotency key on the body; a unique violation here means a concurrent
 * retry won the race, so the original tip is returned instead of a duplicate.
 */
export function tipsRoutes(prisma: TipsPrisma, deps: TipsRouteDeps = {}) {
  const enqueue = deps.enqueue ?? enqueueStellarSubmission;

  return async (app: FastifyInstance) => {
    app.post('/api/v1/tips', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;

      const parsed = CreateTipSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('Invalid tip request', ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
            })),
          })
        );
      }

      const { creatorId, amount, assetCode, message, idempotencyKey } = parsed.data;

      const creator = await prisma.creator.findUnique({ where: { id: creatorId } });
      if (!creator) {
        return reply.status(404).send(formatError('Creator not found', ErrorCodes.NOT_FOUND));
      }

      const now = new Date();
      const freeze = await prisma.accountFreeze.findFirst({
        where: {
          creatorId: creator.id,
          resolved: false,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      });
      if (freeze) {
        return reply
          .status(403)
          .send(formatError('Creator account is frozen', ErrorCodes.FORBIDDEN));
      }

      const wallet = await prisma.wallet.findFirst({
        where: { userId: creator.userId, verified: true },
      });
      if (!wallet) {
        return reply
          .status(403)
          .send(formatError('Creator does not have a verified wallet', ErrorCodes.FORBIDDEN));
      }

      const asset = await prisma.stellarAsset.findFirst({
        where: { code: assetCode, enabled: true },
      });
      if (!asset) {
        return reply
          .status(400)
          .send(formatError('Asset is not supported', ErrorCodes.VALIDATION_ERROR));
      }

      let tip;
      try {
        tip = await prisma.tip.create({
          data: {
            fromUserId: actor.id,
            creatorId: creator.id,
            amount,
            assetCode: asset.code,
            assetId: asset.id,
            assetIssuer: asset.issuer ?? null,
            assetDecimals: asset.decimals,
            message: message ?? null,
            status: 'pending',
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        });
      } catch (error) {
        if (idempotencyKey && isUniqueViolation(error)) {
          const existing = await prisma.tip.findUnique({ where: { idempotencyKey } });
          if (existing) return reply.status(200).send(formatSuccess(existing));
        }
        throw error;
      }

      try {
        await enqueue({
          tipId: tip.id,
          fromUserId: actor.id,
          creatorId: creator.id,
          amount,
          assetCode: asset.code,
          assetIssuer: asset.issuer ?? null,
          assetDecimals: asset.decimals,
        });
      } catch (error) {
        // The tip row exists, but without a queued job it would sit pending
        // forever. Mark it failed so it is not mistaken for money in flight.
        logger.error({ tipId: tip.id }, 'Stellar submission could not be queued');
        try {
          await prisma.tip.update({ where: { id: tip.id }, data: { status: 'failed' } });
        } catch {
          // Keep the original error visible to the caller.
        }
        return reply.status(503).send(
          formatError(
            'Tip was saved but the Stellar submission could not be queued',
            ErrorCodes.SERVICE_UNAVAILABLE
          )
        );
      }

      return reply.status(201).send(formatSuccess(tip));
    });

    /**
     * Shared handler for the tip listing endpoints (#387): validated filters,
     * keyset pagination on (createdAt DESC, id DESC), newest first.
     */
    async function listTips(
      request: FastifyRequest,
      reply: FastifyReply,
      base: Prisma.TipWhereInput
    ) {
      const query = parseListQuery(request.query);
      if (!query.ok) {
        return reply.status(400).send(
          formatError('Invalid tip query', ErrorCodes.VALIDATION_ERROR, {
            issues: query.issues,
          })
        );
      }
      const where = buildListWhere(base, query.value);
      if (!where) {
        return reply.status(400).send(formatError('Invalid cursor', ErrorCodes.VALIDATION_ERROR));
      }

      const limit = query.value.limit ?? DEFAULT_LIST_LIMIT;
      const rows = await prisma.tip.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      });

      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const last = items[items.length - 1];
      return reply.status(200).send(
        formatSuccess({
          items,
          nextCursor:
            hasMore && last
              ? encodeCursor({ id: last.id, values: { createdAt: last.createdAt.getTime() } })
              : null,
          hasMore,
        })
      );
    }

    /**
     * GET /api/v1/tips — the caller's own tip history (authenticated),
     * filtered by status, amount range or date range.
     */
    app.get('/api/v1/tips', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      return listTips(request, reply, { fromUserId: actor.id });
    });

    /**
     * GET /api/v1/creators/:id/tips — a creator's public tip feed.
     * Only tips visible to readers are served.
     */
    app.get('/api/v1/creators/:id/tips', async (request, reply) => {
      const { id } = request.params as { id: string };
      const creator = await prisma.creator.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!creator) {
        return reply.status(404).send(formatError('Creator not found', ErrorCodes.NOT_FOUND));
      }
      return listTips(request, reply, { creatorId: creator.id, moderationState: 'visible' });
    });
  };
}

import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';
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
          requestId: request.id,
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
  };
}

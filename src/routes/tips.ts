import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { Horizon } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { config } from '../config/env';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';
import {
  enqueueStellarSubmission,
  type StellarSubmissionJobData,
} from '../lib/stellar-submission-queue';
import { estimateStellarTransactionFee } from '../lib/stellar/transactions';
import { TransactionService } from '../services/transaction.service';

type TipsPrisma = Pick<
  PrismaClient,
  'user' | 'creator' | 'accountFreeze' | 'wallet' | 'stellarAsset' | 'tip' | '$transaction'
>;

export interface TipsRouteDeps {
  /** Overridable for tests; defaults to the BullMQ queue. */
  enqueue?: (data: StellarSubmissionJobData) => Promise<void>;
  /** Most tips accepted by one batch request. */
  maxBatchSize?: number;
  /** Injectable for tests and alternate Stellar endpoints. */
  feeEstimator?: () => Promise<number>;
  /** Injectable transaction wrapper. */
  transactions?: TransactionService;
}

/** Largest single tip accepted, in units of the asset. */
export const MAX_TIP_AMOUNT = 1_000_000;

export const MAX_TIP_BATCH_SIZE = 100;

export const CreateTipSchema = z.object({
  creatorId: z.string().trim().min(1),
  amount: z.number().finite().positive().max(MAX_TIP_AMOUNT),
  assetCode: z.string().trim().min(1).max(12).default('USDC'),
  message: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

export type CreateTipInput = z.infer<typeof CreateTipSchema>;

async function defaultFeeEstimator(): Promise<number> {
  const horizon = new Horizon.Server(config.STELLAR_HORIZON_URL, {
    allowHttp: config.STELLAR_NETWORK === 'standalone',
  });
  return estimateStellarTransactionFee(horizon);
}

function withFee<T extends { amount: number }>(tip: T, fee: number) {
  return { ...tip, fee, totalAmount: tip.amount + fee };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/** Checks that the creator can receive a tip in the asset. */
async function checkRecipient(prisma: TipsPrisma, creatorId: string, assetCode: string) {
  const fail = (status: number, message: string, code: ErrorCode) => ({
    error: { status, message, code },
  });

  const creator = await prisma.creator.findUnique({ where: { id: creatorId } });
  if (!creator) return fail(404, 'Creator not found', ErrorCodes.NOT_FOUND);

  const now = new Date();
  const freeze = await prisma.accountFreeze.findFirst({
    where: {
      creatorId: creator.id,
      resolved: false,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
  });
  if (freeze) return fail(403, 'Creator account is frozen', ErrorCodes.FORBIDDEN);

  const wallet = await prisma.wallet.findFirst({
    where: { userId: creator.userId, verified: true },
  });
  if (!wallet) {
    return fail(403, 'Creator does not have a verified wallet', ErrorCodes.FORBIDDEN);
  }

  const asset = await prisma.stellarAsset.findFirst({
    where: { code: assetCode, enabled: true },
  });
  if (!asset) return fail(400, 'Asset is not supported', ErrorCodes.VALIDATION_ERROR);

  return { creator, asset };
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
  const maxBatchSize = deps.maxBatchSize ?? MAX_TIP_BATCH_SIZE;
  const feeEstimator = deps.feeEstimator ?? defaultFeeEstimator;
  const transactions = deps.transactions ?? new TransactionService(prisma);
  const BatchSchema = z.object({ tips: z.array(z.unknown()).min(1).max(maxBatchSize) });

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

      const recipient = await checkRecipient(prisma, creatorId, assetCode);
      if ('error' in recipient) {
        const { status, message: reason, code } = recipient.error;
        return reply.status(status).send(formatError(reason, code));
      }
      const { creator, asset } = recipient;

      let fee: number;
      try {
        fee = await feeEstimator();
      } catch (error) {
        logger.error({ error }, 'Stellar transaction fee could not be estimated');
        return reply
          .status(503)
          .send(formatError('Stellar fee estimate unavailable', ErrorCodes.SERVICE_UNAVAILABLE));
      }

      let tip;
      try {
        tip = await transactions.createTip({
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
        });
      } catch (error) {
        if (idempotencyKey && isUniqueViolation(error)) {
          const existing = await prisma.tip.findUnique({ where: { idempotencyKey } });
          if (existing) return reply.status(200).send(formatSuccess(withFee(existing, fee)));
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
          await transactions.markTipFailed(tip.id);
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

      return reply.status(201).send(formatSuccess(withFee(tip, fee)));
    });

    app.post('/api/v1/tips/preview', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;

      const parsed = CreateTipSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('Invalid tip preview request', ErrorCodes.VALIDATION_ERROR)
        );
      }
      const recipient = await checkRecipient(
        prisma,
        parsed.data.creatorId,
        parsed.data.assetCode
      );
      if ('error' in recipient) {
        const { status, message, code } = recipient.error;
        return reply.status(status).send(formatError(message, code));
      }

      let fee: number;
      try {
        fee = await feeEstimator();
      } catch (error) {
        logger.error({ error }, 'Stellar transaction fee could not be estimated');
        return reply
          .status(503)
          .send(formatError('Stellar fee estimate unavailable', ErrorCodes.SERVICE_UNAVAILABLE));
      }
      return reply.send(
        formatSuccess({
          amount: parsed.data.amount,
          assetCode: parsed.data.assetCode,
          fee,
          totalAmount: parsed.data.amount + fee,
        })
      );
    });

    /**
     * POST /api/v1/tips/batch — create up to `maxBatchSize` tips atomically.
     *
     * Every entry is validated first; if any is invalid nothing is created and
     * the response lists the errors by index. Submissions are queued, one job
     * per tip, after the transaction commits.
     */
    app.post('/api/v1/tips/batch', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;

      const batch = BatchSchema.safeParse(request.body ?? {});
      if (!batch.success) {
        return reply
          .status(400)
          .send(
            formatError(
              `Provide between 1 and ${maxBatchSize} tips in "tips"`,
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      const errors: { index: number; message: string }[] = [];
      const seenKeys = new Set<string>();
      const recipients = new Map<string, ReturnType<typeof checkRecipient>>();
      const accepted = [];

      for (const [index, entry] of batch.data.tips.entries()) {
        const parsed = CreateTipSchema.safeParse(entry);
        if (!parsed.success) {
          const message = parsed.error.issues
            .map((issue) => `${issue.path.join('.') || 'tip'}: ${issue.message}`)
            .join('; ');
          errors.push({ index, message });
          continue;
        }
        const input = parsed.data;
        if (input.idempotencyKey) {
          if (seenKeys.has(input.idempotencyKey)) {
            errors.push({ index, message: 'idempotencyKey is repeated within the batch' });
            continue;
          }
          seenKeys.add(input.idempotencyKey);
        }
        // Many tips often share a recipient, so each pair is looked up once.
        const cacheKey = JSON.stringify([input.creatorId, input.assetCode]);
        let lookup = recipients.get(cacheKey);
        if (!lookup) {
          lookup = checkRecipient(prisma, input.creatorId, input.assetCode);
          recipients.set(cacheKey, lookup);
        }
        const recipient = await lookup;
        if ('error' in recipient) {
          errors.push({ index, message: recipient.error.message });
          continue;
        }
        accepted.push({ input, ...recipient });
      }

      if (errors.length > 0) {
        return reply.status(400).send(
          formatError('Invalid tips in batch; no tips were created', ErrorCodes.VALIDATION_ERROR, {
            issues: errors,
          })
        );
      }

      let fee: number;
      try {
        fee = await feeEstimator();
      } catch (error) {
        logger.error({ error }, 'Stellar transaction fee could not be estimated');
        return reply
          .status(503)
          .send(formatError('Stellar fee estimate unavailable', ErrorCodes.SERVICE_UNAVAILABLE));
      }

      let tips;
      try {
        tips = await transactions.createTips(
          accepted.map(({ input, creator, asset }) => ({
            fromUserId: actor.id,
            creatorId: creator.id,
            amount: input.amount,
            assetCode: asset.code,
            assetId: asset.id,
            assetIssuer: asset.issuer ?? null,
            assetDecimals: asset.decimals,
            message: input.message ?? null,
            status: 'pending',
            ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          }))
        );
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        return reply
          .status(409)
          .send(
            formatError(
              'An idempotencyKey was already used; no tips were created',
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      const queueFailures: { index: number; tipId: string }[] = [];
      await Promise.all(
        tips.map(async (tip, index) => {
          const { input, creator, asset } = accepted[index]!;
          try {
            await enqueue({
              tipId: tip.id,
              fromUserId: actor.id,
              creatorId: creator.id,
              amount: input.amount,
              assetCode: asset.code,
              assetIssuer: asset.issuer ?? null,
              assetDecimals: asset.decimals,
              requestId: request.id,
            });
          } catch {
            logger.error({ tipId: tip.id }, 'Stellar submission could not be queued');
            queueFailures.push({ index, tipId: tip.id });
            tip.status = 'failed';
            try {
              await transactions.markTipFailed(tip.id);
            } catch {
              logger.error({ tipId: tip.id }, 'Unqueued tip could not be marked failed');
            }
          }
        })
      );

      // 503 only when nothing was queued; otherwise report the partial failure.
      const status = queueFailures.length === tips.length ? 503 : 201;
      return reply.status(status).send(
        formatSuccess({
          tips: tips.map((tip) => withFee(tip, fee)),
          queueFailures,
        })
      );
    });
  };
}

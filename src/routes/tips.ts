import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';
import { requestLocale, translate, translateValidationMessage, type Locale, type MessageKey } from '../i18n';
import { resolveTaxCalculator, type TaxCalculator } from '../lib/tax';
import { applyTipTax } from '../lib/tax-service';
import {
  enqueueStellarSubmission,
  type StellarSubmissionJobData,
} from '../lib/stellar-submission-queue';

type TipsPrisma = Pick<
  PrismaClient,
  'user' | 'creator' | 'accountFreeze' | 'wallet' | 'stellarAsset' | 'tip' | '$transaction'
>;

export interface TipsRouteDeps {
  /** Overridable for tests; defaults to the BullMQ queue. */
  enqueue?: (data: StellarSubmissionJobData) => Promise<void>;
  /** Most tips accepted by one batch request. */
  maxBatchSize?: number;
  /** Tax calculator used for per-transaction liability; defaults to Stripe Tax
   * when configured, otherwise the local rate table. */
  taxCalculator?: TaxCalculator;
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
  // Buyer tax residence for per-transaction liability calculation.
  taxCountry: z
    .string()
    .trim()
    .length(2, 'taxCountry must be a 2-letter country code')
    .transform((value) => value.toUpperCase())
    .optional(),
  taxRegion: z
    .string()
    .trim()
    .min(1, 'taxRegion must be 1-8 characters')
    .max(8, 'taxRegion must be 1-8 characters')
    .transform((value) => value.toUpperCase())
    .optional(),
});

export type CreateTipInput = z.infer<typeof CreateTipSchema>;

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/** Checks that the creator can receive a tip in the asset. */
async function checkRecipient(
  prisma: TipsPrisma,
  creatorId: string,
  assetCode: string
): Promise<
  | {
      error: {
        status: number;
        messageKey: MessageKey;
        code: ErrorCode;
      };
    }
  | {
      creator: Awaited<ReturnType<typeof prisma.creator.findUnique>>;
      asset: NonNullable<Awaited<ReturnType<typeof prisma.stellarAsset.findFirst>>>;
    }
> {
  const fail = (status: number, messageKey: MessageKey, code: ErrorCode) => ({
    error: { status, messageKey, code },
  });

  const creator = await prisma.creator.findUnique({ where: { id: creatorId } });
  if (!creator) return fail(404, 'tips.creator_not_found', ErrorCodes.NOT_FOUND);

  const now = new Date();
  const freeze = await prisma.accountFreeze.findFirst({
    where: {
      creatorId: creator.id,
      resolved: false,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
  });
  if (freeze) return fail(403, 'tips.creator_frozen', ErrorCodes.FORBIDDEN);

  const wallet = await prisma.wallet.findFirst({
    where: { userId: creator.userId, verified: true },
  });
  if (!wallet) {
    return fail(403, 'tips.creator_no_wallet', ErrorCodes.FORBIDDEN);
  }

  const asset = await prisma.stellarAsset.findFirst({
    where: { code: assetCode, enabled: true },
  });
  if (!asset) return fail(400, 'tips.asset_not_supported', ErrorCodes.VALIDATION_ERROR);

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
  const taxCalculator = deps.taxCalculator ?? resolveTaxCalculator();
  const BatchSchema = z.object({ tips: z.array(z.unknown()).min(1).max(maxBatchSize) });

  return async (app: FastifyInstance) => {
    app.post('/api/v1/tips', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      const locale: Locale = requestLocale(request, actor.language);

      const parsed = CreateTipSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError(translate(locale, 'tips.invalid_request'), ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: translateValidationMessage(locale, issue.message),
            })),
          })
        );
      }

      const { creatorId, amount, assetCode, message, idempotencyKey } = parsed.data;

      const recipient = await checkRecipient(prisma, creatorId, assetCode);
      if ('error' in recipient) {
        const { status, messageKey, code } = recipient.error;
        return reply.status(status).send(formatError(translate(locale, messageKey), code));
      }
      const { creator, asset } = recipient;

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

      // Per-transaction tax liability; failures leave the tip zero-taxed.
      const taxResult = await applyTipTax(prisma, taxCalculator, tip.id, {
        amount,
        currency: asset.code,
        country: parsed.data.taxCountry,
        region: parsed.data.taxRegion,
      });
      if (taxResult) {
        tip = {
          ...tip,
          taxAmount: taxResult.taxAmount,
          taxRateBps: taxResult.rateBps,
          taxJurisdiction: taxResult.jurisdiction,
          ...(taxResult.calculationRef ? { taxCalculationRef: taxResult.calculationRef } : {}),
        };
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
            translate(locale, 'tips.queue_failed'),
            ErrorCodes.SERVICE_UNAVAILABLE
          )
        );
      }

      return reply.status(201).send(formatSuccess(tip));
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
      const locale = requestLocale(request, actor.language);

      const batch = BatchSchema.safeParse(request.body ?? {});
      if (!batch.success) {
        return reply
          .status(400)
          .send(
            formatError(
              translate(locale, 'tips.batch_size', { max: maxBatchSize }),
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
            .map((issue) => `${issue.path.join('.') || 'tip'}: ${translateValidationMessage(locale, issue.message)}`)
            .join('; ');
          errors.push({ index, message });
          continue;
        }
        const input = parsed.data;
        if (input.idempotencyKey) {
          if (seenKeys.has(input.idempotencyKey)) {
            errors.push({
              index,
              message: translate(locale, 'tips.idempotency_repeated'),
            });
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
          errors.push({ index, message: translate(locale, recipient.error.messageKey) });
          continue;
        }
        accepted.push({ input, ...recipient });
      }

      if (errors.length > 0) {
        return reply.status(400).send(
          formatError(translate(locale, 'tips.batch_invalid'), ErrorCodes.VALIDATION_ERROR, {
            issues: errors,
          })
        );
      }

      let tips;
      try {
        tips = await prisma.$transaction(
          accepted.map(({ input, creator, asset }) =>
            prisma.tip.create({
              data: {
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
              },
            })
          )
        );
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        return reply
          .status(409)
          .send(
            formatError(
              translate(locale, 'tips.idempotency_conflict'),
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      // Per-transaction tax liability for every created tip.
      await Promise.all(
        tips.map(async (tip, index) => {
          const { input, asset } = accepted[index]!;
          const taxResult = await applyTipTax(prisma, taxCalculator, tip.id, {
            amount: input.amount,
            currency: asset.code,
            country: input.taxCountry,
            region: input.taxRegion,
          });
          if (taxResult) {
            Object.assign(tip, {
              taxAmount: taxResult.taxAmount,
              taxRateBps: taxResult.rateBps,
              taxJurisdiction: taxResult.jurisdiction,
              ...(taxResult.calculationRef ? { taxCalculationRef: taxResult.calculationRef } : {}),
            });
          }
        })
      );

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
              await prisma.tip.update({ where: { id: tip.id }, data: { status: 'failed' } });
            } catch {
              logger.error({ tipId: tip.id }, 'Unqueued tip could not be marked failed');
            }
          }
        })
      );

      // 503 only when nothing was queued; otherwise report the partial failure.
      const status = queueFailures.length === tips.length ? 503 : 201;
      return reply.status(status).send(formatSuccess({ tips, queueFailures }));
    });
  };
}

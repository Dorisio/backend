import type { FastifyInstance } from 'fastify';
import type { PayoutStatus, PrismaClient } from '@prisma/client';
import { config } from '../config/env';
import { formatError, formatSuccess } from '../types/response';
import { resolveActor } from '../utils/actor';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';
import { findActiveFreeze } from './creator-operations';
import { isValidStellarPublicKey } from './wallets';

export const DEFAULT_PAYOUT_VERIFICATION_THRESHOLD = 500;
const VALID_PAYOUT_STATUSES = new Set<PayoutStatus>(['pending', 'processing', 'completed', 'failed']);
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

export type PayoutPrisma = Pick<PrismaClient, 'user' | 'creator' | 'accountFreeze' | 'payout'> &
  Partial<Pick<PrismaClient, 'payoutStatusLog' | 'wallet'>>;

export interface PayoutRouteOptions {
  minPayoutAmount?: number;
  verificationThreshold?: number;
}

function parsePositiveInt(value: unknown, fallback: number, max?: number): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return max !== undefined ? Math.min(parsed, max) : parsed;
}

export function payoutRoutes(prisma: PayoutPrisma, options: PayoutRouteOptions = {}) {
  const minPayoutAmount = options.minPayoutAmount ?? config.MIN_PAYOUT_AMOUNT;
  const verificationThreshold =
    options.verificationThreshold ?? DEFAULT_PAYOUT_VERIFICATION_THRESHOLD;

  return async (app: FastifyInstance) => {
    // ── Issue #372: Request Payout ───────────────────────────────────────────
    app.post('/api/v1/payouts/request', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const creator = await prisma.creator.findUnique({ where: { userId: actor.id } });
      if (!creator) {
        return reply
          .status(404)
          .send(formatError('Creator profile not found', ErrorCodes.NOT_FOUND));
      }

      // Check creator is not frozen (issue #23)
      const activeFreeze = await findActiveFreeze(prisma, creator.id);
      if (activeFreeze) {
        logger.warn(
          { creatorId: creator.id, freezeId: activeFreeze.id, action: 'payout.request' },
          'Freeze enforcement rejected payout request'
        );
        return reply.status(403).send(
          formatError('Creator account is currently frozen', ErrorCodes.FORBIDDEN, {
            reason: activeFreeze.reason,
            expiresAt: activeFreeze.expiresAt?.toISOString() ?? null,
          })
        );
      }

      const body = (request.body ?? {}) as Record<string, unknown>;
      const amount = Number(body.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return reply
          .status(400)
          .send(formatError('A positive numeric amount is required', ErrorCodes.VALIDATION_ERROR));
      }

      if (amount < minPayoutAmount) {
        return reply.status(400).send(
          formatError(
            `Payout amount must be at least ${minPayoutAmount}`,
            ErrorCodes.VALIDATION_ERROR,
            {
              minPayoutAmount,
              requestedAmount: amount,
            }
          )
        );
      }

      // Check verified if amount exceeds threshold (issue #24)
      if (amount > verificationThreshold && !creator.verified) {
        return reply.status(403).send(
          formatError(
            `Creator verification is required for payouts exceeding ${verificationThreshold}`,
            ErrorCodes.FORBIDDEN,
            {
              verificationThreshold,
              requestedAmount: amount,
            }
          )
        );
      }

      let walletAddress = [body.walletAddress, body.destination, body.address].find(
        (value): value is string => typeof value === 'string' && value.trim().length > 0
      )?.trim();

      if (!walletAddress && prisma.wallet?.findFirst) {
        const verifiedWallet = await prisma.wallet.findFirst({
          where: { userId: actor.id, verified: true },
          orderBy: { createdAt: 'desc' },
        });
        walletAddress = verifiedWallet?.publicKey;
      }

      if (!walletAddress) {
        return reply
          .status(400)
          .send(formatError('walletAddress is required', ErrorCodes.VALIDATION_ERROR));
      }

      if (!isValidStellarPublicKey(walletAddress)) {
        return reply
          .status(400)
          .send(
            formatError(
              'walletAddress must be a valid Stellar Ed25519 public key',
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      const payout = await prisma.payout.create({
        data: {
          creatorId: creator.id,
          amount,
          walletAddress,
          status: 'pending',
        },
      });

      let initialLog: unknown = null;
      if (prisma.payoutStatusLog?.create) {
        initialLog = await prisma.payoutStatusLog.create({
          data: {
            payoutId: payout.id,
            fromStatus: null,
            toStatus: 'pending',
            reason: 'Payout requested',
          },
        });
      }

      logger.info(
        { creatorId: creator.id, payoutId: payout.id, amount },
        'Creator payout requested'
      );

      return reply.status(201).send(
        formatSuccess({
          ...payout,
          statusHistory: initialLog ? [initialLog] : [],
        })
      );
    });

    // ── Issue #372: Payout History ───────────────────────────────────────────
    app.get('/api/v1/payouts/history', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const creator = await prisma.creator.findUnique({ where: { userId: actor.id } });
      if (!creator) {
        return reply
          .status(404)
          .send(formatError('Creator profile not found', ErrorCodes.NOT_FOUND));
      }

      const query = (request.query ?? {}) as Record<string, unknown>;
      const page = parsePositiveInt(query.page, 1);
      const pageSize = parsePositiveInt(query.pageSize ?? query.limit, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);

      let statusFilter: PayoutStatus | undefined;
      if (query.status !== undefined && String(query.status).trim().length > 0) {
        const candidate = String(query.status).trim() as PayoutStatus;
        if (!VALID_PAYOUT_STATUSES.has(candidate)) {
          return reply
            .status(400)
            .send(
              formatError(
                'status must be one of: pending, processing, completed, failed',
                ErrorCodes.VALIDATION_ERROR
              )
            );
        }
        statusFilter = candidate;
      }

      const where = {
        creatorId: creator.id,
        ...(statusFilter ? { status: statusFilter } : {}),
      };

      const [payouts, total] = await Promise.all([
        prisma.payout.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          include: {
            statusHistory: {
              orderBy: { createdAt: 'asc' },
            },
          },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        prisma.payout.count({ where }),
      ]);

      const totalPages = Math.max(1, Math.ceil(total / pageSize));

      return reply.status(200).send(
        formatSuccess({
          payouts,
          pagination: {
            total,
            page,
            pageSize,
            totalPages,
            hasNext: page < totalPages,
            hasPrev: page > 1,
          },
        })
      );
    });
  };
}

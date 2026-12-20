import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { UserRole, hasAnyRole, isAdmin } from '../utils/roles';
import { requireAdmin, resolveActor } from '../utils/actor';
import { logger } from '../utils/logger';

/**
 * Referral code management (#356).
 *
 * The schema allows one code per user (`ReferralCode.userId` is unique), so a
 * creator generates their code once; a second request returns 409 with the
 * existing code. Admins can lock a code (soft fraud-lock) without deleting its
 * referral history.
 */

/**
 * Unambiguous, URL-safe alphabet: digits 2-9 and upper-case letters without
 * I, L and O (31 symbols). Codes are therefore easy to read aloud and type.
 */
export const REFERRAL_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const REFERRAL_CODE_MIN_LENGTH = 8;
export const REFERRAL_CODE_MAX_LENGTH = 12;
export const REFERRAL_CODE_DEFAULT_LENGTH = 10;
export const MAX_LOCK_REASON_LENGTH = 500;
const MAX_GENERATION_ATTEMPTS = 5;

const ALPHABET_SIZE = REFERRAL_CODE_ALPHABET.length;

/** Generates a random referral code of `length` characters (8-12). */
export function generateReferralCode(length: number = REFERRAL_CODE_DEFAULT_LENGTH): string {
  if (!Number.isInteger(length) || length < REFERRAL_CODE_MIN_LENGTH || length > REFERRAL_CODE_MAX_LENGTH) {
    throw new RangeError(
      `Referral code length must be an integer between ${REFERRAL_CODE_MIN_LENGTH} and ${REFERRAL_CODE_MAX_LENGTH}`,
    );
  }
  // Rejection sampling keeps the distribution uniform for any alphabet size.
  const limit = 256 - (256 % ALPHABET_SIZE);
  let code = '';
  while (code.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= limit) continue;
      code += REFERRAL_CODE_ALPHABET[byte % ALPHABET_SIZE];
      if (code.length === length) break;
    }
  }
  return code;
}

export const REFERRAL_CODE_PATTERN = new RegExp(
  `^[${REFERRAL_CODE_ALPHABET}]{${REFERRAL_CODE_MIN_LENGTH},${REFERRAL_CODE_MAX_LENGTH}}$`,
);

type ReferralPrisma = Pick<PrismaClient, 'referralCode' | 'referralTier' | 'user'>;

interface UniqueViolation {
  code: 'P2002';
  meta?: { target?: string[] | string };
}

function uniqueViolationOn(error: unknown, field: string): boolean {
  if (!error || typeof error !== 'object' || (error as { code?: unknown }).code !== 'P2002') return false;
  const target = (error as UniqueViolation).meta?.target;
  if (Array.isArray(target)) return target.includes(field);
  return typeof target === 'string' && target.includes(field);
}

const codeSelect = {
  id: true,
  userId: true,
  code: true,
  tierId: true,
  tier: { select: { id: true, name: true, commissionRate: true } },
  isActive: true,
  lockedAt: true,
  lockReason: true,
  usageCount: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * Records one use of a referral code: atomically increments `usageCount` only
 * while the code is active and not locked. Returns the code's id, or `null`
 * when the code does not exist, is inactive or is locked.
 *
 * Call this from the sign-up flow when a referee redeems a code.
 */
export async function recordReferralCodeUse(
  prisma: Pick<PrismaClient, 'referralCode'>,
  code: string,
): Promise<string | null> {
  const normalized = code.trim().toUpperCase();
  if (!REFERRAL_CODE_PATTERN.test(normalized)) return null;
  const result = await prisma.referralCode.updateMany({
    where: { code: normalized, isActive: true, lockedAt: null },
    data: { usageCount: { increment: 1 } },
  });
  if (result.count === 0) return null;
  const row = await prisma.referralCode.findUnique({ where: { code: normalized }, select: { id: true } });
  return row?.id ?? null;
}

export function referralCodeRoutes(prisma: ReferralPrisma) {
  return async (app: FastifyInstance) => {
    /**
     * Generate the caller's referral code. Creators only.
     * Body (optional): { length?: 8-12 }. The default referral tier is assigned.
     */
    app.post('/api/v1/referral-codes', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;
      if (actor.role !== UserRole.CREATOR) {
        return reply
          .status(403)
          .send(formatError('Only creators can generate referral codes', ErrorCodes.FORBIDDEN));
      }

      const body = (request.body ?? {}) as { length?: unknown; tierId?: unknown };
      if (body.tierId !== undefined) {
        return reply
          .status(400)
          .send(formatError('tierId cannot be chosen; the default referral tier is assigned', ErrorCodes.VALIDATION_ERROR));
      }
      const length = body.length === undefined ? REFERRAL_CODE_DEFAULT_LENGTH : Number(body.length);
      if (!Number.isInteger(length) || length < REFERRAL_CODE_MIN_LENGTH || length > REFERRAL_CODE_MAX_LENGTH) {
        return reply
          .status(400)
          .send(formatError(
            `length must be an integer between ${REFERRAL_CODE_MIN_LENGTH} and ${REFERRAL_CODE_MAX_LENGTH}`,
            ErrorCodes.VALIDATION_ERROR,
          ));
      }

      const existing = await prisma.referralCode.findUnique({ where: { userId: actor.id }, select: codeSelect });
      if (existing) {
        return reply
          .status(409)
          .send(formatError('You already have a referral code', ErrorCodes.CONFLICT, { referralCode: existing }));
      }

      const defaultTier = await prisma.referralTier.findFirst({
        where: { isDefault: true },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });

      for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt++) {
        try {
          const created = await prisma.referralCode.create({
            data: { userId: actor.id, code: generateReferralCode(length), tierId: defaultTier?.id ?? null },
            select: codeSelect,
          });
          return reply.status(201).send(formatSuccess(created));
        } catch (error) {
          if (uniqueViolationOn(error, 'userId')) {
            // A concurrent request from the same creator won the race.
            const current = await prisma.referralCode.findUnique({ where: { userId: actor.id }, select: codeSelect });
            return reply
              .status(409)
              .send(formatError('You already have a referral code', ErrorCodes.CONFLICT, { referralCode: current }));
          }
          if (uniqueViolationOn(error, 'code')) {
            logger.warn({ attempt }, 'Referral code collision, regenerating');
            continue;
          }
          throw error;
        }
      }

      logger.error({ userId: actor.id }, 'Could not generate a unique referral code');
      return reply
        .status(503)
        .send(formatError('Could not generate a unique referral code, please retry', ErrorCodes.SERVICE_UNAVAILABLE));
    });

    /**
     * List referral codes, newest first. Creators see only their own codes;
     * admins may pass ?userId= to inspect another user's codes.
     */
    app.get('/api/v1/referral-codes', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;
      if (!hasAnyRole(actor.role, [UserRole.CREATOR, UserRole.ADMIN])) {
        return reply
          .status(403)
          .send(formatError('Only creators can manage referral codes', ErrorCodes.FORBIDDEN));
      }

      const query = request.query as { userId?: unknown };
      let userId = actor.id;
      if (query.userId !== undefined) {
        if (typeof query.userId !== 'string' || query.userId.length === 0) {
          return reply.status(400).send(formatError('userId must be a non-empty string', ErrorCodes.VALIDATION_ERROR));
        }
        if (query.userId !== actor.id && !isAdmin(actor.role)) {
          return reply
            .status(403)
            .send(formatError('You can only view your own referral codes', ErrorCodes.FORBIDDEN));
        }
        userId = query.userId;
      }

      const codes = await prisma.referralCode.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        select: codeSelect,
      });
      return reply.send(formatSuccess({ referralCodes: codes }));
    });

    /**
     * Lock a referral code (admin). Body: { reason: string }.
     * Sets isActive=false, lockedAt and lockReason; referral history is kept.
     */
    app.post('/api/v1/referral-codes/:id/lock', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { reason?: unknown };

      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (reason.length === 0 || reason.length > MAX_LOCK_REASON_LENGTH) {
        return reply
          .status(400)
          .send(formatError(`reason is required (1-${MAX_LOCK_REASON_LENGTH} characters)`, ErrorCodes.VALIDATION_ERROR));
      }

      const existing = await prisma.referralCode.findUnique({ where: { id }, select: { id: true, lockedAt: true } });
      if (!existing) return reply.status(404).send(formatError('Referral code not found', ErrorCodes.NOT_FOUND));

      const result = await prisma.referralCode.updateMany({
        where: { id, lockedAt: null },
        data: { isActive: false, lockedAt: new Date(), lockReason: reason },
      });
      if (result.count === 0) {
        return reply
          .status(409)
          .send(formatError('Referral code is already locked', ErrorCodes.CONFLICT, { lockedAt: existing.lockedAt }));
      }

      const locked = await prisma.referralCode.findUnique({ where: { id }, select: codeSelect });
      logger.info({ referralCodeId: id, actorId: actor.id, reason }, 'Referral code locked');
      return reply.send(formatSuccess(locked));
    });
  };
}

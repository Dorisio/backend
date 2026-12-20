import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';

type CreatorRegistrationPrisma = Pick<
  PrismaClient,
  'user' | 'creator' | 'auditLog' | '$transaction'
>;

export const USERNAME_PATTERN = /^[a-z0-9_]{3,30}$/i;

export const RegisterCreatorSchema = z
  .object({
    username: z
      .string()
      .trim()
      .regex(USERNAME_PATTERN, 'username must be 3-30 characters: letters, numbers or underscore'),
    displayName: z.string().trim().min(1).max(100).optional(),
    bio: z.string().trim().max(500).optional(),
  })
  .strict();

function uniqueViolationTarget(error: unknown): string[] | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, meta } = error as { code?: unknown; meta?: { target?: unknown } };
  if (code !== 'P2002') return null;
  const target = meta?.target;
  if (Array.isArray(target)) return target.map(String);
  if (typeof target === 'string') return [target];
  return [];
}

function creatorWithEarnings(creator: {
  id: string;
  userId: string;
  username: string;
  displayName: string | null;
  bio: string | null;
  avatar: string | null;
  verified: boolean;
  isPublic: boolean;
  totalEarnings: number;
  pendingBalance: number;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: creator.id,
    userId: creator.userId,
    username: creator.username,
    displayName: creator.displayName,
    bio: creator.bio,
    avatar: creator.avatar,
    verified: creator.verified,
    isPublic: creator.isPublic,
    createdAt: creator.createdAt,
    updatedAt: creator.updatedAt,
    earnings: {
      totalEarnings: creator.totalEarnings,
      pendingBalance: creator.pendingBalance,
    },
  };
}

const usernameTaken = () => formatError('Username is already taken', ErrorCodes.CONFLICT);
const alreadyCreator = () =>
  formatError('User is already registered as a creator', ErrorCodes.CONFLICT);

/** POST /api/v1/creators — register the authenticated caller as a creator. */
export function creatorRegistrationRoutes(prisma: CreatorRegistrationPrisma) {
  return async (app: FastifyInstance) => {
    app.post('/api/v1/creators', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const parsed = RegisterCreatorSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('Invalid creator registration', ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
            })),
          })
        );
      }
      const { username, displayName, bio } = parsed.data;

      if (await prisma.creator.findUnique({ where: { userId: actor.id } })) {
        return reply.status(409).send(alreadyCreator());
      }
      if (await prisma.creator.findUnique({ where: { username } })) {
        return reply.status(409).send(usernameTaken());
      }

      try {
        const creator = await prisma.$transaction(async (tx) => {
          const created = await tx.creator.create({
            data: {
              userId: actor.id,
              username,
              displayName: displayName ?? null,
              bio: bio || null,
              verified: false,
              isPublic: true,
            },
          });
          await tx.auditLog.create({
            data: {
              userId: actor.id,
              action: 'creator.registered',
              resource: 'creator',
              resourceId: created.id,
              changes: { username, displayName: displayName ?? null, bio: bio || null },
              requestId: request.id,
            },
          });
          return created;
        });
        return reply.status(201).send(formatSuccess(creatorWithEarnings(creator)));
      } catch (error) {
        const target = uniqueViolationTarget(error);
        if (target === null) throw error;
        if (target.some((field) => field.includes('userId'))) {
          return reply.status(409).send(alreadyCreator());
        }
        return reply.status(409).send(usernameTaken());
      }
    });
  };
}

import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requestLocale, translate, translateValidationMessage } from '../i18n';

type MePrisma = Pick<PrismaClient, 'user' | 'auditLog' | '$transaction'>;

export const MAX_NAME_LENGTH = 100;
export const MAX_BIO_LENGTH = 500;

export const UpdateProfileSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(MAX_NAME_LENGTH)
      .regex(/^[A-Za-z0-9 ]+$/, 'name may only contain letters, numbers and spaces'),
    bio: z.string().trim().max(MAX_BIO_LENGTH).nullable(),
    avatar: z.string().trim().url().nullable(),
  })
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, {
    message: 'At least one of name, bio or avatar is required',
  });

export const profileSelect = {
  id: true,
  email: true,
  name: true,
  bio: true,
  avatar: true,
  language: true,
  createdAt: true,
} as const;

/** GET and PATCH /api/v1/me — the authenticated caller's own profile. */
export function meRoutes(prisma: MePrisma) {
  return async (app: FastifyInstance) => {
    app.get('/api/v1/me', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const user = await prisma.user.findUnique({ where: { id: actor.id }, select: profileSelect });
      if (!user) {
        return reply.status(401).send(
          formatError(
            translate(requestLocale(request, actor.language), ErrorCodes.UNAUTHORIZED),
            ErrorCodes.UNAUTHORIZED
          )
        );
      }
      return reply.send(formatSuccess(user));
    });

    app.patch('/api/v1/me', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const parsed = UpdateProfileSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        const locale = requestLocale(request, actor.language);
        return reply.status(400).send(
          formatError(translate(locale, 'me.invalid_profile_update'), ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: translateValidationMessage(locale, issue.message),
            })),
          })
        );
      }

      const data = {
        ...parsed.data,
        ...(parsed.data.bio === '' ? { bio: null } : {}),
      };

      const user = await prisma.$transaction(async (tx) => {
        const updated = await tx.user.update({
          where: { id: actor.id },
          data,
          select: profileSelect,
        });
        await tx.auditLog.create({
          data: {
            userId: actor.id,
            action: 'user.profile_updated',
            resource: 'user',
            resourceId: actor.id,
            changes: data,
            requestId: request.id,
          },
        });
        return updated;
      });

      return reply.send(formatSuccess(user));
    });
  };
}

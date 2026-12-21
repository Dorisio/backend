import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { comparePasswords, hashPassword } from '../utils/password';
import { passwordSchema } from '../utils/password-policy';
import { requireAuth, type AuthPrisma } from '../lib/auth-tokens';
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  requestLocale,
  translate,
  translateValidationMessage,
} from '../i18n';

const changePasswordSchema = z
  .object({
    oldPassword: z.string().min(1, 'oldPassword is required'),
    newPassword: passwordSchema,
    confirmPassword: z.string().min(1, 'confirmPassword is required'),
  })
  .refine((b) => b.newPassword === b.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  });

const languageSchema = z.object({
  language: z.enum(SUPPORTED_LOCALES),
});

type SettingsPrisma = AuthPrisma & Pick<PrismaClient, 'auditLog' | '$transaction'>;

export function settingsRoutes(prisma: SettingsPrisma) {
  return async (app: FastifyInstance) => {
    app.post('/api/v1/settings/password', async (request, reply) => {
      const auth = await requireAuth(prisma, request, reply);
      if (!auth) return reply;

      const parsed = changePasswordSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        const locale = requestLocale(request, auth.language);
        return reply.status(400).send(
          formatError(translate(locale, ErrorCodes.VALIDATION_ERROR), ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: translateValidationMessage(locale, i.message),
            })),
          })
        );
      }
      const { oldPassword, newPassword } = parsed.data;

      const user = await prisma.user.findUnique({
        where: { id: auth.userId },
        select: { id: true, password: true, language: true },
      });
      const locale = requestLocale(request, user?.language ?? auth.language);
      if (!user || !(await comparePasswords(oldPassword, user.password))) {
        return reply
          .status(400)
          .send(
            formatError(
              translate(locale, 'settings.current_password_incorrect'),
              ErrorCodes.BAD_REQUEST
            )
          );
      }
      if (await comparePasswords(newPassword, user.password)) {
        return reply
          .status(400)
          .send(
            formatError(
              translate(locale, 'settings.new_password_must_differ'),
              ErrorCodes.BAD_REQUEST
            )
          );
      }

      const passwordHash = await hashPassword(newPassword);
      await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: user.id },
          data: { password: passwordHash, authVersion: { increment: 1 } },
        });
        await tx.session.updateMany({
          where: { userId: user.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.auditLog.create({
          data: {
            userId: user.id,
            action: 'user.password_change',
            resource: 'user',
            resourceId: user.id,
            changes: { sessionsRevoked: true },
            ipAddress: request.ip,
            requestId: request.id,
          },
        });
      });

      return reply.status(204).send();
    });

    /**
     * GET /api/v1/settings/language — the caller's language preference and
     * the locales the API supports.
     */
    app.get('/api/v1/settings/language', async (request, reply) => {
      const auth = await requireAuth(prisma, request, reply);
      if (!auth) return reply;

      const user = await prisma.user.findUnique({
        where: { id: auth.userId },
        select: { language: true },
      });

      return reply.send(
        formatSuccess({
          language: user?.language ?? DEFAULT_LOCALE,
          supportedLocales: SUPPORTED_LOCALES,
        })
      );
    });

    /**
     * PATCH /api/v1/settings/language — store the caller's language
     * preference. Every subsequent response for that user is localized with
     * it, taking precedence over the Accept-Language header.
     */
    app.patch('/api/v1/settings/language', async (request, reply) => {
      const auth = await requireAuth(prisma, request, reply);
      if (!auth) return reply;

      const parsed = languageSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        const locale = requestLocale(request, auth.language);
        return reply.status(400).send(
          formatError(translate(locale, ErrorCodes.VALIDATION_ERROR), ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: translateValidationMessage(locale, i.message),
            })),
          })
        );
      }

      const language = parsed.data.language;
      await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: auth.userId },
          data: { language },
        });
        await tx.auditLog.create({
          data: {
            userId: auth.userId,
            action: 'user.language_change',
            resource: 'user',
            resourceId: auth.userId,
            changes: { language },
            ipAddress: request.ip,
            requestId: request.id,
          },
        });
      });

      return reply.send(formatSuccess({ language }));
    });
  };
}

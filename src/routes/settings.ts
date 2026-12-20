import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { formatError } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { comparePasswords, hashPassword } from '../utils/password';
import { passwordSchema } from '../utils/password-policy';
import { requireAuth, type AuthPrisma } from '../lib/auth-tokens';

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

type SettingsPrisma = AuthPrisma & Pick<PrismaClient, 'auditLog' | '$transaction'>;

export function settingsRoutes(prisma: SettingsPrisma) {
  return async (app: FastifyInstance) => {
    app.post('/api/v1/settings/password', async (request, reply) => {
      const auth = await requireAuth(prisma, request, reply);
      if (!auth) return reply;

      const parsed = changePasswordSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('The request data is invalid', ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          })
        );
      }
      const { oldPassword, newPassword } = parsed.data;

      const user = await prisma.user.findUnique({
        where: { id: auth.userId },
        select: { id: true, password: true },
      });
      if (!user || !(await comparePasswords(oldPassword, user.password))) {
        return reply
          .status(400)
          .send(formatError('Current password is incorrect', ErrorCodes.BAD_REQUEST));
      }
      if (await comparePasswords(newPassword, user.password)) {
        return reply
          .status(400)
          .send(
            formatError(
              'New password must differ from the current password',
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
  };
}

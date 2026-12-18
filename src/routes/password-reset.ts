import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { config } from '../config/env';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';
import { hashPassword } from '../utils/password';

/** Default password reset token TTL: 2 hours (#369). */
export const DEFAULT_PASSWORD_RESET_TTL_MS = 2 * 60 * 60 * 1000;

export interface PasswordResetEmailPayload {
  to: string;
  token: string;
  resetUrl: string;
  expiresAt: Date;
}

export type PasswordResetEmailSender = (
  payload: PasswordResetEmailPayload
) => Promise<void> | void;

export interface PasswordResetRoutesOptions {
  /** Token lifetime in milliseconds (defaults to 2 hours). */
  tokenTtlMs?: number;
  /** Base frontend URL used to build the password reset link. */
  frontendUrl?: string;
  /** Injectable email transport for dispatching reset links. */
  sendResetEmail?: PasswordResetEmailSender;
}

type PasswordResetPrisma = Pick<PrismaClient, 'user' | 'passwordResetToken' | 'auditLog'>;

const ForgotPasswordSchema = z.object({
  email: z.string().trim().email('A valid email address is required'),
});

const ResetPasswordSchema = z
  .object({
    token: z.string().trim().min(1, 'Reset token is required'),
    newPassword: z
      .string()
      .min(8, 'Password must be at least 8 characters long')
      .max(128, 'Password must be at most 128 characters long')
      .optional(),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters long')
      .max(128, 'Password must be at most 128 characters long')
      .optional(),
  })
  .refine((data) => Boolean(data.newPassword || data.password), {
    message: 'newPassword is required',
    path: ['newPassword'],
  });

/** Computes the SHA-256 hex digest stored in `PasswordResetToken.token`. */
export function hashResetToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

async function defaultSendResetEmail(payload: PasswordResetEmailPayload): Promise<void> {
  // Never log the raw reset token or URL containing it.
  logger.info(
    { to: payload.to, expiresAt: payload.expiresAt.toISOString() },
    'Password reset email dispatched'
  );
}

/**
 * Password reset workflow endpoints (#369):
 * - `POST /api/v1/auth/forgot-password`
 * - `POST /api/v1/auth/reset-password`
 */
export function passwordResetRoutes(
  prisma: PasswordResetPrisma,
  options: PasswordResetRoutesOptions = {}
) {
  const tokenTtlMs = options.tokenTtlMs ?? DEFAULT_PASSWORD_RESET_TTL_MS;
  const frontendUrl = (options.frontendUrl ?? config.FRONTEND_URL).replace(/\/+$/, '');
  const sendResetEmail = options.sendResetEmail ?? defaultSendResetEmail;

  return async (app: FastifyInstance) => {
    app.post('/api/v1/auth/forgot-password', async (request, reply) => {
      const parsed = ForgotPasswordSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('Invalid email address', ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues,
          })
        );
      }

      const normalizedEmail = parsed.data.email.toLowerCase();
      const user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
        select: { id: true, email: true },
      });

      if (user) {
        const rawToken = randomBytes(32).toString('hex');
        const tokenHash = hashResetToken(rawToken);
        const expiresAt = new Date(Date.now() + tokenTtlMs);

        await prisma.passwordResetToken.create({
          data: {
            email: user.email,
            userId: user.id,
            token: tokenHash,
            expiresAt,
            used: false,
          },
        });

        const resetUrl = `${frontendUrl}/reset-password?token=${encodeURIComponent(rawToken)}`;
        await sendResetEmail({
          to: user.email,
          token: rawToken,
          resetUrl,
          expiresAt,
        });

        await prisma.auditLog.create({
          data: {
            userId: user.id,
            action: 'password.reset_requested',
            resource: 'user',
            resourceId: user.id,
            ipAddress: request.ip,
            changes: { expiresAt: expiresAt.toISOString() },
          },
        });

        logger.info({ userId: user.id }, 'Password reset token generated');
      }

      // Always return a generic response to avoid email enumeration.
      return reply.status(200).send(
        formatSuccess({
          message: 'If an account with that email exists, a password reset link has been sent.',
          expiresInSeconds: Math.floor(tokenTtlMs / 1000),
        })
      );
    });

    app.post('/api/v1/auth/reset-password', async (request, reply) => {
      const parsed = ResetPasswordSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('Invalid password reset payload', ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues,
          })
        );
      }

      const rawToken = parsed.data.token;
      const newPassword = (parsed.data.newPassword ?? parsed.data.password)!;
      const tokenHash = hashResetToken(rawToken);

      const record = await prisma.passwordResetToken.findUnique({
        where: { token: tokenHash },
      });

      if (!record || record.used || record.expiresAt <= new Date()) {
        logger.warn({ ip: request.ip }, 'Password reset rejected: invalid, used, or expired token');
        return reply
          .status(400)
          .send(formatError('Invalid or expired password reset token', ErrorCodes.BAD_REQUEST));
      }

      const user = record.userId
        ? await prisma.user.findUnique({ where: { id: record.userId }, select: { id: true } })
        : await prisma.user.findUnique({ where: { email: record.email }, select: { id: true } });

      if (!user) {
        return reply
          .status(400)
          .send(formatError('Invalid or expired password reset token', ErrorCodes.BAD_REQUEST));
      }

      const hashedPassword = await hashPassword(newPassword);

      await prisma.user.update({
        where: { id: user.id },
        data: {
          password: hashedPassword,
          authVersion: { increment: 1 },
        },
      });

      await prisma.passwordResetToken.update({
        where: { id: record.id },
        data: { used: true },
      });

      await prisma.auditLog.create({
        data: {
          userId: user.id,
          action: 'password.reset_completed',
          resource: 'user',
          resourceId: user.id,
          ipAddress: request.ip,
          changes: { tokenId: record.id },
        },
      });

      logger.info({ userId: user.id, tokenId: record.id }, 'Password reset completed');

      return reply.status(200).send(
        formatSuccess({
          reset: true,
          message: 'Password has been reset successfully.',
        })
      );
    });
  };
}

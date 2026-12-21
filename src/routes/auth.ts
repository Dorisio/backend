import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { hashPassword } from '../utils/password';
import { passwordSchema } from '../utils/password-policy';
import { logger } from '../utils/logger';
import {
  bearerToken,
  expiryOf,
  rotateRefreshToken,
  verifyToken,
  type AuthPrisma,
} from '../lib/auth-tokens';

const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email('Invalid email address').max(254),
  password: passwordSchema,
  name: z.string().trim().min(1).max(100).optional(),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1, 'refreshToken is required'),
});

type AuthRoutesPrisma = AuthPrisma &
  Pick<PrismaClient, 'verificationToken' | 'auditLog' | '$transaction'>;

function validationError(error: z.ZodError) {
  return formatError('The request data is invalid', ErrorCodes.VALIDATION_ERROR, {
    issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  });
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string })?.code === 'P2002';
}

export function authRoutes(prisma: AuthRoutesPrisma) {
  return async (app: FastifyInstance) => {
    app.post('/api/v1/auth/register', async (request, reply) => {
      const parsed = registerSchema.safeParse(request.body ?? {});
      if (!parsed.success) return reply.status(400).send(validationError(parsed.error));
      const { email, password, name } = parsed.data;

      const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
      if (existing) {
        return reply
          .status(409)
          .send(formatError('Email is already registered', ErrorCodes.CONFLICT));
      }

      const passwordHash = await hashPassword(password);
      const verificationToken = randomBytes(32).toString('hex');

      try {
        const user = await prisma.$transaction(async (tx) => {
          const created = await tx.user.create({
            data: { email, password: passwordHash, name, verified: false },
            select: { id: true, email: true, name: true, verified: true, createdAt: true },
          });
          await tx.verificationToken.create({
            data: {
              email,
              userId: created.id,
              token: createHash('sha256').update(verificationToken).digest('hex'),
              expiresAt: new Date(Date.now() + VERIFICATION_TTL_MS),
            },
          });
          await tx.auditLog.create({
            data: {
              userId: created.id,
              action: 'user.register',
              resource: 'user',
              resourceId: created.id,
              changes: { email },
              ipAddress: request.ip,
              requestId: request.id,
            },
          });
          return created;
        });

        logger.info({ userId: user.id }, 'User registered; email verification pending');
        return reply.status(201).send(formatSuccess(user));
      } catch (error) {
        if (isUniqueViolation(error)) {
          return reply
            .status(409)
            .send(formatError('Email is already registered', ErrorCodes.CONFLICT));
        }
        throw error;
      }
    });

    app.post('/api/v1/auth/refresh', async (request, reply) => {
      const parsed = refreshSchema.safeParse(request.body ?? {});
      if (!parsed.success) return reply.status(400).send(validationError(parsed.error));

      const tokens = await rotateRefreshToken(prisma, parsed.data.refreshToken);
      if (!tokens) {
        return reply
          .status(401)
          .send(formatError('Invalid or expired refresh token', ErrorCodes.UNAUTHORIZED));
      }
      return reply.send(formatSuccess(tokens));
    });

    app.post('/api/v1/auth/logout', async (request, reply) => {
      const token = bearerToken(request);
      const claims = token ? verifyToken(token, 'access') : null;
      if (!token || !claims) {
        return reply
          .status(401)
          .send(formatError('Authentication is required', ErrorCodes.UNAUTHORIZED));
      }

      await prisma.blacklistedToken.upsert({
        where: { token },
        create: { token, expiresAt: expiryOf(claims) },
        update: {},
      });
      await prisma.session.updateMany({
        where: { id: claims.sid, userId: claims.sub, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      return reply.status(204).header('Clear-Site-Data', '"cookies", "storage"').send();
    });
  };
}

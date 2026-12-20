import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';
import { setAuditActor } from '../lib/audit-log';

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function emailChangeRoutes(prisma: Pick<PrismaClient, 'pendingEmailChange' | 'user'>) {
  return async (app: FastifyInstance) => {
    app.post('/api/users/email/change', async (request, reply) => {
      const body = request.body as { userId?: string; email?: string };
      if (!body.userId || !body.email) {
        return reply.status(400).send({ error: 'userId and email are required' });
      }
      const user = await prisma.user.findUnique({ where: { id: body.userId } });
      if (!user) return reply.status(404).send({ error: 'User not found' });

      const token = randomBytes(32).toString('hex');
      await prisma.pendingEmailChange.create({
        data: {
          userId: user.id,
          email: body.email.trim().toLowerCase(),
          tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      });
      logger.info({ userId: user.id, email: body.email }, 'Email change verification requested');
      return reply.status(202).send({ verificationRequired: true, expiresInSeconds: 86400 });
    });

    app.post('/api/users/email/verify', async (request, reply) => {
      const body = request.body as { token?: string };
      if (!body.token) return reply.status(400).send({ error: 'Verification token is required' });

      const pending = await prisma.pendingEmailChange.findUnique({
        where: { tokenHash: hashToken(body.token) },
      });
      if (!pending || pending.used || pending.expiresAt <= new Date()) {
        logger.warn(
          { attemptedToken: true },
          'Attempted access with invalid or expired email change token'
        );
        return reply.status(400).send({ error: 'Invalid or expired verification token' });
      }

      // A valid, unused verification token establishes the actor for this action.
      setAuditActor(pending.userId);
      try {
        const updated = await prisma.user.update({
          where: { id: pending.userId },
          data: { email: pending.email },
        });
        await prisma.pendingEmailChange.update({
          where: { id: pending.id },
          data: { used: true },
        });
        return { email: updated.email, verified: true };
      } catch (error) {
        logger.warn({ userId: pending.userId }, 'Attempted access with unverified email change');
        throw error;
      }
    });
  };
}

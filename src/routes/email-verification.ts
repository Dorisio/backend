import { createHash, randomBytes } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import { getConfig } from '../config/loader';
import { isFeatureEnabled } from '../config/features';
import { hashPassword } from '../utils/password';
import {
  createVerificationEmailSender,
  type VerificationEmail,
  type VerificationEmailSender,
} from '../lib/verification-email';

const emailSchema = z.string().trim().toLowerCase().email().max(254);
const registrationSchema = z.object({
  email: emailSchema,
  password: z
    .string()
    .min(8)
    .refine((value) => Buffer.byteLength(value, 'utf8') <= 72),
  name: z.string().trim().min(1).max(100).optional(),
});
const resendSchema = z.object({ email: emailSchema });
const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
const publicUser = { id: true, email: true, name: true, verified: true } as const;
const invalidToken = { error: 'Invalid or expired verification token' };

class InvalidVerificationToken extends Error {}

function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface EmailVerificationOptions {
  sendEmail?: VerificationEmailSender;
}

export function emailVerificationRoutes(
  prisma: Pick<PrismaClient, '$transaction' | 'user' | 'auditLog'>,
  options: EmailVerificationOptions = {}
) {
  return async (app: FastifyInstance) => {
    const config = getConfig();
    const sendEmail = options.sendEmail ?? createVerificationEmailSender(config);
    await app.register(rateLimit, { max: 10, timeWindow: '15 minutes' });

    async function issueToken(
      tx: Prisma.TransactionClient,
      user: { id: string; email: string }
    ): Promise<VerificationEmail> {
      const token = randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + config.EMAIL_VERIFICATION_TTL_SECONDS * 1000);
      await tx.verificationToken.create({
        data: { userId: user.id, email: user.email, token: tokenDigest(token), expiresAt },
      });
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: 'email.verification.requested',
          resource: 'user',
          resourceId: user.id,
        },
      });
      return { email: user.email, token, expiresAt };
    }

    async function deliver(userId: string, message: VerificationEmail): Promise<boolean> {
      let sent = false;
      try {
        await sendEmail(message);
        sent = true;
      } catch {
        app.log.warn({ userId }, 'Verification email delivery failed; resend is available');
      }
      try {
        await prisma.auditLog.create({
          data: {
            userId,
            action: sent ? 'email.verification.sent' : 'email.verification.delivery_failed',
            resource: 'user',
            resourceId: userId,
          },
        });
      } catch {
        app.log.error({ userId }, 'Could not record verification email delivery outcome');
      }
      return sent;
    }

    app.post('/api/v1/auth/register', async (request, reply) => {
      const parsed = registrationSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid registration details' });
      const { email, name, password } = parsed.data;
      const hashedPassword = await hashPassword(password);
      try {
        const result = await prisma.$transaction(async (tx) => {
          const user = await tx.user.create({
            data: { email, name, password: hashedPassword, verified: false },
            select: publicUser,
          });
          const message = isFeatureEnabled('emailVerification') ? await issueToken(tx, user) : null;
          return { user, message };
        });
        // Commit first: a failed provider must not leave an emailed link to a rolled-back user.
        const verificationEmailSent = result.message
          ? await deliver(result.user.id, result.message)
          : false;
        return reply.code(201).send({
          user: result.user,
          verificationRequired: result.message !== null,
          verificationEmailSent,
        });
      } catch (error) {
        if ((error as { code?: string }).code === 'P2002') {
          return reply.code(409).send({ error: 'Email is already registered' });
        }
        throw error;
      }
    });

    app.post('/api/v1/auth/resend-verification', async (request, reply) => {
      const parsed = resendSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'A valid email is required' });
      if (isFeatureEnabled('emailVerification')) {
        const result = await prisma.$transaction(async (tx) => {
          const user = await tx.user.findUnique({ where: { email: parsed.data.email } });
          if (!user || user.verified) return null;
          return { userId: user.id, message: await issueToken(tx, user) };
        });
        if (result) await deliver(result.userId, result.message);
      }
      // Do not reveal whether an email belongs to an existing or verified account.
      return reply.code(202).send({ message: 'If verification is needed, an email will be sent.' });
    });

    app.get<{ Params: { token: string } }>(
      '/api/v1/auth/verify-email/:token',
      {
        exposeHeadRoute: false,
        childLoggerFactory(logger, bindings, options) {
          return logger.child(bindings, {
            ...options,
            serializers: {
              ...options.serializers,
              req: (request) => ({
                method: request.method,
                url: '/api/v1/auth/verify-email/[redacted]',
              }),
            },
          });
        },
      },
      async (request, reply) => {
        reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
        if (!tokenSchema.safeParse(request.params.token).success) {
          return reply.code(400).send(invalidToken);
        }
        try {
          await prisma.$transaction(async (tx) => {
            const now = new Date();
            const token = await tx.verificationToken.findUnique({
              where: { token: tokenDigest(request.params.token) },
            });
            if (!token?.userId || token.used || token.expiresAt <= now) {
              throw new InvalidVerificationToken();
            }
            // Conditional writes serialize concurrent clicks and different tokens for one user.
            const claimed = await tx.verificationToken.updateMany({
              where: { id: token.id, used: false, expiresAt: { gt: now } },
              data: { used: true },
            });
            if (claimed.count !== 1) throw new InvalidVerificationToken();
            const verified = await tx.user.updateMany({
              where: { id: token.userId, email: token.email, verified: false },
              data: { verified: true },
            });
            if (verified.count !== 1) throw new InvalidVerificationToken();
            await tx.auditLog.create({
              data: {
                userId: token.userId,
                action: 'email.verified',
                resource: 'user',
                resourceId: token.userId,
              },
            });
          });
          return { verified: true };
        } catch (error) {
          if (error instanceof InvalidVerificationToken) return reply.code(400).send(invalidToken);
          throw error;
        }
      }
    );
  };
}

import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';
import { comparePasswords, hashPassword } from '../utils/password';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  CHALLENGE_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  TokenError,
  signAccessToken,
  signChallengeToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../utils/jwt';

export type AuthPrisma = Pick<
  PrismaClient,
  'user' | 'session' | 'auditLog' | 'authAttempt' | 'blacklistedRefreshToken'
>;

export const MAX_FAILED_LOGIN_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

export const AuthErrorCodes = {
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  ACCOUNT_LOCKED: 'ACCOUNT_LOCKED',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  REFRESH_TOKEN_REVOKED: 'REFRESH_TOKEN_REVOKED',
} as const;

const LoginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(1024),
});

const RefreshSchema = z.object({
  refreshToken: z.string().min(1),
});

/** Session.token stores a digest of the current refresh token's jti, never the token itself. */
export function hashJti(jti: string): string {
  return createHash('sha256').update(jti).digest('hex');
}

let dummyHash: string | undefined;

/** Keeps the response time for unknown emails close to that of a wrong password. */
async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= await hashPassword(randomUUID());
  await comparePasswords(password, dummyHash);
}

function clientMeta(request: FastifyRequest) {
  const userAgent = request.headers['user-agent'];
  return {
    ipAddress: request.ip,
    userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 512) : null,
  };
}

function validationError(issues: z.ZodIssue[]) {
  return formatError('Invalid request', ErrorCodes.VALIDATION_ERROR, {
    issues: issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
  });
}

function tokenPair(userId: string, sessionId: string, authVersion: number, refreshVersion: number) {
  const accessToken = signAccessToken({ sub: userId, sid: sessionId, av: authVersion });
  const refresh = signRefreshToken({ sub: userId, sid: sessionId, ver: refreshVersion });
  return {
    jti: refresh.jti,
    body: {
      accessToken,
      refreshToken: refresh.token,
      tokenType: 'Bearer' as const,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      refreshExpiresIn: REFRESH_TOKEN_TTL_SECONDS,
      sessionId,
    },
  };
}

/**
 * POST /api/v1/auth/login   — email + password; returns a token pair, or a
 *                             2FA challenge (202) when 2FA is enabled.
 * POST /api/v1/auth/refresh — rotates the refresh token: every call issues a
 *                             new access/refresh pair and invalidates the old
 *                             refresh token. Reusing an old one revokes the
 *                             whole session.
 *
 * Lifecycle details: docs/SERVICE_AUTHENTICATION.md.
 */
export function authRoutes(prisma: AuthPrisma) {
  return async (app: FastifyInstance) => {
    app.post('/api/v1/auth/login', async (request, reply) => {
      const parsed = LoginSchema.safeParse(request.body ?? {});
      if (!parsed.success) return reply.status(400).send(validationError(parsed.error.issues));

      const { email, password } = parsed.data;
      const meta = clientMeta(request);
      const recordAttempt = (success: boolean, reason?: string) =>
        prisma.authAttempt
          .create({
            data: { email, ipAddress: meta.ipAddress, action: 'login', success, reason },
          })
          .catch((error: unknown) =>
            logger.warn({ error: String(error) }, 'Failed to record login attempt'),
          );

      const user = await prisma.user.findUnique({
        where: { email },
        include: { twoFactor: { select: { enabled: true } } },
      });

      if (!user) {
        await burnPasswordCheck(password);
        await recordAttempt(false, 'unknown_email');
        return reply
          .status(401)
          .send(formatError('Invalid email or password', AuthErrorCodes.INVALID_CREDENTIALS));
      }

      const now = new Date();
      if (user.lockedUntil && user.lockedUntil > now) {
        await recordAttempt(false, 'locked');
        return reply.status(423).send(
          formatError('Account is temporarily locked', AuthErrorCodes.ACCOUNT_LOCKED, {
            lockedUntil: user.lockedUntil.toISOString(),
          }),
        );
      }

      if (!(await comparePasswords(password, user.password))) {
        const updated = await prisma.user.update({
          where: { id: user.id },
          data: { failedLoginAttempts: { increment: 1 } },
          select: { failedLoginAttempts: true },
        });
        if (updated.failedLoginAttempts >= MAX_FAILED_LOGIN_ATTEMPTS) {
          await prisma.user.update({
            where: { id: user.id },
            data: { lockedUntil: new Date(now.getTime() + LOCKOUT_DURATION_MS) },
          });
          logger.warn({ userId: user.id }, 'Account locked after repeated failed logins');
        }
        await recordAttempt(false, 'bad_password');
        return reply
          .status(401)
          .send(formatError('Invalid email or password', AuthErrorCodes.INVALID_CREDENTIALS));
      }

      if (user.failedLoginAttempts !== 0 || user.lockedUntil) {
        await prisma.user.update({
          where: { id: user.id },
          data: { failedLoginAttempts: 0, lockedUntil: null },
        });
      }
      await recordAttempt(true);

      if (user.twoFactor?.enabled) {
        return reply.status(202).send(
          formatSuccess({
            twoFactorRequired: true,
            challengeId: signChallengeToken(user.id),
            expiresIn: CHALLENGE_TOKEN_TTL_SECONDS,
          }),
        );
      }

      const sessionId = randomUUID();
      const pair = tokenPair(user.id, sessionId, user.authVersion, 0);
      await prisma.session.create({
        data: {
          id: sessionId,
          userId: user.id,
          token: hashJti(pair.jti),
          refreshVersion: 0,
          userAgent: meta.userAgent,
          ipAddress: meta.ipAddress,
          expiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_SECONDS * 1000),
        },
      });
      await prisma.auditLog.create({
        data: {
          userId: user.id,
          action: 'auth.login',
          resource: 'session',
          resourceId: sessionId,
          ipAddress: meta.ipAddress,
          requestId: request.id,
        },
      });

      return reply.status(200).send(
        formatSuccess({
          ...pair.body,
          user: { id: user.id, email: user.email, role: user.role },
        }),
      );
    });

    app.post('/api/v1/auth/refresh', async (request, reply) => {
      const parsed = RefreshSchema.safeParse(request.body ?? {});
      if (!parsed.success) return reply.status(400).send(validationError(parsed.error.issues));

      let claims;
      try {
        claims = verifyRefreshToken(parsed.data.refreshToken);
      } catch (error) {
        const expired = error instanceof TokenError && error.expired;
        return reply
          .status(401)
          .send(
            expired
              ? formatError('Refresh token has expired', AuthErrorCodes.TOKEN_EXPIRED)
              : formatError('Refresh token is invalid', ErrorCodes.UNAUTHORIZED),
          );
      }

      const revoked = () =>
        reply
          .status(401)
          .send(formatError('Refresh token has been revoked', AuthErrorCodes.REFRESH_TOKEN_REVOKED));

      const blacklisted = await prisma.blacklistedRefreshToken.findUnique({
        where: { jti: claims.jti },
      });
      const session = await prisma.session.findUnique({ where: { id: claims.sid } });
      const now = new Date();

      if (!session || session.userId !== claims.sub || session.revokedAt || session.expiresAt <= now) {
        return revoked();
      }

      if (blacklisted || session.refreshVersion !== claims.ver || session.token !== hashJti(claims.jti)) {
        // An already-rotated refresh token was presented: treat it as stolen and
        // kill the session so the legitimate holder's token stops working too.
        await prisma.session.update({ where: { id: session.id }, data: { revokedAt: now } });
        logger.warn({ userId: session.userId, sessionId: session.id }, 'Refresh token reuse detected; session revoked');
        return revoked();
      }

      const user = await prisma.user.findUnique({
        where: { id: claims.sub },
        select: { id: true, authVersion: true },
      });
      if (!user) return revoked();

      const nextVersion = claims.ver + 1;
      const pair = tokenPair(user.id, session.id, user.authVersion, nextVersion);
      const rotated = await prisma.session.updateMany({
        where: { id: session.id, refreshVersion: claims.ver, revokedAt: null },
        data: { refreshVersion: nextVersion, token: hashJti(pair.jti), lastActivity: now },
      });
      if (rotated.count !== 1) return revoked();

      await prisma.blacklistedRefreshToken.create({
        data: { jti: claims.jti, expiresAt: new Date(claims.exp * 1000) },
      });

      return reply.status(200).send(formatSuccess(pair.body));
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

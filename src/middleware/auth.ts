import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { formatError } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { TokenError, verifyAccessToken } from '../utils/jwt';

export interface AuthenticatedUser {
  id: string;
  sessionId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
  }
}

type AuthMiddlewarePrisma = Pick<PrismaClient, 'user' | 'session'>;

/**
 * Fastify preHandler that requires a valid `Authorization: Bearer <access token>`.
 *
 * Rejects (401) when the token is missing, malformed, expired, signed for a
 * different purpose, issued under an older `authVersion` (password change,
 * forced logout), or bound to a session that was revoked or has expired.
 * On success sets `request.user`, which resolveActor already honours.
 */
export function authMiddleware(prisma: AuthMiddlewarePrisma) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const header = request.headers.authorization;
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      await reply.status(401).send(formatError('Authentication is required', ErrorCodes.UNAUTHORIZED));
      return;
    }

    let claims;
    try {
      claims = verifyAccessToken(token);
    } catch (error) {
      const expired = error instanceof TokenError && error.expired;
      await reply
        .status(401)
        .send(
          expired
            ? formatError('Access token has expired', 'TOKEN_EXPIRED')
            : formatError('Access token is invalid', ErrorCodes.UNAUTHORIZED),
        );
      return;
    }

    const [user, session] = await Promise.all([
      prisma.user.findUnique({ where: { id: claims.sub }, select: { authVersion: true } }),
      prisma.session.findUnique({
        where: { id: claims.sid },
        select: { userId: true, revokedAt: true, expiresAt: true },
      }),
    ]);

    if (
      !user ||
      user.authVersion !== claims.av ||
      !session ||
      session.userId !== claims.sub ||
      session.revokedAt ||
      session.expiresAt <= new Date()
    ) {
      await reply.status(401).send(formatError('Session is no longer valid', ErrorCodes.UNAUTHORIZED));
      return;
    }

    request.user = { id: claims.sub, sessionId: claims.sid };
  };
}

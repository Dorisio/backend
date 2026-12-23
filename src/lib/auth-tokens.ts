import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { config } from '../config/env';
import { formatError } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requestLocale, translate } from '../i18n';

export type TokenType = 'access' | 'refresh';

export interface TokenClaims {
  sub: string;
  sid: string;
  av: number;
  typ: TokenType;
  jti: string;
  exp: number;
  iat: number;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

export interface AuthContext {
  userId: string;
  sessionId: string;
  token: string;
  claims: TokenClaims;
  /** The user's stored language preference, when set. */
  language?: string;
}

export type AuthPrisma = Pick<
  PrismaClient,
  'user' | 'session' | 'blacklistedToken' | 'blacklistedRefreshToken'
>;

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function durationToSeconds(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value);
  if (!match) throw new Error(`Invalid duration: ${value}`);
  return (Number(match[1]) * UNIT_MS[match[2]]) / 1000;
}

const accessTtlSeconds = () => durationToSeconds(config.JWT_EXPIRES_IN);
const refreshTtlSeconds = () => durationToSeconds(config.JWT_REFRESH_EXPIRES_IN);

function signToken(
  type: TokenType,
  userId: string,
  sessionId: string,
  authVersion: number
): { token: string; jti: string; expiresAt: Date } {
  const ttl = type === 'access' ? accessTtlSeconds() : refreshTtlSeconds();
  const jti = randomUUID();
  const token = jwt.sign({ sid: sessionId, av: authVersion, typ: type }, config.JWT_SECRET, {
    subject: userId,
    jwtid: jti,
    expiresIn: ttl,
    algorithm: 'HS256',
  });
  return { token, jti, expiresAt: new Date(Date.now() + ttl * 1000) };
}

export function verifyToken(token: string, type: TokenType): TokenClaims | null {
  try {
    const claims = jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] }) as TokenClaims;
    if (claims.typ !== type || !claims.sub || !claims.sid || !claims.jti) return null;
    return claims;
  } catch {
    return null;
  }
}

export function expiryOf(claims: Pick<TokenClaims, 'exp'>): Date {
  return new Date(claims.exp * 1000);
}

/** Starts a session for a user and returns its first token pair. */
export async function issueSession(
  prisma: Pick<PrismaClient, 'session'>,
  user: { id: string; authVersion: number },
  meta: { userAgent?: string; ipAddress?: string } = {}
): Promise<TokenPair> {
  const sessionId = randomUUID();
  const access = signToken('access', user.id, sessionId, user.authVersion);
  const refresh = signToken('refresh', user.id, sessionId, user.authVersion);
  await prisma.session.create({
    data: {
      id: sessionId,
      userId: user.id,
      token: refresh.jti,
      userAgent: meta.userAgent,
      ipAddress: meta.ipAddress,
      expiresAt: refresh.expiresAt,
    },
  });
  return {
    accessToken: access.token,
    refreshToken: refresh.token,
    tokenType: 'Bearer',
    expiresIn: accessTtlSeconds(),
  };
}

/** Rotates a refresh token: the presented token is blacklisted and a new pair is issued. */
export async function rotateRefreshToken(
  prisma: AuthPrisma,
  refreshToken: string
): Promise<TokenPair | null> {
  const claims = verifyToken(refreshToken, 'refresh');
  if (!claims) return null;

  const blacklisted = await prisma.blacklistedRefreshToken.findUnique({
    where: { jti: claims.jti },
  });
  if (blacklisted) return null;

  const session = await prisma.session.findUnique({ where: { id: claims.sid } });
  if (
    !session ||
    session.userId !== claims.sub ||
    session.token !== claims.jti ||
    session.revokedAt ||
    session.expiresAt <= new Date()
  ) {
    return null;
  }

  const user = await prisma.user.findUnique({
    where: { id: claims.sub },
    select: { id: true, authVersion: true },
  });
  if (!user || user.authVersion !== claims.av) return null;

  const access = signToken('access', user.id, session.id, user.authVersion);
  const refresh = signToken('refresh', user.id, session.id, user.authVersion);

  const rotated = await prisma.session.updateMany({
    where: { id: session.id, token: claims.jti, revokedAt: null },
    data: { token: refresh.jti, expiresAt: refresh.expiresAt, lastActivity: new Date() },
  });
  if (rotated.count === 0) return null;

  await prisma.blacklistedRefreshToken.upsert({
    where: { jti: claims.jti },
    create: { jti: claims.jti, expiresAt: expiryOf(claims) },
    update: {},
  });

  return {
    accessToken: access.token,
    refreshToken: refresh.token,
    tokenType: 'Bearer',
    expiresIn: accessTtlSeconds(),
  };
}

export function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * Authenticates an access token: valid signature, not blacklisted, session not
 * revoked, and issued under the user's current authVersion.
 */
export async function verifyAccessToken(
  prisma: AuthPrisma,
  token: string
): Promise<AuthContext | null> {
  const claims = verifyToken(token, 'access');
  if (!claims) return null;

  const blacklisted = await prisma.blacklistedToken.findUnique({ where: { token } });
  if (blacklisted) return null;

  const session = await prisma.session.findUnique({ where: { id: claims.sid } });
  if (!session || session.userId !== claims.sub || session.revokedAt) return null;

  const user = await prisma.user.findUnique({
    where: { id: claims.sub },
    select: { authVersion: true, language: true },
  });
  if (!user || user.authVersion !== claims.av) return null;

  return { userId: claims.sub, sessionId: claims.sid, token, claims, language: user.language };
}

/** Authenticates the request, or sends 401 and returns `null`. */
export async function requireAuth(
  prisma: AuthPrisma,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<AuthContext | null> {
  const token = bearerToken(request);
  const auth = token ? await verifyAccessToken(prisma, token) : null;
  if (!auth) {
    reply.status(401).send(
      formatError(translate(requestLocale(request), ErrorCodes.UNAUTHORIZED), ErrorCodes.UNAUTHORIZED)
    );
    return null;
  }
  return auth;
}

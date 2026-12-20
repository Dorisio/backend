import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';

/**
 * Token issuing and verification. See docs/SERVICE_AUTHENTICATION.md for the
 * full lifecycle. Every token is HS256-signed with JWT_SECRET, carries an
 * explicit `exp`, and is bound to a Session row through `sid`.
 */

const ALGORITHM = 'HS256';

export type TokenType = 'access' | 'refresh' | '2fa_challenge';

export interface AccessTokenClaims {
  sub: string;
  sid: string;
  av: number;
  typ: 'access';
}

export interface RefreshTokenClaims {
  sub: string;
  sid: string;
  ver: number;
  jti: string;
  typ: 'refresh';
}

export interface ChallengeTokenClaims {
  sub: string;
  jti: string;
  typ: '2fa_challenge';
}

export interface VerifiedToken {
  exp: number;
  iat: number;
}

export class TokenError extends Error {
  constructor(
    message: string,
    readonly expired = false,
  ) {
    super(message);
    this.name = 'TokenError';
  }
}

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };

/** Converts a config duration such as `15m` or `7d` into seconds. */
export function durationToSeconds(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value);
  if (!match) throw new Error(`Invalid duration: ${value}`);
  return Number(match[1]) * UNIT_SECONDS[match[2]];
}

export const ACCESS_TOKEN_TTL_SECONDS = durationToSeconds(config.JWT_EXPIRES_IN);
export const REFRESH_TOKEN_TTL_SECONDS = durationToSeconds(config.JWT_REFRESH_EXPIRES_IN);
export const CHALLENGE_TOKEN_TTL_SECONDS = 5 * 60;

function sign(payload: object, ttlSeconds: number): string {
  return jwt.sign(payload, config.JWT_SECRET, { algorithm: ALGORITHM, expiresIn: ttlSeconds });
}

function verify<T extends { typ: TokenType; sub: string }>(
  token: string,
  typ: T['typ'],
): T & VerifiedToken {
  let decoded: unknown;
  try {
    decoded = jwt.verify(token, config.JWT_SECRET, { algorithms: [ALGORITHM] });
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) throw new TokenError('Token has expired', true);
    throw new TokenError('Token is invalid');
  }
  const claims = decoded as Partial<T & VerifiedToken>;
  if (
    typeof claims !== 'object' ||
    claims === null ||
    claims.typ !== typ ||
    typeof claims.sub !== 'string' ||
    typeof claims.exp !== 'number'
  ) {
    throw new TokenError('Token is invalid');
  }
  return claims as T & VerifiedToken;
}

export function signAccessToken(claims: Omit<AccessTokenClaims, 'typ'>): string {
  return sign({ ...claims, typ: 'access' }, ACCESS_TOKEN_TTL_SECONDS);
}

export function signRefreshToken(claims: Omit<RefreshTokenClaims, 'typ' | 'jti'>): {
  token: string;
  jti: string;
} {
  const jti = randomUUID();
  return { token: sign({ ...claims, jti, typ: 'refresh' }, REFRESH_TOKEN_TTL_SECONDS), jti };
}

export function signChallengeToken(userId: string): string {
  return sign({ sub: userId, jti: randomUUID(), typ: '2fa_challenge' }, CHALLENGE_TOKEN_TTL_SECONDS);
}

export function verifyAccessToken(token: string): AccessTokenClaims & VerifiedToken {
  const claims = verify<AccessTokenClaims>(token, 'access');
  if (typeof claims.sid !== 'string' || typeof claims.av !== 'number') {
    throw new TokenError('Token is invalid');
  }
  return claims;
}

export function verifyRefreshToken(token: string): RefreshTokenClaims & VerifiedToken {
  const claims = verify<RefreshTokenClaims>(token, 'refresh');
  if (
    typeof claims.sid !== 'string' ||
    typeof claims.jti !== 'string' ||
    typeof claims.ver !== 'number'
  ) {
    throw new TokenError('Token is invalid');
  }
  return claims;
}

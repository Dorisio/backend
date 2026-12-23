import { createHash, randomBytes } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

/** Header integrations use to present their developer API key. */
export const API_KEY_HEADER = 'x-api-key';

/** Prefix of every generated raw key, so secrets are recognizable in logs. */
export const API_KEY_PREFIX = 'dk_';

export interface ApiKeyRecord {
  id: string;
  userId: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  permissions: string[];
  revokedAt: Date | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}

export type ApiKeyPrisma = Pick<PrismaClient, 'apiKey'>;

/**
 * Keys are stored hashed, never in plaintext: the raw value exists only in
 * the creation response and the integration's own secret store.
 */
export function hashApiKey(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export interface GeneratedApiKey {
  /** Plaintext key; shown exactly once, at creation time. */
  raw: string;
  keyHash: string;
  keyPrefix: string;
}

export function generateApiKey(): GeneratedApiKey {
  const raw = `${API_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
  return {
    raw,
    keyHash: hashApiKey(raw),
    keyPrefix: raw.slice(0, API_KEY_PREFIX.length + 4),
  };
}

/**
 * Resolves a raw key to its stored record. A revoked or expired key never
 * authenticates, and a hashed miss is indistinguishable from an unknown key.
 */
export async function authenticateApiKey(
  prisma: ApiKeyPrisma,
  raw: string
): Promise<ApiKeyRecord | null> {
  const key = await prisma.apiKey.findUnique({ where: { keyHash: hashApiKey(raw) } });
  if (!key) return null;
  if (key.revokedAt) return null;
  if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) return null;
  return key;
}

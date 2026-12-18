import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { config } from '../config/env';
import { formatError, formatSuccess } from '../types/response';
import { resolveActor } from '../utils/actor';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';

export interface StoredWalletNonce {
  nonce: string;
  userId: string;
  publicKey: string;
  expiresAt: Date;
}

export interface WalletNonceStore {
  set(record: StoredWalletNonce): Promise<void> | void;
  get(userId: string, publicKey: string): Promise<StoredWalletNonce | null> | StoredWalletNonce | null;
  delete(userId: string, publicKey: string): Promise<void> | void;
}

export function createInMemoryNonceStore(now: () => Date = () => new Date()): WalletNonceStore {
  const store = new Map<string, StoredWalletNonce>();
  const keyFor = (userId: string, publicKey: string) => `${userId}:${publicKey}`;

  return {
    set(record) {
      store.set(keyFor(record.userId, record.publicKey), record);
    },
    get(userId, publicKey) {
      const key = keyFor(userId, publicKey);
      const record = store.get(key);
      if (!record) return null;
      if (record.expiresAt.getTime() <= now().getTime()) {
        store.delete(key);
        return null;
      }
      return record;
    },
    delete(userId, publicKey) {
      store.delete(keyFor(userId, publicKey));
    },
  };
}

export function isValidStellarPublicKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  return StrKey.isValidEd25519PublicKey(trimmed);
}

function decodeSignature(signature: string): Buffer | null {
  const trimmed = signature.trim();
  if (trimmed.length === 0) return null;

  // Try base64 first (standard Stellar / Ed25519 signature encoding: 64 bytes)
  const base64Buf = Buffer.from(trimmed, 'base64');
  if (base64Buf.length === 64 && base64Buf.toString('base64') === trimmed) {
    return base64Buf;
  }

  // Fallback to hex (128 hex chars = 64 bytes)
  if (/^[0-9a-fA-F]{128}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  // Accept relaxed base64 (e.g., missing trailing '=' padding) if it decodes to 64 bytes
  if (base64Buf.length === 64) {
    return base64Buf;
  }

  return null;
}

export function verifyStellarSignature(
  publicKey: string,
  message: string,
  signature: string
): boolean {
  if (!isValidStellarPublicKey(publicKey)) return false;
  const signatureBuffer = decodeSignature(signature);
  if (!signatureBuffer) return false;

  try {
    const keypair = Keypair.fromPublicKey(publicKey.trim());
    return keypair.verify(Buffer.from(message, 'utf8'), signatureBuffer);
  } catch {
    return false;
  }
}

export function generateWalletNonce(): string {
  return randomBytes(32).toString('hex');
}

function extractPublicKey(source: Record<string, unknown> | undefined): string | undefined {
  if (!source) return undefined;
  const candidate = [source.publicKey, source.walletAddress, source.address].find(
    (value) => typeof value === 'string' && value.trim().length > 0
  );
  return typeof candidate === 'string' ? candidate.trim() : undefined;
}

function walletView(wallet: {
  id: string;
  userId: string;
  publicKey: string;
  name: string | null;
  verified: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: wallet.id,
    userId: wallet.userId,
    publicKey: wallet.publicKey,
    name: wallet.name,
    verified: wallet.verified,
    createdAt: wallet.createdAt,
    updatedAt: wallet.updatedAt,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002'
  );
}

export type WalletPrisma = Pick<PrismaClient, 'user' | 'wallet'> &
  Partial<Pick<PrismaClient, 'tip'>>;

export interface WalletRouteOptions {
  nonceStore?: WalletNonceStore;
  nonceExpirySeconds?: number;
  now?: () => Date;
}

export function walletRoutes(prisma: WalletPrisma, options: WalletRouteOptions = {}) {
  const now = options.now ?? (() => new Date());
  const nonceStore = options.nonceStore ?? createInMemoryNonceStore(now);
  const nonceExpirySeconds = options.nonceExpirySeconds ?? config.WALLET_NONCE_EXPIRY;

  async function issueNonce(userId: string, publicKey: string) {
    const nonce = generateWalletNonce();
    const expiresAt = new Date(now().getTime() + nonceExpirySeconds * 1000);
    await nonceStore.set({ nonce, userId, publicKey, expiresAt });
    return {
      nonce,
      publicKey,
      expiresAt: expiresAt.toISOString(),
      expiresInSeconds: nonceExpirySeconds,
    };
  }

  return async (app: FastifyInstance) => {
    // ── Issue #370: Wallet Address Verification ──────────────────────────────

    const handleNonceRequest = async (request: FastifyRequest, reply: FastifyReply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const source =
        request.method === 'GET'
          ? (request.query as Record<string, unknown> | undefined)
          : (request.body as Record<string, unknown> | undefined);

      const publicKey = extractPublicKey(source);
      if (!publicKey || !isValidStellarPublicKey(publicKey)) {
        return reply
          .status(400)
          .send(
            formatError(
              'A valid Stellar Ed25519 publicKey is required',
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      const existing = await prisma.wallet.findUnique({ where: { publicKey } });
      if (existing && existing.userId !== actor.id) {
        return reply
          .status(409)
          .send(
            formatError(
              'Wallet address is already registered to another user',
              ErrorCodes.CONFLICT
            )
          );
      }

      const challenge = await issueNonce(actor.id, publicKey);
      return reply.status(200).send(formatSuccess(challenge));
    };

    app.get('/api/v1/wallet/nonce', handleNonceRequest);
    app.post('/api/v1/wallet/nonce', handleNonceRequest);

    app.post('/api/v1/wallet/verify', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const body = (request.body ?? {}) as Record<string, unknown>;
      const publicKey = extractPublicKey(body);
      const signature = typeof body.signature === 'string' ? body.signature.trim() : '';
      const providedNonce = typeof body.nonce === 'string' ? body.nonce.trim() : undefined;

      if (!publicKey || !isValidStellarPublicKey(publicKey)) {
        return reply
          .status(400)
          .send(
            formatError(
              'A valid Stellar Ed25519 publicKey is required',
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      if (!signature) {
        return reply
          .status(400)
          .send(formatError('signature is required', ErrorCodes.VALIDATION_ERROR));
      }

      const stored = await nonceStore.get(actor.id, publicKey);
      if (!stored || stored.expiresAt.getTime() <= now().getTime()) {
        await nonceStore.delete(actor.id, publicKey);
        return reply
          .status(400)
          .send(
            formatError(
              'Verification nonce is missing or expired. Request a new nonce.',
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      if (providedNonce && providedNonce !== stored.nonce) {
        return reply
          .status(400)
          .send(formatError('Invalid verification nonce', ErrorCodes.VALIDATION_ERROR));
      }

      const valid = verifyStellarSignature(publicKey, stored.nonce, signature);
      if (!valid) {
        logger.warn({ userId: actor.id, publicKey }, 'Wallet signature verification failed');
        return reply
          .status(400)
          .send(formatError('Invalid wallet signature', ErrorCodes.VALIDATION_ERROR));
      }

      // One-time use: remove nonce immediately upon successful verification.
      await nonceStore.delete(actor.id, publicKey);

      const existing = await prisma.wallet.findUnique({ where: { publicKey } });
      if (existing && existing.userId !== actor.id) {
        return reply
          .status(409)
          .send(
            formatError(
              'Wallet address is already registered to another user',
              ErrorCodes.CONFLICT
            )
          );
      }

      const wallet = existing
        ? await prisma.wallet.update({
            where: { id: existing.id },
            data: { verified: true },
          })
        : await prisma.wallet.create({
            data: {
              userId: actor.id,
              publicKey,
              verified: true,
            },
          });

      logger.info({ userId: actor.id, walletId: wallet.id }, 'Wallet verified');
      return reply.status(200).send(formatSuccess({ wallet: walletView(wallet), verified: true }));
    });

    // ── Issue #371: Wallet List and Management Endpoints ─────────────────────

    app.get('/api/v1/wallets', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const query = (request.query ?? {}) as Record<string, unknown>;
      const where: { userId: string; verified?: boolean } = { userId: actor.id };

      if (query.verified !== undefined) {
        const raw = String(query.verified).toLowerCase();
        if (raw === 'true') where.verified = true;
        else if (raw === 'false') where.verified = false;
        else {
          return reply
            .status(400)
            .send(formatError('verified query parameter must be true or false', ErrorCodes.VALIDATION_ERROR));
        }
      }

      const wallets = await prisma.wallet.findMany({
        where,
        orderBy: { createdAt: 'desc' },
      });

      return reply.status(200).send(
        formatSuccess({
          wallets: wallets.map(walletView),
          count: wallets.length,
        })
      );
    });

    app.post('/api/v1/wallets', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const body = (request.body ?? {}) as Record<string, unknown>;
      const publicKey = extractPublicKey(body);
      if (!publicKey || !isValidStellarPublicKey(publicKey)) {
        return reply
          .status(400)
          .send(
            formatError(
              'A valid Stellar Ed25519 publicKey is required',
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      let name: string | null = null;
      if (body.name !== undefined && body.name !== null) {
        if (typeof body.name !== 'string') {
          return reply
            .status(400)
            .send(formatError('name must be a string', ErrorCodes.VALIDATION_ERROR));
        }
        const trimmed = body.name.trim();
        if (trimmed.length > 100) {
          return reply
            .status(400)
            .send(formatError('name must be at most 100 characters', ErrorCodes.VALIDATION_ERROR));
        }
        name = trimmed.length > 0 ? trimmed : null;
      }

      const existing = await prisma.wallet.findUnique({ where: { publicKey } });
      if (existing) {
        return reply
          .status(409)
          .send(formatError('Wallet address is already registered', ErrorCodes.CONFLICT));
      }

      try {
        const wallet = await prisma.wallet.create({
          data: {
            userId: actor.id,
            publicKey,
            name,
            verified: false,
          },
        });

        const verification = await issueNonce(actor.id, publicKey);
        return reply.status(201).send(
          formatSuccess({
            wallet: walletView(wallet),
            verification,
          })
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          return reply
            .status(409)
            .send(formatError('Wallet address is already registered', ErrorCodes.CONFLICT));
        }
        throw error;
      }
    });

    app.delete('/api/v1/wallets/:id', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const { id } = request.params as { id: string };
      const wallet = await prisma.wallet.findUnique({ where: { id } });
      if (!wallet) {
        return reply.status(404).send(formatError('Wallet not found', ErrorCodes.NOT_FOUND));
      }

      if (wallet.userId !== actor.id) {
        return reply
          .status(403)
          .send(formatError('You can only manage your own wallets', ErrorCodes.FORBIDDEN));
      }

      if (prisma.tip?.count) {
        const pendingTips = await prisma.tip.count({
          where: {
            fromUserId: actor.id,
            status: { in: ['pending', 'processing'] },
          },
        });
        if (pendingTips > 0) {
          return reply
            .status(409)
            .send(
              formatError(
                'Cannot delete wallet while tips are pending',
                ErrorCodes.CONFLICT,
                { pendingTips }
              )
            );
        }
      }

      await nonceStore.delete(actor.id, wallet.publicKey);
      await prisma.wallet.delete({ where: { id: wallet.id } });

      return reply.status(200).send(formatSuccess({ deleted: true, id: wallet.id }));
    });
  };
}

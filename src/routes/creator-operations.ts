import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requireAdmin, resolveActor } from '../utils/actor';
import { logger } from '../utils/logger';
import { getMediaUploadBodyLimitBytes } from '../lib/body-limit';
import { validateWhitelistedAsset } from '../lib/stellar/validation';
import { getQueryCache, modelTag, resourceKey, type QueryCache } from '../db/query-cache';

const execFileAsync = promisify(execFile);
const MAX_MEDIA_PER_TIP = 4;
const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const VIDEO_MIME_TYPES = new Set(['video/mp4', 'video/webm']);

export interface ActiveFreeze {
  id: string;
  creatorId: string;
  reason: string;
  notes: string | null;
  expiresAt: Date | null;
  frozenBy: string;
}

export async function findActiveFreeze(
  prisma: Pick<PrismaClient, 'accountFreeze'>,
  creatorId: string,
  now: Date = new Date()
): Promise<ActiveFreeze | null> {
  return prisma.accountFreeze.findFirst({
    where: {
      creatorId,
      resolved: false,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      creatorId: true,
      reason: true,
      notes: true,
      expiresAt: true,
      frozenBy: true,
    },
  });
}

export async function isCreatorFrozen(
  prisma: Pick<PrismaClient, 'accountFreeze'>,
  creatorId: string,
  now: Date = new Date()
): Promise<boolean> {
  return (await findActiveFreeze(prisma, creatorId, now)) !== null;
}

export function createFreezeChecker(prisma: Pick<PrismaClient, 'accountFreeze'>) {
  return (creatorId: string) => isCreatorFrozen(prisma, creatorId);
}

function freezeDetails(freeze: ActiveFreeze, action: string) {
  return {
    reason: freeze.reason,
    notes: freeze.notes,
    expiresAt: freeze.expiresAt?.toISOString() ?? null,
    frozenBy: freeze.frozenBy,
    action,
  };
}

async function rejectIfFrozen(
  prisma: Pick<PrismaClient, 'accountFreeze'>,
  reply: FastifyReply,
  creatorId: string,
  action: string
): Promise<ActiveFreeze | null> {
  const freeze = await findActiveFreeze(prisma, creatorId);
  if (!freeze) return null;
  logger.warn({ creatorId, action, freezeId: freeze.id }, 'Freeze enforcement rejected request');
  reply
    .status(403)
    .send(formatError('Frozen Account', ErrorCodes.FORBIDDEN, freezeDetails(freeze, action)));
  return freeze;
}

function publicCreator(creator: any) {
  return {
    id: creator.id,
    userId: creator.userId,
    username: creator.username,
    displayName: creator.displayName,
    bio: creator.bio,
    avatar: creator.avatar,
    verified: creator.verified,
    verifiedAt: creator.verifiedAt,
    isPublic: creator.isPublic,
    totalEarnings: creator.totalEarnings,
    pendingBalance: creator.pendingBalance,
    createdAt: creator.createdAt,
    updatedAt: creator.updatedAt,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002'
  );
}

export function creatorProfileRoutes(
  prisma: Pick<PrismaClient, 'creator' | 'user'>,
  cache: QueryCache = getQueryCache()
) {
  return async (app: FastifyInstance) => {
    app.get('/api/v1/creators/:username', async (request, reply) => {
      const { username } = request.params as { username: string };
      // Public profile reads are hot; the cached projection is dropped by any
      // Creator write (earnings, balance, profile edits) via model:Creator.
      const creator = await cache.getOrLoad(
        resourceKey('creator', username),
        async () => {
          const row = await prisma.creator.findUnique({ where: { username } });
          return row && row.isPublic ? publicCreator(row) : null;
        },
        { resource: 'creator', tags: [modelTag('Creator')] }
      );
      if (!creator) {
        return reply.status(404).send(formatError('Creator not found', ErrorCodes.NOT_FOUND));
      }
      return reply.send(formatSuccess(creator));
    });

    app.patch('/api/v1/creators/:id', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;
      const { id } = request.params as { id: string };
      const creator = await prisma.creator.findUnique({ where: { id } });
      if (!creator)
        return reply.status(404).send(formatError('Creator not found', ErrorCodes.NOT_FOUND));
      if (creator.userId !== actor.id) {
        return reply
          .status(403)
          .send(formatError('Creators can only edit their own profile', ErrorCodes.FORBIDDEN));
      }

      const body = (request.body ?? {}) as Record<string, unknown>;
      const data: Record<string, unknown> = {};
      for (const key of ['displayName', 'bio', 'avatar'] as const) {
        if (body[key] === undefined) continue;
        if (body[key] !== null && typeof body[key] !== 'string') {
          return reply
            .status(400)
            .send(formatError(`${key} must be a string or null`, ErrorCodes.VALIDATION_ERROR));
        }
        data[key] = typeof body[key] === 'string' ? (body[key] as string).trim() || null : null;
      }
      if (body.isPublic !== undefined) {
        if (typeof body.isPublic !== 'boolean') {
          return reply
            .status(400)
            .send(formatError('isPublic must be a boolean', ErrorCodes.VALIDATION_ERROR));
        }
        data.isPublic = body.isPublic;
      }
      if (body.username !== undefined) {
        if (typeof body.username !== 'string') {
          return reply
            .status(400)
            .send(formatError('username must be a string', ErrorCodes.VALIDATION_ERROR));
        }
        const username = body.username.trim();
        if (username.length < 3 || username.length > 50 || !/^[a-zA-Z0-9_-]+$/.test(username)) {
          return reply
            .status(400)
            .send(
              formatError(
                'username must be 3-50 letters, numbers, underscores or hyphens',
                ErrorCodes.VALIDATION_ERROR
              )
            );
        }
        if (username !== creator.username) {
          const existing = await prisma.creator.findUnique({ where: { username } });
          if (existing && existing.id !== creator.id) {
            return reply
              .status(409)
              .send(formatError('Username is already taken', ErrorCodes.CONFLICT));
          }
        }
        data.username = username;
      }
      if (Object.keys(data).length === 0) {
        return reply
          .status(400)
          .send(formatError('No profile fields provided', ErrorCodes.VALIDATION_ERROR));
      }

      try {
        const updated = await prisma.creator.update({ where: { id }, data });
        return reply.send(formatSuccess(publicCreator(updated)));
      } catch (error) {
        if (isUniqueViolation(error)) {
          return reply
            .status(409)
            .send(formatError('Username is already taken', ErrorCodes.CONFLICT));
        }
        throw error;
      }
    });
  };
}

type CommercePrisma = Pick<
  PrismaClient,
  'user' | 'creator' | 'accountFreeze' | 'tip' | 'tipMedia' | 'payout' | 'webhook' | 'stellarAsset'
>;

export function creatorCommerceRoutes(prisma: CommercePrisma) {
  return async (app: FastifyInstance) => {
    app.post('/api/v1/tips', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;
      const body = (request.body ?? {}) as Record<string, any>;
      const creatorId = typeof body.creatorId === 'string' ? body.creatorId : '';
      const amount = Number(body.amount);
      if (!creatorId || !Number.isFinite(amount) || amount <= 0) {
        return reply
          .status(400)
          .send(
            formatError('creatorId and a positive amount are required', ErrorCodes.VALIDATION_ERROR)
          );
      }
      if (body.mediaIds !== undefined && !Array.isArray(body.mediaIds)) {
        return reply
          .status(400)
          .send(formatError('mediaIds must be an array of strings', ErrorCodes.VALIDATION_ERROR));
      }
      const mediaIds = Array.isArray(body.mediaIds)
        ? body.mediaIds.filter((id: unknown) => typeof id === 'string')
        : [];
      if (mediaIds.length !== (Array.isArray(body.mediaIds) ? body.mediaIds.length : 0)) {
        return reply
          .status(400)
          .send(formatError('mediaIds must be an array of strings', ErrorCodes.VALIDATION_ERROR));
      }
      if (mediaIds.length > MAX_MEDIA_PER_TIP) {
        return reply
          .status(400)
          .send(
            formatError(
              `A tip can carry at most ${MAX_MEDIA_PER_TIP} media items`,
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      const assetValidation = await validateWhitelistedAsset(prisma, {
        assetCode: body.assetCode,
        currency: body.currency,
        assetIssuer: body.assetIssuer,
      });
      if (assetValidation.ok === false) {
        return reply
          .status(400)
          .send(formatError(assetValidation.message, ErrorCodes.INVALID_CURRENCY));
      }

      const creator = await prisma.creator.findUnique({
        where: { id: creatorId },
        select: { id: true },
      });
      if (!creator)
        return reply.status(404).send(formatError('Creator not found', ErrorCodes.NOT_FOUND));

      if (typeof body.idempotencyKey === 'string' && body.idempotencyKey) {
        const existing = await prisma.tip.findUnique({
          where: { idempotencyKey: body.idempotencyKey },
        });
        if (existing) {
          if (existing.fromUserId !== actor.id || existing.creatorId !== creator.id) {
            return reply
              .status(409)
              .send(formatError('Idempotency key is already in use', ErrorCodes.CONFLICT));
          }
          return reply.send(formatSuccess(existing));
        }
      }

      if (await rejectIfFrozen(prisma, reply, creator.id, 'tip.create')) return reply;

      let media: any[] = [];
      if (mediaIds.length > 0) {
        media = await prisma.tipMedia.findMany({
          where: { id: { in: mediaIds }, userId: actor.id, status: 'ready', tipId: null },
        });
        if (media.length !== mediaIds.length) {
          return reply
            .status(400)
            .send(
              formatError(
                'Media must be owned by the sender, ready, and unattached',
                ErrorCodes.VALIDATION_ERROR
              )
            );
        }
      }

      const tip = await prisma.tip.create({
        data: {
          fromUserId: actor.id,
          creatorId: creator.id,
          amount,
          assetId: assetValidation.asset.id,
          assetCode: assetValidation.asset.code,
          assetIssuer: assetValidation.asset.issuer,
          assetDecimals: assetValidation.asset.decimals,
          message: typeof body.message === 'string' ? body.message : null,
          status: 'pending',
          idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : null,
        },
      });

      if (mediaIds.length > 0) {
        await prisma.tipMedia.updateMany({
          where: { id: { in: mediaIds }, userId: actor.id, status: 'ready', tipId: null },
          data: { tipId: tip.id, attachedAt: new Date() },
        });
      }
      return reply.status(201).send(formatSuccess({ tip, media }));
    });

    const payoutHandler = async (request: FastifyRequest, reply: FastifyReply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;
      const creator = await prisma.creator.findUnique({ where: { userId: actor.id } });
      if (!creator)
        return reply
          .status(404)
          .send(formatError('Creator profile not found', ErrorCodes.NOT_FOUND));
      if (await rejectIfFrozen(prisma, reply, creator.id, 'payout.request')) return reply;

      const body = (request.body ?? {}) as Record<string, any>;
      const amount = Number(body.amount);
      const walletAddress = [body.walletAddress, body.destination, body.address].find(
        (value) => typeof value === 'string' && value.trim().length > 0
      ) as string | undefined;
      if (!Number.isFinite(amount) || amount <= 0 || !walletAddress) {
        return reply
          .status(400)
          .send(formatError('amount and walletAddress are required', ErrorCodes.VALIDATION_ERROR));
      }
      const payout = await prisma.payout.create({
        data: {
          creatorId: creator.id,
          amount,
          walletAddress: walletAddress.trim(),
          status: 'pending',
        },
      });
      return reply.status(201).send(formatSuccess(payout));
    };
    app.post('/api/v1/creators/payout', payoutHandler);
    app.post('/api/v1/payouts', payoutHandler);

    app.post('/api/v1/webhooks', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;
      const creator = await prisma.creator.findUnique({
        where: { userId: actor.id },
        select: { id: true },
      });
      if (!creator)
        return reply
          .status(404)
          .send(formatError('Creator profile not found', ErrorCodes.NOT_FOUND));
      if (await rejectIfFrozen(prisma, reply, creator.id, 'webhook.register')) return reply;

      const body = (request.body ?? {}) as Record<string, any>;
      if (typeof body.url !== 'string') {
        return reply.status(400).send(formatError('url is required', ErrorCodes.VALIDATION_ERROR));
      }
      try {
        new URL(body.url);
      } catch {
        return reply
          .status(400)
          .send(formatError('url must be a valid URL', ErrorCodes.VALIDATION_ERROR));
      }
      if (
        !Array.isArray(body.events) ||
        body.events.length === 0 ||
        body.events.some((event: unknown) => typeof event !== 'string')
      ) {
        return reply
          .status(400)
          .send(
            formatError('events must be a non-empty array of strings', ErrorCodes.VALIDATION_ERROR)
          );
      }
      const webhook = await prisma.webhook.create({
        data: {
          creatorId: creator.id,
          url: body.url,
          events: body.events,
          secret: randomBytes(32).toString('hex'),
          active: true,
        },
      });
      return reply.status(201).send(formatSuccess(webhook));
    });
  };
}

export interface MediaStorageIO {
  put(storageKey: string, body: Buffer): Promise<void>;
  get(storageKey: string): Promise<Buffer>;
  pathForKey?(storageKey: string): string;
}

export interface MediaScanResult {
  clean: boolean;
  scanner: string;
  signature?: string | null;
}

export interface MediaProcessResult {
  derivatives: any[];
  processingStatus: 'pending' | 'done' | 'skipped' | 'failed';
  processingError?: string | null;
}

export interface MediaRouteOptions {
  storage?: MediaStorageIO;
  storageRoot?: string;
  scanner?: (buffer: Buffer) => Promise<MediaScanResult>;
  processor?: (input: {
    storageKey: string;
    mimeType: string;
    kind: string;
    buffer: Buffer;
    storage: MediaStorageIO;
  }) => Promise<MediaProcessResult>;
  now?: () => Date;
}

function envPositiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function maxBytesForMime(mimeType: string): number {
  return mimeType.startsWith('video/')
    ? envPositiveInt('MEDIA_MAX_VIDEO_BYTES', 500_000_000)
    : envPositiveInt('MEDIA_MAX_IMAGE_BYTES', 10_000_000);
}

function mediaKind(mimeType: string): 'image' | 'video' | null {
  if (IMAGE_MIME_TYPES.has(mimeType)) return 'image';
  if (VIDEO_MIME_TYPES.has(mimeType)) return 'video';
  return null;
}

function mimeExtension(mimeType: string): string {
  return (
    {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'video/mp4': '.mp4',
      'video/webm': '.webm',
    }[mimeType] ?? '.bin'
  );
}

function createLocalMediaStorage(root: string): MediaStorageIO {
  const base = path.resolve(root);
  const resolveKey = (storageKey: string) => {
    const resolved = path.resolve(base, storageKey);
    if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) {
      throw new Error('Invalid media storage key');
    }
    return resolved;
  };
  return {
    async put(storageKey, body) {
      const filePath = resolveKey(storageKey);
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, body);
    },
    async get(storageKey) {
      return readFile(resolveKey(storageKey));
    },
    pathForKey(storageKey) {
      return resolveKey(storageKey);
    },
  };
}

function decodeBase64(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const buffer = Buffer.from(value, 'base64');
  return buffer.length > 0 ? buffer : null;
}

async function scanWithClamAv(buffer: Buffer): Promise<MediaScanResult> {
  const host = process.env.CLAMAV_HOST ?? 'localhost';
  const port = envPositiveInt('CLAMAV_PORT', 3310);
  const timeout = envPositiveInt('CLAMAV_TIMEOUT_MS', 30_000);
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let response = '';
    socket.setTimeout(timeout, () => socket.destroy(new Error('ClamAV scan timed out')));
    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      for (let offset = 0; offset < buffer.length; offset += 64 * 1024) {
        const chunk = buffer.subarray(offset, offset + 64 * 1024);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(chunk.length, 0);
        socket.write(length);
        socket.write(chunk);
      }
      socket.write(Buffer.alloc(4));
      socket.end();
    });
    socket.on('data', (data) => {
      response += data.toString('utf8');
    });
    socket.on('end', () => {
      const line = response.split('\0').find((entry) => entry.includes('stream:'));
      if (!line) {
        reject(new Error('ClamAV returned an unreadable response'));
        return;
      }
      if (line.includes('FOUND')) {
        resolve({ clean: false, scanner: 'clamav', signature: line.trim() });
      } else if (line.includes('OK')) {
        resolve({ clean: true, scanner: 'clamav', signature: null });
      } else {
        reject(new Error(`ClamAV returned: ${line.trim()}`));
      }
    });
    socket.on('error', reject);
  });
}

async function defaultScanner(buffer: Buffer): Promise<MediaScanResult> {
  if ((process.env.MEDIA_SCANNER ?? 'none') === 'clamav') return scanWithClamAv(buffer);
  return { clean: true, scanner: 'none', signature: null };
}

async function defaultProcessor(input: {
  storageKey: string;
  mimeType: string;
  kind: string;
  buffer: Buffer;
  storage: MediaStorageIO;
}): Promise<MediaProcessResult> {
  if (input.kind !== 'video' || (process.env.MEDIA_PROCESSOR ?? 'none') !== 'ffmpeg') {
    return { derivatives: [], processingStatus: 'skipped', processingError: null };
  }
  const inputPath = input.storage.pathForKey?.(input.storageKey);
  if (!inputPath) {
    return {
      derivatives: [],
      processingStatus: 'failed',
      processingError: 'ffmpeg processing requires local media storage',
    };
  }
  const derivativeKey = `${input.storageKey}.optimized.mp4`;
  const outputPath = input.storage.pathForKey?.(derivativeKey);
  if (!outputPath) {
    return {
      derivatives: [],
      processingStatus: 'failed',
      processingError: 'Unable to resolve derivative path',
    };
  }
  const ffmpeg = process.env.MEDIA_FFMPEG_PATH ?? 'ffmpeg';
  await execFileAsync(
    ffmpeg,
    [
      '-y',
      '-i',
      inputPath,
      '-vf',
      'scale=1280:-2',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      outputPath,
    ],
    { timeout: 120_000, maxBuffer: 1024 * 1024 }
  );
  const derivativeBytes = (await input.storage.get(derivativeKey)).length;
  return {
    derivatives: [
      { variant: 'optimized', key: derivativeKey, mimeType: 'video/mp4', bytes: derivativeBytes },
    ],
    processingStatus: 'done',
    processingError: null,
  };
}

function mediaView(media: any) {
  return {
    id: media.id,
    userId: media.userId,
    tipId: media.tipId ?? null,
    kind: media.kind,
    status: media.status,
    mimeType: media.mimeType,
    fileName: media.fileName,
    sizeBytes: media.sizeBytes,
    width: media.width ?? null,
    height: media.height ?? null,
    durationSeconds: media.durationSeconds ?? null,
    derivatives: media.derivatives ?? [],
    processingStatus: media.processingStatus,
    processingError: media.processingError ?? null,
    scanner: media.scanner ?? null,
    scanSignature: media.scanSignature ?? null,
    scanCompletedAt: media.scanCompletedAt ?? null,
    uploadedAt: media.uploadedAt ?? null,
    attachedAt: media.attachedAt ?? null,
    url: `/api/v1/media/${media.id}/content`,
    createdAt: media.createdAt,
    updatedAt: media.updatedAt,
  };
}

type MediaPrisma = Pick<PrismaClient, 'user' | 'tipMedia'> &
  Partial<Pick<PrismaClient, 'mediaQuota'>>;

async function storeMediaContent(
  prisma: MediaPrisma,
  storage: MediaStorageIO,
  userId: string,
  mediaId: string,
  body: Buffer
): Promise<{ status: number; payload: any; media?: any }> {
  const media = await prisma.tipMedia.findUnique({ where: { id: mediaId } });
  if (!media || media.userId !== userId) {
    return { status: 404, payload: formatError('Media not found', ErrorCodes.NOT_FOUND) };
  }
  if (media.status !== 'pending') {
    return {
      status: 409,
      payload: formatError('Media upload is already finalized', ErrorCodes.CONFLICT, {
        status: media.status,
      }),
    };
  }
  if (body.length === 0 || body.length > maxBytesForMime(media.mimeType)) {
    await prisma.tipMedia.update({
      where: { id: media.id },
      data: { status: 'rejected', processingError: 'Uploaded content exceeds the allowed size' },
    });
    return {
      status: 413,
      payload: formatError('Media exceeds the allowed size', ErrorCodes.PAYLOAD_TOO_LARGE),
    };
  }
  await storage.put(media.storageKey, body);
  const updated = await prisma.tipMedia.update({
    where: { id: media.id },
    data: { status: 'uploaded', sizeBytes: body.length, uploadedAt: new Date() },
  });
  return { status: 200, payload: formatSuccess(mediaView(updated)), media: updated };
}

async function completeMediaUpload(
  prisma: MediaPrisma,
  storage: MediaStorageIO,
  scanner: (buffer: Buffer) => Promise<MediaScanResult>,
  processor: (input: {
    storageKey: string;
    mimeType: string;
    kind: string;
    buffer: Buffer;
    storage: MediaStorageIO;
  }) => Promise<MediaProcessResult>,
  userId: string,
  mediaId: string,
  now: Date
): Promise<{ status: number; payload: any }> {
  const media = await prisma.tipMedia.findUnique({ where: { id: mediaId } });
  if (!media || media.userId !== userId) {
    return { status: 404, payload: formatError('Media not found', ErrorCodes.NOT_FOUND) };
  }
  if (media.status === 'ready') {
    return { status: 200, payload: formatSuccess(mediaView(media)) };
  }
  if (media.status !== 'pending' && media.status !== 'uploaded') {
    return {
      status: 409,
      payload: formatError('Media cannot be completed in its current state', ErrorCodes.CONFLICT, {
        status: media.status,
      }),
    };
  }
  if (media.status === 'pending') {
    return {
      status: 409,
      payload: formatError('Upload media content before completing', ErrorCodes.CONFLICT),
    };
  }

  await prisma.tipMedia.update({ where: { id: media.id }, data: { status: 'scanning' } });
  let buffer: Buffer;
  try {
    buffer = await storage.get(media.storageKey);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Uploaded content is missing';
    await prisma.tipMedia.update({
      where: { id: media.id },
      data: { status: 'failed', processingError: message },
    });
    return {
      status: 409,
      payload: formatError('Uploaded media content is missing', ErrorCodes.CONFLICT),
    };
  }

  if (buffer.length === 0 || buffer.length > maxBytesForMime(media.mimeType)) {
    await prisma.tipMedia.update({
      where: { id: media.id },
      data: { status: 'rejected', processingError: 'Uploaded content exceeds the allowed size' },
    });
    return {
      status: 413,
      payload: formatError('Media exceeds the allowed size', ErrorCodes.PAYLOAD_TOO_LARGE),
    };
  }

  let scan: MediaScanResult;
  try {
    scan = await scanner(buffer);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Media scan failed';
    await prisma.tipMedia.update({
      where: { id: media.id },
      data: { status: 'failed', processingError: message },
    });
    return {
      status: 502,
      payload: formatError('Media scanning failed', ErrorCodes.EXTERNAL_SERVICE_ERROR),
    };
  }

  if (!scan.clean) {
    await prisma.tipMedia.update({
      where: { id: media.id },
      data: {
        status: 'rejected',
        scanner: scan.scanner,
        scanSignature: scan.signature ?? 'malware',
        scanCompletedAt: now,
        processingError: 'Media rejected by scanner',
      },
    });
    return {
      status: 422,
      payload: formatError('Media rejected by scanner', ErrorCodes.VALIDATION_ERROR, {
        signature: scan.signature,
      }),
    };
  }

  let processing: MediaProcessResult;
  try {
    processing = await processor({
      storageKey: media.storageKey,
      mimeType: media.mimeType,
      kind: media.kind,
      buffer,
      storage,
    });
  } catch (error) {
    processing = {
      derivatives: [],
      processingStatus: 'failed',
      processingError: error instanceof Error ? error.message : 'Media processing failed',
    };
  }

  const updated = await prisma.tipMedia.update({
    where: { id: media.id },
    data: {
      status: 'ready',
      sizeBytes: buffer.length,
      uploadedAt: media.uploadedAt ?? now,
      scanner: scan.scanner,
      scanSignature: null,
      scanCompletedAt: now,
      processingStatus: processing.processingStatus,
      processingError: processing.processingError ?? null,
      derivatives: processing.derivatives ?? [],
    },
  });

  const quota = prisma.mediaQuota;
  if (quota?.upsert) {
    await quota.upsert({
      where: { userId },
      create: {
        userId,
        usedBytes: buffer.length,
        fileCount: 1,
        limitBytes: envPositiveInt('MEDIA_DEFAULT_QUOTA_BYTES', 1_000_000_000),
      },
      update: {
        usedBytes: { increment: buffer.length },
        fileCount: { increment: 1 },
      },
    });
  }

  return { status: 200, payload: formatSuccess(mediaView(updated)) };
}

export function tipMediaRoutes(prisma: MediaPrisma, options: MediaRouteOptions = {}) {
  const storage =
    options.storage ??
    createLocalMediaStorage(
      options.storageRoot ?? process.env.MEDIA_LOCAL_ROOT ?? './private/media'
    );
  const scanner = options.scanner ?? defaultScanner;
  const processor = options.processor ?? defaultProcessor;
  const now = options.now ?? (() => new Date());

  return async (app: FastifyInstance) => {
    app.post(
      '/api/v1/media/upload',
      { bodyLimit: getMediaUploadBodyLimitBytes() },
      async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;
      const body = (request.body ?? {}) as Record<string, any>;
      const fileName = String(body.fileName ?? body.name ?? body.filename ?? '').trim();
      const mimeType = String(body.mimeType ?? body.contentType ?? body.mime ?? '')
        .trim()
        .toLowerCase();
      const kind = mediaKind(mimeType);
      if (
        !fileName ||
        fileName.includes('/') ||
        fileName.includes('\\') ||
        fileName.includes('\0')
      ) {
        return reply
          .status(400)
          .send(
            formatError(
              'fileName is required and must not contain a path',
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }
      if (!kind) {
        return reply
          .status(400)
          .send(
            formatError(
              'mimeType must be a supported image or video type',
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      const content = decodeBase64(body.content ?? body.contentBase64 ?? body.data);
      const declaredSize = Number(
        body.sizeBytes ?? body.size ?? body.contentLength ?? content?.length ?? 0
      );
      if (
        !Number.isInteger(declaredSize) ||
        declaredSize <= 0 ||
        declaredSize > maxBytesForMime(mimeType)
      ) {
        return reply
          .status(400)
          .send(
            formatError('sizeBytes is outside the allowed media size', ErrorCodes.VALIDATION_ERROR)
          );
      }

      const id = randomUUID();
      const storageKey = `media/${actor.id}/${id}/original${mimeExtension(mimeType)}`;
      const media = await prisma.tipMedia.create({
        data: {
          id,
          userId: actor.id,
          kind,
          status: 'pending',
          mimeType,
          fileName,
          storageKey,
          sizeBytes: declaredSize,
          processingStatus: 'pending',
          derivatives: [],
        },
      });

      if (!content) {
        return reply.status(201).send(
          formatSuccess({
            media: mediaView(media),
            upload: {
              url: `/api/v1/media/${id}/content`,
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              expiresAt: new Date(
                Date.now() + envPositiveInt('MEDIA_UPLOAD_TTL_SECONDS', 3_600) * 1_000
              ).toISOString(),
            },
          })
        );
      }

      if (
        content.length !== declaredSize &&
        body.sizeBytes === undefined &&
        body.size === undefined &&
        body.contentLength === undefined
      ) {
        await prisma.tipMedia.update({ where: { id }, data: { sizeBytes: content.length } });
      }
      const stored = await storeMediaContent(prisma, storage, actor.id, id, content);
      if (stored.status !== 200 || !stored.media) {
        return reply.status(stored.status).send(stored.payload);
      }
      const completed = await completeMediaUpload(
        prisma,
        storage,
        scanner,
        processor,
        actor.id,
        id,
        now()
      );
      return reply
        .status(completed.status === 200 ? 201 : completed.status)
        .send(completed.payload);
    });

    app.put(
      '/api/v1/media/:mediaId/content',
      { bodyLimit: getMediaUploadBodyLimitBytes() },
      async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;
      const { mediaId } = request.params as { mediaId: string };
      const body = (request.body ?? {}) as Record<string, any>;
      const content = decodeBase64(body.content ?? body.contentBase64 ?? body.data);
      if (!content) {
        return reply
          .status(400)
          .send(
            formatError('content must be a base64 encoded string', ErrorCodes.VALIDATION_ERROR)
          );
      }
      const result = await storeMediaContent(prisma, storage, actor.id, mediaId, content);
      return reply.status(result.status).send(result.payload);
    });

    app.post('/api/v1/media/:mediaId/complete', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;
      const { mediaId } = request.params as { mediaId: string };
      const result = await completeMediaUpload(
        prisma,
        storage,
        scanner,
        processor,
        actor.id,
        mediaId,
        now()
      );
      return reply.status(result.status).send(result.payload);
    });
  };
}

type TierPrisma = Pick<PrismaClient, 'user' | 'referralTier'>;

function validCommissionRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

async function clearDefaultTiers(prisma: TierPrisma, exceptId?: string) {
  await prisma.referralTier.updateMany({
    where: { isDefault: true, ...(exceptId ? { id: { not: exceptId } } : {}) },
    data: { isDefault: false },
  });
}

export function referralTierRoutes(prisma: TierPrisma) {
  return async (app: FastifyInstance) => {
    app.get('/api/v1/admin/referral-tiers', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;
      const tiers = await prisma.referralTier.findMany({ orderBy: { name: 'asc' } });
      return reply.send(formatSuccess({ tiers }));
    });

    app.post('/api/v1/admin/referral-tiers', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;
      const body = (request.body ?? {}) as Record<string, any>;
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 100) {
        return reply.status(400).send(formatError('name is required', ErrorCodes.VALIDATION_ERROR));
      }
      if (!validCommissionRate(body.commissionRate)) {
        return reply
          .status(400)
          .send(
            formatError(
              'commissionRate must be a number between 0 and 1',
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }
      const existing = await prisma.referralTier.findUnique({ where: { name } });
      if (existing)
        return reply
          .status(409)
          .send(formatError('Referral tier already exists', ErrorCodes.CONFLICT));
      if (body.isDefault === true) await clearDefaultTiers(prisma);
      try {
        const tier = await prisma.referralTier.create({
          data: {
            name,
            description: typeof body.description === 'string' ? body.description : null,
            commissionRate: body.commissionRate,
            isDefault: body.isDefault === true,
          },
        });
        return reply.status(201).send(formatSuccess(tier));
      } catch (error) {
        if (isUniqueViolation(error)) {
          return reply
            .status(409)
            .send(formatError('Referral tier already exists', ErrorCodes.CONFLICT));
        }
        throw error;
      }
    });

    app.patch('/api/v1/admin/referral-tiers/:id', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;
      const { id } = request.params as { id: string };
      const tier = await prisma.referralTier.findUnique({ where: { id } });
      if (!tier)
        return reply.status(404).send(formatError('Referral tier not found', ErrorCodes.NOT_FOUND));

      const body = (request.body ?? {}) as Record<string, any>;
      const data: Record<string, any> = {};
      if (body.name !== undefined) {
        if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 100) {
          return reply
            .status(400)
            .send(formatError('name must be a non-empty string', ErrorCodes.VALIDATION_ERROR));
        }
        const name = body.name.trim();
        if (name !== tier.name) {
          const existing = await prisma.referralTier.findUnique({ where: { name } });
          if (existing && existing.id !== tier.id) {
            return reply
              .status(409)
              .send(formatError('Referral tier already exists', ErrorCodes.CONFLICT));
          }
        }
        data.name = name;
      }
      if (body.description !== undefined) {
        if (body.description !== null && typeof body.description !== 'string') {
          return reply
            .status(400)
            .send(formatError('description must be a string or null', ErrorCodes.VALIDATION_ERROR));
        }
        data.description = body.description;
      }
      if (body.commissionRate !== undefined) {
        if (!validCommissionRate(body.commissionRate)) {
          return reply
            .status(400)
            .send(
              formatError(
                'commissionRate must be a number between 0 and 1',
                ErrorCodes.VALIDATION_ERROR
              )
            );
        }
        data.commissionRate = body.commissionRate;
      }
      if (body.isDefault !== undefined) {
        if (typeof body.isDefault !== 'boolean') {
          return reply
            .status(400)
            .send(formatError('isDefault must be a boolean', ErrorCodes.VALIDATION_ERROR));
        }
        data.isDefault = body.isDefault;
      }
      if (Object.keys(data).length === 0) {
        return reply
          .status(400)
          .send(formatError('No tier fields provided', ErrorCodes.VALIDATION_ERROR));
      }
      if (data.isDefault === true) await clearDefaultTiers(prisma, tier.id);
      try {
        const updated = await prisma.referralTier.update({ where: { id }, data });
        return reply.send(formatSuccess(updated));
      } catch (error) {
        if (isUniqueViolation(error)) {
          return reply
            .status(409)
            .send(formatError('Referral tier already exists', ErrorCodes.CONFLICT));
        }
        throw error;
      }
    });
  };
}

type OperationsPrisma = Pick<
  PrismaClient,
  | 'user'
  | 'creator'
  | 'accountFreeze'
  | 'tip'
  | 'tipMedia'
  | 'payout'
  | 'webhook'
  | 'referralTier'
  | 'stellarAsset'
> &
  Partial<Pick<PrismaClient, 'mediaQuota'>>;

export function creatorOperationsRoutes(prisma: OperationsPrisma, options: MediaRouteOptions = {}) {
  return async (app: FastifyInstance) => {
    app.register(creatorProfileRoutes(prisma));
    app.register(creatorCommerceRoutes(prisma));
    app.register(tipMediaRoutes(prisma, options));
    app.register(referralTierRoutes(prisma));
  };
}

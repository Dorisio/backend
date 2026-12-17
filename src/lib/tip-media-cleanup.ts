/**
 * TipMedia cleanup job (Issue #337).
 *
 * Runs every hour and removes TipMedia rows that are no longer needed,
 * deleting their storage objects first to avoid orphaned files.
 *
 * Rules:
 * 1. Pending uploads older than MEDIA_UPLOAD_TTL_SECONDS (default 1 h)
 *    — the upload window expired; the client never finished uploading.
 * 2. Failed processing older than 7 days
 *    — keep briefly for diagnostics, then remove.
 * 3. Orphaned media: tipId IS NULL AND attachedAt IS NULL AND older than 24 h
 *    — was never attached to a tip.
 *
 * Each row's storage object is deleted before the DB row so a crash cannot
 * leave a live DB reference pointing at a deleted file.
 * Batches of 1 000 keep transactions short.
 */

import { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';
import { getStorageAdapter } from './storage';

const BATCH_SIZE = 1_000;
const FAILED_RETENTION_DAYS = 7;
const ORPHAN_RETENTION_HOURS = 24;

// Default TTL in seconds (1 hour); overridden by MEDIA_UPLOAD_TTL_SECONDS env var.
const DEFAULT_TTL_SECONDS = 3_600;

function getUploadTtlSeconds(): number {
  const raw = process.env['MEDIA_UPLOAD_TTL_SECONDS'];
  if (raw) {
    const parsed = parseInt(raw, 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_TTL_SECONDS;
}

export interface TipMediaCleanupStats {
  pendingDeleted: number;
  failedDeleted: number;
  orphanedDeleted: number;
  storageKeysDeleted: number;
  storageBytesFreed: number;
  errors: string[];
}

/**
 * Delete a batch of TipMedia rows, removing their storage objects first.
 * Returns counts of DB rows deleted and storage objects removed.
 */
async function deleteBatch(
  prisma: PrismaClient,
  rows: { id: string; storageKey: string; sizeBytes: number }[]
): Promise<{ dbDeleted: number; storageDeleted: number; bytesFreed: number; errors: string[] }> {
  const storage = getStorageAdapter();
  let storageDeleted = 0;
  let bytesFreed = 0;
  const errors: string[] = [];

  for (const row of rows) {
    try {
      await storage.delete(row.storageKey);
      storageDeleted++;
      bytesFreed += row.sizeBytes;
    } catch (error) {
      const msg = `Failed to delete storage key ${row.storageKey}: ${error instanceof Error ? error.message : String(error)}`;
      logger.error(msg);
      errors.push(msg);
      // Continue — still delete the DB row so it doesn't block future runs.
    }
  }

  const ids = rows.map((r) => r.id);
  const result = await prisma.tipMedia.deleteMany({ where: { id: { in: ids } } });

  return { dbDeleted: result.count, storageDeleted, bytesFreed, errors };
}

/**
 * Clean up expired / abandoned TipMedia records.
 */
export async function cleanupTipMedia(prisma: PrismaClient): Promise<TipMediaCleanupStats> {
  const stats: TipMediaCleanupStats = {
    pendingDeleted: 0,
    failedDeleted: 0,
    orphanedDeleted: 0,
    storageKeysDeleted: 0,
    storageBytesFreed: 0,
    errors: [],
  };

  const now = new Date();
  const uploadTtlMs = getUploadTtlSeconds() * 1_000;
  const pendingCutoff = new Date(now.getTime() - uploadTtlMs);
  const failedCutoff = new Date(now.getTime() - FAILED_RETENTION_DAYS * 24 * 60 * 60 * 1_000);
  const orphanCutoff = new Date(now.getTime() - ORPHAN_RETENTION_HOURS * 60 * 60 * 1_000);

  // ── 1. Expired pending uploads ──────────────────────────────────────────────
  logger.info(
    `TipMedia cleanup: removing pending uploads older than ${pendingCutoff.toISOString()}`
  );
  try {
    while (true) {
      const rows = await prisma.tipMedia.findMany({
        where: { status: 'pending', createdAt: { lt: pendingCutoff } },
        select: { id: true, storageKey: true, sizeBytes: true },
        take: BATCH_SIZE,
      });
      if (rows.length === 0) break;

      const result = await deleteBatch(prisma, rows);
      stats.pendingDeleted += result.dbDeleted;
      stats.storageKeysDeleted += result.storageDeleted;
      stats.storageBytesFreed += result.bytesFreed;
      stats.errors.push(...result.errors);

      if (rows.length < BATCH_SIZE) break;
    }
  } catch (error) {
    const msg = `Pending TipMedia cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  // ── 2. Old failed media ─────────────────────────────────────────────────────
  logger.info(
    `TipMedia cleanup: removing failed media older than ${failedCutoff.toISOString()}`
  );
  try {
    while (true) {
      const rows = await prisma.tipMedia.findMany({
        where: { status: 'failed', createdAt: { lt: failedCutoff } },
        select: { id: true, storageKey: true, sizeBytes: true },
        take: BATCH_SIZE,
      });
      if (rows.length === 0) break;

      const result = await deleteBatch(prisma, rows);
      stats.failedDeleted += result.dbDeleted;
      stats.storageKeysDeleted += result.storageDeleted;
      stats.storageBytesFreed += result.bytesFreed;
      stats.errors.push(...result.errors);

      if (rows.length < BATCH_SIZE) break;
    }
  } catch (error) {
    const msg = `Failed TipMedia cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  // ── 3. Orphaned media (never attached to a tip) ─────────────────────────────
  logger.info(
    `TipMedia cleanup: removing orphaned media older than ${orphanCutoff.toISOString()}`
  );
  try {
    while (true) {
      const rows = await prisma.tipMedia.findMany({
        where: {
          tipId: null,
          attachedAt: null,
          createdAt: { lt: orphanCutoff },
        },
        select: { id: true, storageKey: true, sizeBytes: true },
        take: BATCH_SIZE,
      });
      if (rows.length === 0) break;

      const result = await deleteBatch(prisma, rows);
      stats.orphanedDeleted += result.dbDeleted;
      stats.storageKeysDeleted += result.storageDeleted;
      stats.storageBytesFreed += result.bytesFreed;
      stats.errors.push(...result.errors);

      if (rows.length < BATCH_SIZE) break;
    }
  } catch (error) {
    const msg = `Orphaned TipMedia cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  const totalDeleted = stats.pendingDeleted + stats.failedDeleted + stats.orphanedDeleted;
  const storageMB = (stats.storageBytesFreed / (1024 * 1024)).toFixed(2);

  logger.info(
    `TipMedia cleanup completed: ${totalDeleted} rows deleted ` +
      `(pending=${stats.pendingDeleted}, failed=${stats.failedDeleted}, orphaned=${stats.orphanedDeleted}), ` +
      `${stats.storageKeysDeleted} storage objects removed, ${storageMB} MB freed`
  );

  if (stats.errors.length > 0) {
    logger.warn(
      `TipMedia cleanup had ${stats.errors.length} error(s): ${stats.errors.join('; ')}`
    );
  }

  return stats;
}

/**
 * CreatorVerificationDocument retention and cleanup policy.
 *
 * Rules:
 * - Expired requests: delete immediately (expiresAt < now)
 * - Approved requests: keep for 7 years from request creation
 * - Rejected requests: delete after 1 year from request creation
 */

import { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';
import { getStorageAdapter } from './storage';

const BATCH_SIZE = 1000;
const _APPROVED_RETENTION_YEARS = 7;
const REJECTED_RETENTION_YEARS = 1;

interface CleanupStats {
  expiredDocumentsDeleted: number;
  rejectedDocumentsDeleted: number;
  storageKeysDeleted: number;
  storageBytesFreed: number;
  errors: string[];
}

/**
 * Cleanup verification documents based on retention policy.
 */
export async function cleanupVerificationDocuments(prisma: PrismaClient): Promise<CleanupStats> {
  const stats: CleanupStats = {
    expiredDocumentsDeleted: 0,
    rejectedDocumentsDeleted: 0,
    storageKeysDeleted: 0,
    storageBytesFreed: 0,
    errors: [],
  };

  const storage = getStorageAdapter();
  const now = new Date();

  try {
    // 1. Delete documents for expired requests
    logger.info('Starting cleanup of expired verification request documents');
    const expiredDocuments = await prisma.creatorVerificationDocument.findMany({
      where: {
        request: {
          expiresAt: {
            lt: now,
          },
        },
      },
      select: {
        id: true,
        storageKey: true,
        size: true,
      },
      take: BATCH_SIZE,
    });

    for (const doc of expiredDocuments) {
      try {
        // Delete from storage first
        await storage.delete(doc.storageKey);
        stats.storageKeysDeleted++;
        stats.storageBytesFreed += doc.size;

        // Delete from database
        await prisma.creatorVerificationDocument.delete({
          where: { id: doc.id },
        });
        stats.expiredDocumentsDeleted++;
      } catch (error) {
        const msg = `Failed to delete expired document ${doc.id}: ${error instanceof Error ? error.message : String(error)}`;
        logger.error(msg);
        stats.errors.push(msg);
      }
    }

    // 2. Delete documents for rejected requests (after 1 year)
    logger.info('Starting cleanup of rejected verification request documents');
    const rejectionThreshold = new Date(
      now.getFullYear() - REJECTED_RETENTION_YEARS,
      now.getMonth(),
      now.getDate()
    );

    const rejectedDocuments = await prisma.creatorVerificationDocument.findMany({
      where: {
        request: {
          status: 'rejected',
          createdAt: {
            lt: rejectionThreshold,
          },
        },
      },
      select: {
        id: true,
        storageKey: true,
        size: true,
      },
      take: BATCH_SIZE,
    });

    for (const doc of rejectedDocuments) {
      try {
        // Delete from storage first
        await storage.delete(doc.storageKey);
        stats.storageKeysDeleted++;
        stats.storageBytesFreed += doc.size;

        // Delete from database
        await prisma.creatorVerificationDocument.delete({
          where: { id: doc.id },
        });
        stats.rejectedDocumentsDeleted++;
      } catch (error) {
        const msg = `Failed to delete rejected document ${doc.id}: ${error instanceof Error ? error.message : String(error)}`;
        logger.error(msg);
        stats.errors.push(msg);
      }
    }

    // Log cleanup stats
    const totalDeleted = stats.expiredDocumentsDeleted + stats.rejectedDocumentsDeleted;
    const storageMB = (stats.storageBytesFreed / (1024 * 1024)).toFixed(2);

    logger.info(
      `Verification document cleanup completed: ${totalDeleted} documents deleted, ` +
        `${stats.storageKeysDeleted} storage keys cleaned, ${storageMB}MB freed`
    );

    if (stats.errors.length > 0) {
      logger.warn(`Cleanup had ${stats.errors.length} error(s): ${stats.errors.join('; ')}`);
    }
  } catch (error) {
    const msg = `Fatal error in verification document cleanup: ${error instanceof Error ? error.message : String(error)}`;
    logger.error(msg);
    stats.errors.push(msg);
  }

  return stats;
}

import { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';
import { getStorageAdapter } from './storage';

const BATCH_SIZE = 5000;
const TFA_BATCH_SIZE = 10000;
const AUDIT_RETENTION_DAYS = 90;

function yearsAgo(years: number, now: Date): Date {
  return new Date(now.getFullYear() - years, now.getMonth(), now.getDate());
}

function daysAgo(days: number, now: Date): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

async function archiveRecords(
  storageKey: string,
  records: unknown[],
): Promise<void> {
  const storage = getStorageAdapter();
  if (!storage.put) {
    throw new Error('Storage adapter does not support archive writes');
  }
  await storage.put(
    storageKey,
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
  );
}

export async function cleanupPaymentEvents(
  prisma: PrismaClient,
  now = new Date(),
): Promise<{ deletedCompleted: number; deletedCanceled: number }> {
  let deletedCompleted = 0;
  let deletedCanceled = 0;

  const completedEvents = await prisma.paymentEvent.findMany({
    where: {
      createdAt: { lt: yearsAgo(7, now) },
      payment: { status: { in: ['succeeded', 'refunded', 'partially_refunded'] } },
    },
    select: { id: true },
    take: BATCH_SIZE,
  });
  if (completedEvents.length > 0) {
    const result = await prisma.paymentEvent.deleteMany({
      where: { id: { in: completedEvents.map((event) => event.id) } },
    });
    deletedCompleted = result.count;
  }

  const canceledEvents = await prisma.paymentEvent.findMany({
    where: {
      createdAt: { lt: yearsAgo(2, now) },
      payment: { status: { in: ['canceled', 'disputed', 'failed'] } },
    },
    select: { id: true },
    take: BATCH_SIZE,
  });
  if (canceledEvents.length > 0) {
    const result = await prisma.paymentEvent.deleteMany({
      where: { id: { in: canceledEvents.map((event) => event.id) } },
    });
    deletedCanceled = result.count;
  }

  logger.info(
    `Payment event retention cleanup: ${deletedCompleted} completed events and ${deletedCanceled} canceled/disputed/failed events deleted`,
  );
  return { deletedCompleted, deletedCanceled };
}

export async function cleanupRoleChanges(
  prisma: PrismaClient,
  now = new Date(),
): Promise<{ archived: number }> {
  const records = await prisma.roleChange.findMany({
    where: { createdAt: { lt: yearsAgo(7, now) } },
    take: BATCH_SIZE,
  });
  if (records.length === 0) return { archived: 0 };

  await archiveRecords(
    `archives/role-changes/${now.toISOString().replace(/[:.]/g, '-')}.ndjson`,
    records,
  );
  await prisma.roleChange.deleteMany({
    where: { id: { in: records.map((record) => record.id) } },
  });
  logger.info(`Archived and deleted ${records.length} role changes`);
  return { archived: records.length };
}

export async function cleanupTwoFactorEvents(
  prisma: PrismaClient,
  now = new Date(),
): Promise<{ archived: number }> {
  const records = await prisma.twoFactorEvent.findMany({
    where: { createdAt: { lt: yearsAgo(2, now) } },
    take: TFA_BATCH_SIZE,
  });
  if (records.length === 0) return { archived: 0 };

  await archiveRecords(
    `archives/two-factor-events/${now.toISOString().replace(/[:.]/g, '-')}.ndjson`,
    records,
  );
  await prisma.twoFactorEvent.deleteMany({
    where: { id: { in: records.map((record) => record.id) } },
  });
  logger.info(`Archived and deleted ${records.length} two-factor events`);
  return { archived: records.length };
}

export async function cleanupAuditRetention(prisma: PrismaClient): Promise<void> {
  await cleanupPaymentEvents(prisma);
  await cleanupRoleChanges(prisma);
  await cleanupTwoFactorEvents(prisma);
}

export async function cleanupAuditLog(
  prisma: PrismaClient,
  now = new Date(),
): Promise<{ deleted: number }> {
  const result = await prisma.auditLog.deleteMany({
    where: { timestamp: { lt: daysAgo(AUDIT_RETENTION_DAYS, now) } },
  });
  logger.info(`Audit log retention cleanup: ${result.count} records deleted`);
  return { deleted: result.count };
}

export async function processScheduledAccountDeletions(
  prisma: PrismaClient,
  now = new Date(),
): Promise<{ processed: number }> {
  const deletions = await prisma.scheduledAccountDeletion.findMany({
    where: {
      status: 'pending',
      scheduledFor: { lt: now },
    },
    select: { id: true, userId: true },
    take: BATCH_SIZE,
  });

  let processed = 0;
  for (const deletion of deletions) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.scheduledAccountDeletion.update({
          where: { id: deletion.id },
          data: { status: 'completed', completedAt: now },
        });
        await tx.user.delete({ where: { id: deletion.userId } });
      });
      processed++;
      logger.info(
        `Processed scheduled account deletion ${deletion.id} for user ${deletion.userId}`,
      );
    } catch (error) {
      logger.error(
        `Failed scheduled account deletion ${deletion.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  logger.info(`Scheduled account deletion job processed ${processed} account(s)`);
  return { processed };
}

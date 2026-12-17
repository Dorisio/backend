/**
 * Account freeze expiry sweep worker.
 *
 * Runs on a configurable cron schedule (default every 15 minutes).  On each
 * tick it finds every AccountFreeze row where:
 *   - resolved = false   (still active)
 *   - expiresAt < now()  (the time-based window has elapsed)
 *
 * For each matching freeze it:
 *   1. Sets resolved = true, resolvedAt = now() — idempotent via the `resolved`
 *      guard on the WHERE clause, so a concurrent sweep never double-writes.
 *   2. Writes an AuditLog entry with action = "account_freeze.auto_expired" and
 *      reason = "Automatic expiry", which is distinct from the manual admin
 *      action "account_freeze.resolved" used by AdminService.unfreezeAccount.
 *
 * Freezes with duration = null (expiresAt = null) are indefinite and are
 * never touched by this sweep; they require an explicit admin action.
 */

import { Worker, Job } from 'bullmq';
import { PrismaClient } from '@prisma/client';
import { bullConnection, backoffStrategy, QUEUE_NAMES } from '../queue';
import { logger } from '../../utils/logger';
import { AuditService } from '../../services/audit.service';

/** Rows resolved per sweep — bounds execution time and memory. */
const BATCH_SIZE = 200;

/** The action string written to AuditLog for auto-expiry. Admin manual resolves
 *  use a different action so they are always distinguishable in audit queries. */
export const AUTO_EXPIRY_AUDIT_ACTION = 'account_freeze.auto_expired';

/** Reason string stored on the AuditLog entry. */
export const AUTO_EXPIRY_REASON = 'Automatic expiry';

export interface FreezeExpirySweepResult {
  expired: number;
  errors: number;
}

/**
 * Core sweep logic, exported for direct use in tests and one-off scripts.
 *
 * Accepts an optional PrismaClient for injection (tests pass a mock; the
 * worker passes the shared singleton).  Returns the number of freezes resolved
 * and the number that errored.  Idempotent: repeating the sweep with no new
 * expired freezes is a no-op.
 */
export async function expireAccountFreezes(
  now: Date = new Date(),
  prismaClient?: PrismaClient
): Promise<FreezeExpirySweepResult> {
  const db = prismaClient ?? new PrismaClient();
  const auditService = new AuditService(db.auditLog as any);

  const expired = await db.accountFreeze.findMany({
    where: {
      resolved: false,
      expiresAt: { lt: now, not: null },
    },
    select: {
      id: true,
      creatorId: true,
      reason: true,
      expiresAt: true,
    },
    orderBy: { expiresAt: 'asc' },
    take: BATCH_SIZE,
  });

  if (expired.length === 0) {
    return { expired: 0, errors: 0 };
  }

  logger.info({ count: expired.length }, 'Expiring account freezes');

  const resolvedAt = now;
  let resolvedCount = 0;
  let errorCount = 0;

  for (const freeze of expired) {
    try {
      // Update atomically: the `resolved: false` guard makes the write a
      // no-op if another process already resolved this row (idempotent).
      const result = await db.accountFreeze.updateMany({
        where: { id: freeze.id, resolved: false },
        data: { resolved: true, resolvedAt },
      });

      if (result.count === 0) {
        // Already resolved by another process — not an error.
        continue;
      }

      await auditService.record({
        action: AUTO_EXPIRY_AUDIT_ACTION,
        resource: 'account_freeze',
        resourceId: freeze.id,
        changes: {
          resolved: { old: false, new: true },
          resolvedAt: { old: null, new: resolvedAt.toISOString() },
          reason: { old: null, new: AUTO_EXPIRY_REASON },
        },
      });

      resolvedCount++;

      logger.info(
        { freezeId: freeze.id, creatorId: freeze.creatorId, expiresAt: freeze.expiresAt },
        'Account freeze auto-expired'
      );
    } catch (error) {
      errorCount++;
      logger.error(
        { freezeId: freeze.id, error: error instanceof Error ? error.message : String(error) },
        'Failed to auto-expire account freeze'
      );
    }
  }

  return { expired: resolvedCount, errors: errorCount };
}

export function createFreezeExpiryWorker() {
  // The worker owns its own PrismaClient connection; it is long-lived and
  // shared across all job invocations on this process.
  const prisma = new PrismaClient();

  const worker = new Worker(
    QUEUE_NAMES.freezeExpiry,
    async (_job: Job) => {
      const result = await expireAccountFreezes(new Date(), prisma);
      logger.info(result, 'Freeze expiry sweep complete');
      return result;
    },
    {
      connection: bullConnection,
      concurrency: 1,
      settings: { backoffStrategy },
    }
  );

  worker.on('error', (error) => {
    logger.error('Freeze expiry worker error:', error);
  });

  return worker;
}

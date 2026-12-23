/**
 * Scheduled CRON jobs for background tasks.
 */

import CronParser from 'cron-parser';
import { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';
import { logFailedJob } from './queue';
import { cleanupAuthAttempts } from './auth-attempt-cleanup';
import { cleanupBlacklistedTokens } from './blacklisted-token-cleanup';
import { processSubscriptionCharges } from './subscription-charge-processor';
import { cleanupTipMedia } from './tip-media-cleanup';
import { cleanupVerificationDocuments } from './verification-document-cleanup';
import { expireVerificationRequests } from './verification-request-expiry';
import { cleanupAuditLog } from './retention-cleanup';
import { refreshAnalyticsViews } from './analytics-views';
import { deliverTaxObligationNotifications } from './tax-service';

export interface CronJob {
  name: string;
  schedule: string; // cron expression
  handler: () => Promise<void>;
}

class CronJobScheduler {
  private jobs: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  /**
   * Calculate delay in ms until next cron execution.
   */
  private getNextDelay(cronExpression: string): number {
    try {
      const interval = CronParser.parseExpression(cronExpression);
      const nextDate = interval.next().toDate();
      const now = new Date();
      return Math.max(0, nextDate.getTime() - now.getTime());
    } catch (error) {
      logger.error(`Invalid cron expression: ${cronExpression}`, error);
      return 0;
    }
  }

  /**
   * Schedule a cron job.
   */
  schedule(job: CronJob): void {
    if (this.jobs.has(job.name)) {
      logger.warn(`Job "${job.name}" is already scheduled`);
      return;
    }

    const executeJob = async () => {
      const startTime = Date.now();
      logger.info(`Starting cron job: ${job.name}`);

      try {
        await job.handler();
        const duration = Date.now() - startTime;
        logger.info(`Cron job completed: ${job.name} (${duration}ms)`);
      } catch (error) {
        const duration = Date.now() - startTime;
        logFailedJob({
          jobId: `${job.name}-${startTime}`,
          queueName: 'cron',
          jobName: job.name,
          attempt: 1,
          maxAttempts: 1,
          error,
        });
        logger.debug(`Cron job failure duration: ${job.name} (${duration}ms)`);
      }

      // Schedule next execution
      const delay = this.getNextDelay(job.schedule);
      const timer = setTimeout(executeJob, delay);
      this.jobs.set(job.name, timer);
    };

    // Initial schedule
    const delay = this.getNextDelay(job.schedule);
    const timer = setTimeout(executeJob, delay);
    this.jobs.set(job.name, timer);

    logger.info(`Scheduled cron job: ${job.name} (next in ${delay}ms)`);
  }

  /**
   * Unschedule a cron job.
   */
  unschedule(jobName: string): void {
    const timer = this.jobs.get(jobName);
    if (timer) {
      clearTimeout(timer);
      this.jobs.delete(jobName);
      logger.info(`Unscheduled cron job: ${jobName}`);
    }
  }

  /**
   * Stop all scheduled jobs.
   */
  stopAll(): void {
    for (const [name, timer] of this.jobs.entries()) {
      clearTimeout(timer);
      logger.info(`Stopped cron job: ${name}`);
    }
    this.jobs.clear();
  }

  /**
   * Get all scheduled jobs.
   */
  getJobs(): string[] {
    return Array.from(this.jobs.keys());
  }
}

export function createCronJobScheduler(prisma: PrismaClient): CronJobScheduler {
  return new CronJobScheduler(prisma);
}

/**
 * Initialize default cron jobs.
 */
export async function initializeCronJobs(prisma: PrismaClient): Promise<CronJobScheduler> {
  const scheduler = createCronJobScheduler(prisma);

  // Weekly verification document cleanup (every Sunday at 2 AM)
  scheduler.schedule({
    name: 'verify-document-cleanup',
    schedule: '0 2 * * 0',
    handler: async () => {
      await cleanupVerificationDocuments(prisma);
    },
  });

  // Every 6 hours: expire stale verification requests
  scheduler.schedule({
    name: 'verify-request-expiry',
    schedule: '0 */6 * * *',
    handler: async () => {
      await expireVerificationRequests(prisma);
    },
  });

  // Every 6 hours: process due recurring subscriptions
  scheduler.schedule({
    name: 'subscription-charge-processing',
    schedule: '0 */6 * * *',
    handler: async () => {
      await processSubscriptionCharges(prisma);
    },
  });

  // Every 6 hours: remove expired blacklist entries
  scheduler.schedule({
    name: 'blacklisted-token-cleanup',
    schedule: '0 */6 * * *',
    handler: async () => {
      await cleanupBlacklistedTokens(prisma);
    },
  });

  // Every hour: remove expired and orphaned tip media
  scheduler.schedule({
    name: 'tip-media-cleanup',
    schedule: '0 * * * *',
    handler: async () => {
      await cleanupTipMedia(prisma);
    },
  });

  // Daily at 2 AM: remove auth attempts older than 90 days
  scheduler.schedule({
    name: 'auth-attempt-cleanup',
    schedule: '0 2 * * *',
    handler: async () => {
      await cleanupAuthAttempts(prisma);
    },
  });

  // Daily at 3 AM: delete sensitive query audit records older than 90 days
  scheduler.schedule({
    name: 'audit-log-retention',
    schedule: '0 3 * * *',
    handler: async () => {
      await cleanupAuditLog(prisma);
    },
  });

  // Every 15 minutes: refresh analytics materialized views concurrently
  scheduler.schedule({
    name: 'analytics-views-refresh',
    schedule: '*/15 * * * *',
    handler: async () => {
      await refreshAnalyticsViews(prisma);
    },
  });

  // Daily at 4 AM: deliver tax obligation notifications for unnotified reports
  scheduler.schedule({
    name: 'tax-obligation-notifications',
    schedule: '0 4 * * *',
    handler: async () => {
      await deliverTaxObligationNotifications(prisma);
    },
  });

  return scheduler;
}

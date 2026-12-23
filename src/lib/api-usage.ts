import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { API_KEY_HEADER, authenticateApiKey } from './api-keys';
import { logger } from '../utils/logger';

/**
 * Per-API-key usage analytics.
 *
 * Every request that presents a valid developer API key is recorded as one
 * `ApiKeyUsageEvent` row carrying its status code and server-side latency.
 * Those rows are the time-series: `buildUsageReport()` folds them into daily
 * buckets (zero-filled across the requested range) with totals, a per-key
 * breakdown and latency percentiles, and `usageReportToCsv()` flattens the
 * same report for billing exports.
 */

export interface UsageEventLike {
  apiKeyId: string;
  success: boolean;
  statusCode?: number | null;
  latencyMs?: number | null;
  createdAt: Date | string;
}

export interface UsageKeyInfo {
  id: string;
  name: string;
  keyPrefix: string;
}

export interface UsageTotals {
  calls: number;
  errors: number;
  errors4xx: number;
  errors5xx: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
}

export interface UsageDayPoint extends UsageTotals {
  /** UTC day, `YYYY-MM-DD`. */
  date: string;
}

export interface UsageKeyBreakdown {
  apiKeyId: string;
  name: string;
  keyPrefix: string;
  totals: UsageTotals;
  series: UsageDayPoint[];
}

export interface UsageReport {
  from: string;
  to: string;
  totals: UsageTotals;
  series: UsageDayPoint[];
  perKey: UsageKeyBreakdown[];
}

/** Longest reportable window; keeps exports and dashboards bounded. */
export const MAX_USAGE_RANGE_DAYS = 366;

const DAY_MS = 24 * 60 * 60 * 1000;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** UTC calendar day of a timestamp, `YYYY-MM-DD`. */
export function usageDay(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString().slice(0, 10);
}

export function usageDayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

export function usageDayEnd(day: string): Date {
  return new Date(usageDayStart(day).getTime() + DAY_MS - 1);
}

function emptyTotals(): UsageTotals {
  return {
    calls: 0,
    errors: 0,
    errors4xx: 0,
    errors5xx: 0,
    avgLatencyMs: 0,
    p95LatencyMs: 0,
  };
}

interface PrivateTotals extends UsageTotals {
  latencySum: number;
  latencySamples: number[];
}

function newBucket(): PrivateTotals {
  return { ...emptyTotals(), latencySum: 0, latencySamples: [] };
}

function accumulate(bucket: PrivateTotals, event: UsageEventLike): void {
  bucket.calls += 1;
  const status = event.statusCode ?? (event.success ? 200 : 500);
  if (status >= 500) {
    bucket.errors += 1;
    bucket.errors5xx += 1;
  } else if (status >= 400) {
    bucket.errors += 1;
    bucket.errors4xx += 1;
  }
  if (typeof event.latencyMs === 'number' && Number.isFinite(event.latencyMs)) {
    bucket.latencySum += event.latencyMs;
    bucket.latencySamples.push(event.latencyMs);
  }
}

/** Nearest-rank percentile over an unsorted sample list. */
function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round2(sorted[idx]);
}

function finalize(bucket: PrivateTotals): UsageTotals {
  return {
    calls: bucket.calls,
    errors: bucket.errors,
    errors4xx: bucket.errors4xx,
    errors5xx: bucket.errors5xx,
    avgLatencyMs: bucket.latencySamples.length
      ? round2(bucket.latencySum / bucket.latencySamples.length)
      : 0,
    p95LatencyMs: percentile(bucket.latencySamples, 95),
  };
}

function eachDay(from: string, to: string): string[] {
  const days: string[] = [];
  for (let t = usageDayStart(from).getTime(); t <= usageDayStart(to).getTime(); t += DAY_MS) {
    days.push(usageDay(new Date(t)));
  }
  return days;
}

/**
 * Folds raw usage events into the dashboard/billing report. Days with no
 * traffic are still present in `series` (zero-filled) so trend charts keep a
 * continuous x-axis, and keys without traffic keep an entry in `perKey`.
 */
export function buildUsageReport(
  events: UsageEventLike[],
  keys: UsageKeyInfo[],
  range: { from: string; to: string }
): UsageReport {
  const days = eachDay(range.from, range.to);
  const dayIndex = new Map(days.map((day, index) => [day, index]));
  const dayBuckets = days.map(() => newBucket());
  const keyDayBuckets = new Map(
    keys.map((key) => [key.id, days.map(() => newBucket())] as const)
  );
  const keyBuckets = new Map(keys.map((key) => [key.id, newBucket()]));
  const totals = newBucket();

  for (const event of events) {
    const day = usageDay(event.createdAt);
    const index = dayIndex.get(day);
    if (index === undefined) continue; // Outside the requested window.

    accumulate(dayBuckets[index]!, event);
    accumulate(totals, event);
    const keyBucket = keyBuckets.get(event.apiKeyId);
    if (keyBucket) {
      accumulate(keyBucket, event);
      const keyDays = keyDayBuckets.get(event.apiKeyId);
      if (keyDays) accumulate(keyDays[index]!, event);
    }
  }

  const series: UsageDayPoint[] = days.map((date, index) => ({
    date,
    ...finalize(dayBuckets[index]!),
  }));

  const perKey: UsageKeyBreakdown[] = keys.map((key) => {
    const keyDays = keyDayBuckets.get(key.id) ?? days.map(() => newBucket());
    return {
      apiKeyId: key.id,
      name: key.name,
      keyPrefix: key.keyPrefix,
      totals: finalize(keyBuckets.get(key.id) ?? newBucket()),
      series: days.map((date, index) => ({ date, ...finalize(keyDays[index]!) })),
    };
  });

  return { from: range.from, to: range.to, totals: finalize(totals), series, perKey };
}

function csvCell(value: string | number): string {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Flattens a report into one CSV row per key per day, plus a totals row. */
export function usageReportToCsv(report: UsageReport): string {
  const header = [
    'apiKeyId',
    'keyName',
    'date',
    'calls',
    'errors',
    'errors4xx',
    'errors5xx',
    'avgLatencyMs',
    'p95LatencyMs',
  ];
  const lines = [header.join(',')];

  for (const key of report.perKey) {
    for (const point of key.series) {
      lines.push(
        [
          key.apiKeyId,
          key.name,
          point.date,
          point.calls,
          point.errors,
          point.errors4xx,
          point.errors5xx,
          point.avgLatencyMs,
          point.p95LatencyMs,
        ]
          .map(csvCell)
          .join(',')
      );
    }
    lines.push(
      [
        key.apiKeyId,
        key.name,
        'TOTAL',
        key.totals.calls,
        key.totals.errors,
        key.totals.errors4xx,
        key.totals.errors5xx,
        key.totals.avgLatencyMs,
        key.totals.p95LatencyMs,
      ]
        .map(csvCell)
        .join(',')
    );
  }

  lines.push(
    [
      '',
      'ALL_KEYS',
      'TOTAL',
      report.totals.calls,
      report.totals.errors,
      report.totals.errors4xx,
      report.totals.errors5xx,
      report.totals.avgLatencyMs,
      report.totals.p95LatencyMs,
    ].join(',')
  );

  return `${lines.join('\n')}\n`;
}

// ── Request tracking hooks ───────────────────────────────────────────────────

export type UsageTrackingPrisma = Pick<PrismaClient, 'apiKey' | 'apiKeyUsageEvent'>;

interface PendingUsage {
  startedAt: number;
  apiKeyId?: string;
}

const pendingByRequest = new WeakMap<FastifyRequest, PendingUsage>();

function apiKeyHeaderValue(request: FastifyRequest): string | undefined {
  const value = request.headers[API_KEY_HEADER];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Installs the pair of hooks that attribute traffic to API keys.
 *
 * `onRequest` timestamps the call and resolves the presented key (also
 * exposing it as `request.apiKey` for handlers); `onResponse` persists one
 * usage event with the final status code and latency. Failures to persist
 * never fail the response.
 */
export function apiKeyUsageTracking(prisma: UsageTrackingPrisma) {
  return {
    async onRequest(request: FastifyRequest): Promise<void> {
      const pending: PendingUsage = { startedAt: Date.now() };
      pendingByRequest.set(request, pending);

      const raw = apiKeyHeaderValue(request);
      if (!raw) return;

      try {
        const key = await authenticateApiKey(prisma, raw);
        if (!key) return;
        pending.apiKeyId = key.id;
        (request as FastifyRequest & { apiKey?: unknown }).apiKey = {
          id: key.id,
          userId: key.userId,
          permissions: key.permissions,
        };
        prisma.apiKey
          .update({ where: { id: key.id }, data: { lastUsedAt: new Date() } })
          .catch(() => undefined);
      } catch (error) {
        logger.warn({ err: error }, 'API key authentication failed during usage tracking');
      }
    },

    async onResponse(request: FastifyRequest, reply: FastifyReply): Promise<void> {
      const pending = pendingByRequest.get(request);
      if (!pending?.apiKeyId) return;

      const latencyMs = Math.max(0, Date.now() - pending.startedAt);
      const statusCode = reply.statusCode;
      try {
        await prisma.apiKeyUsageEvent.create({
          data: {
            apiKeyId: pending.apiKeyId,
            success: statusCode < 400,
            method: request.method,
            path: request.url,
            ip: request.ip,
            statusCode,
            latencyMs,
          },
        });
      } catch (error) {
        logger.warn({ err: error, apiKeyId: pending.apiKeyId }, 'API usage event could not be stored');
      }
    },
  };
}

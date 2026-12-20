/**
 * Database query performance monitoring (issue #397).
 *
 * Every Prisma operation goes through a middleware that records:
 *
 * - `dorisio_db_query_count_total{model,operation,status}`: how many ran
 * - `dorisio_db_query_latency_seconds{model,operation}`: latency histogram
 * - `dorisio_db_slow_query_total{model,operation}`: queries at or over
 *   `DB_SLOW_QUERY_THRESHOLD_MS`
 * - `dorisio_db_slow_query_ratio`: share of slow queries in the rolling
 *   window, with `dorisio_db_slow_query_rate_alerts_total` counting each time
 *   it crosses `DB_SLOW_QUERY_ALERT_RATIO` (target: under 5%)
 *
 * Slow operations are logged at `warn` with their duration and affected row
 * count. When the client is built with {@link createMonitoredPrismaClient},
 * Prisma's `query` event also provides the SQL text: in development
 * (`DB_LOG_QUERIES=true`) every statement is logged, and slow SELECTs are
 * EXPLAINed so the log names the indexes the planner chose
 * (`DB_SLOW_QUERY_EXPLAIN=true`, always on in development).
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { Counter, Gauge, Histogram } from 'prom-client';
import { getConfig } from '../config/loader';
import { logger } from '../utils/logger';

export const dbQueryCount = new Counter({
  name: 'dorisio_db_query_count_total',
  help: 'Database queries executed through Prisma, by model, operation and outcome',
  labelNames: ['model', 'operation', 'status'] as const,
});

export const dbQueryLatency = new Histogram({
  name: 'dorisio_db_query_latency_seconds',
  help: 'Latency of database queries executed through Prisma',
  labelNames: ['model', 'operation'] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.5, 1, 2, 5],
});

export const dbSlowQueries = new Counter({
  name: 'dorisio_db_slow_query_total',
  help: 'Database queries that took at least DB_SLOW_QUERY_THRESHOLD_MS',
  labelNames: ['model', 'operation'] as const,
});

export const dbSlowQueryRatio = new Gauge({
  name: 'dorisio_db_slow_query_ratio',
  help: 'Share of slow database queries in the rolling alert window (0-1)',
});

export const dbSlowQueryRateAlerts = new Counter({
  name: 'dorisio_db_slow_query_rate_alerts_total',
  help: 'Times the slow-query ratio rose above DB_SLOW_QUERY_ALERT_RATIO',
});

export interface QueryMonitorOptions {
  slowQueryThresholdMs: number;
  /** Log every operation at debug level. Ignored outside development. */
  logQueries: boolean;
  alertRatio: number;
  alertWindowMs: number;
  alertMinSamples: number;
  now?: () => number;
}

export interface QueryObservation {
  model: string;
  operation: string;
  durationMs: number;
  rows: number;
  slow: boolean;
  error?: boolean;
}

export function queryMonitorOptionsFromConfig(): QueryMonitorOptions {
  const cfg = getConfig();
  return {
    slowQueryThresholdMs: cfg.DB_SLOW_QUERY_THRESHOLD_MS,
    logQueries: cfg.DB_LOG_QUERIES && cfg.NODE_ENV === 'development',
    alertRatio: cfg.DB_SLOW_QUERY_ALERT_RATIO,
    alertWindowMs: cfg.DB_SLOW_QUERY_ALERT_WINDOW_MS,
    alertMinSamples: cfg.DB_SLOW_QUERY_ALERT_MIN_SAMPLES,
  };
}

/** Number of rows a Prisma result represents (records returned or affected). */
export function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return result.length;
  if (typeof result === 'number') return result;
  if (result === null || result === undefined) return 0;
  if (typeof result === 'object') {
    const count = (result as { count?: unknown }).count;
    if (typeof count === 'number') return count;
  }
  return 1;
}

const BUCKETS_PER_WINDOW = 30;

/**
 * Rolling count of total vs slow queries, kept in fixed time buckets so memory
 * stays constant however many queries run.
 */
export class SlowQueryRateTracker {
  private readonly bucketMs: number;
  private readonly buckets = new Map<number, { total: number; slow: number }>();
  private alerting = false;

  constructor(
    private readonly windowMs: number,
    private readonly alertRatio: number,
    private readonly minSamples: number
  ) {
    this.bucketMs = Math.max(1, Math.floor(windowMs / BUCKETS_PER_WINDOW));
  }

  record(slow: boolean, now: number): { ratio: number; total: number; alertStarted: boolean } {
    const key = Math.floor(now / this.bucketMs);
    const bucket = this.buckets.get(key) ?? { total: 0, slow: 0 };
    bucket.total += 1;
    if (slow) bucket.slow += 1;
    this.buckets.set(key, bucket);

    const { ratio, total } = this.snapshot(now);
    const over = total >= this.minSamples && ratio > this.alertRatio;
    const alertStarted = over && !this.alerting;
    this.alerting = over;
    return { ratio, total, alertStarted };
  }

  snapshot(now: number): { ratio: number; total: number; slow: number } {
    const oldest = Math.floor((now - this.windowMs) / this.bucketMs);
    let total = 0;
    let slow = 0;
    for (const [key, bucket] of this.buckets) {
      if (key <= oldest) {
        this.buckets.delete(key);
        continue;
      }
      total += bucket.total;
      slow += bucket.slow;
    }
    return { ratio: total === 0 ? 0 : slow / total, total, slow };
  }

  get isAlerting(): boolean {
    return this.alerting;
  }
}

/** Records one observation into the Prometheus metrics, logs and the alert tracker. */
export class QueryMonitor {
  readonly tracker: SlowQueryRateTracker;
  private readonly now: () => number;

  constructor(readonly options: QueryMonitorOptions) {
    this.now = options.now ?? Date.now;
    this.tracker = new SlowQueryRateTracker(
      options.alertWindowMs,
      options.alertRatio,
      options.alertMinSamples
    );
  }

  observe(observation: QueryObservation): void {
    const labels = { model: observation.model, operation: observation.operation };
    dbQueryCount.inc({ ...labels, status: observation.error ? 'error' : 'success' });
    dbQueryLatency.observe(labels, observation.durationMs / 1_000);

    if (observation.slow) {
      dbSlowQueries.inc(labels);
      logger.warn(
        {
          model: observation.model,
          operation: observation.operation,
          durationMs: Math.round(observation.durationMs * 100) / 100,
          rows: observation.rows,
          thresholdMs: this.options.slowQueryThresholdMs,
        },
        'Slow database query'
      );
    } else if (this.options.logQueries) {
      logger.debug(
        {
          model: observation.model,
          operation: observation.operation,
          durationMs: Math.round(observation.durationMs * 100) / 100,
          rows: observation.rows,
        },
        'Database query'
      );
    }

    const { ratio, total, alertStarted } = this.tracker.record(observation.slow, this.now());
    dbSlowQueryRatio.set(ratio);
    if (alertStarted) {
      dbSlowQueryRateAlerts.inc();
      logger.warn(
        {
          slowQueryRatio: Math.round(ratio * 10_000) / 10_000,
          alertRatio: this.options.alertRatio,
          samples: total,
          windowMs: this.options.alertWindowMs,
        },
        'Slow-query rate exceeded the alert threshold'
      );
    }
  }
}

interface MiddlewareHost {
  $use: PrismaClient['$use'];
}

/**
 * Installs the timing middleware on a Prisma client. Returns the monitor so
 * callers (and tests) can inspect the rolling slow-query ratio.
 */
export function installQueryMonitor(
  prisma: MiddlewareHost,
  options: QueryMonitorOptions = queryMonitorOptionsFromConfig()
): QueryMonitor {
  const monitor = new QueryMonitor(options);
  prisma.$use(async (params, next) => {
    const started = performance.now();
    let result: unknown;
    let failed = false;
    try {
      result = await next(params);
      return result;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const durationMs = performance.now() - started;
      monitor.observe({
        model: params.model ?? 'raw',
        operation: params.action,
        durationMs,
        rows: failed ? 0 : affectedRows(result),
        slow: durationMs >= options.slowQueryThresholdMs,
        error: failed,
      });
    }
  });
  return monitor;
}

// ── SQL-level logging and index reporting ──────────────────────────────────

/** Collects every index name referenced by a Postgres `EXPLAIN (FORMAT JSON)` plan. */
export function extractIndexNames(plan: unknown): string[] {
  const names = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (typeof node !== 'object' || node === null) return;
    const record = node as Record<string, unknown>;
    if (typeof record['Index Name'] === 'string') names.add(record['Index Name']);
    for (const value of Object.values(record)) {
      if (typeof value === 'object' && value !== null) visit(value);
    }
  };
  visit(plan);
  return [...names];
}

/** True when the plan reads any table with a sequential scan. */
export function hasSequentialScan(plan: unknown): boolean {
  return JSON.stringify(plan ?? null).includes('"Node Type":"Seq Scan"');
}

/** Collapses whitespace and truncates SQL so log lines stay bounded. */
export function compactSql(sql: string, max = 500): string {
  const compact = sql.replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function parseEventParams(raw: string): unknown[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

interface QueryEventHost {
  $on(event: 'query', listener: (event: Prisma.QueryEvent) => void): void;
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

export interface SqlLoggingOptions {
  slowQueryThresholdMs: number;
  logQueries: boolean;
  explainSlowQueries: boolean;
}

/**
 * Subscribes to Prisma's `query` event (the client must be created with
 * `log: [{ emit: 'event', level: 'query' }]`). Logs every statement when
 * `logQueries` is on, and EXPLAINs slow read-only statements to report which
 * indexes they used. EXPLAIN without ANALYZE does not execute the statement.
 */
export function installSqlLogging(prisma: QueryEventHost, options: SqlLoggingOptions): void {
  prisma.$on('query', (event) => {
    const slow = event.duration >= options.slowQueryThresholdMs;
    if (options.logQueries && !slow) {
      logger.debug({ sql: compactSql(event.query), durationMs: event.duration }, 'SQL statement');
    }
    if (!slow) return;

    const sql = event.query.trim();
    const readOnly = /^(select|with)\b/i.test(sql) && !/;\s*\S/.test(sql);
    if (!options.explainSlowQueries || !readOnly) {
      logger.warn(
        { sql: compactSql(sql), durationMs: event.duration, thresholdMs: options.slowQueryThresholdMs },
        'Slow SQL statement'
      );
      return;
    }

    void prisma
      .$queryRawUnsafe<Array<{ 'QUERY PLAN': unknown }>>(
        `EXPLAIN (FORMAT JSON) ${sql}`,
        ...parseEventParams(event.params)
      )
      .then((rows) => {
        const plan = rows[0]?.['QUERY PLAN'];
        logger.warn(
          {
            sql: compactSql(sql),
            durationMs: event.duration,
            thresholdMs: options.slowQueryThresholdMs,
            indexes: extractIndexNames(plan),
            sequentialScan: hasSequentialScan(plan),
          },
          'Slow SQL statement'
        );
      })
      .catch((error: unknown) => {
        logger.warn(
          {
            sql: compactSql(sql),
            durationMs: event.duration,
            thresholdMs: options.slowQueryThresholdMs,
            explainError: error instanceof Error ? error.message : String(error),
          },
          'Slow SQL statement'
        );
      });
  });
}

/**
 * Builds a Prisma client with query monitoring installed. SQL text is only
 * requested from Prisma when it will be used (query logging or EXPLAIN on
 * slow statements), so production pays nothing for it by default.
 *
 * Middleware runs in registration order, so `setup` (audit, cache
 * invalidation, …) is applied first and the timing middleware last: measured
 * durations cover the database call only, not other middleware's work.
 */
export function createMonitoredPrismaClient(
  ...setup: Array<(client: PrismaClient) => void>
): PrismaClient {
  const cfg = getConfig();
  const development = cfg.NODE_ENV === 'development';
  const logQueries = cfg.DB_LOG_QUERIES && development;
  const explainSlowQueries = cfg.DB_SLOW_QUERY_EXPLAIN || development;
  const wantsSqlEvents = logQueries || explainSlowQueries;

  const client = wantsSqlEvents
    ? new PrismaClient({ log: [{ emit: 'event', level: 'query' }] })
    : new PrismaClient();

  for (const install of setup) install(client);
  installQueryMonitor(client);
  if (wantsSqlEvents) {
    installSqlLogging(client as unknown as QueryEventHost, {
      slowQueryThresholdMs: cfg.DB_SLOW_QUERY_THRESHOLD_MS,
      logQueries,
      explainSlowQueries,
    });
  }
  return client;
}

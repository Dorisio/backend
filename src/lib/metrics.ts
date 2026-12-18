import { performance } from 'node:perf_hooks';
import {
  Counter,
  Gauge,
  Histogram,
  register as defaultRegister,
  type Registry,
} from 'prom-client';
import { config } from '../config/env';
import { logger } from '../utils/logger';

/**
 * Minimal pool shape compatible with `pg.Pool` (`totalCount`, `idleCount`,
 * `waitingCount`) as well as custom pool wrappers exposing `poolSize`.
 */
export interface DatabasePoolLike {
  poolSize?: number;
  totalCount?: number;
  idleCount: number;
  waitingCount: number;
}

export interface PoolStatsSnapshot {
  poolSize: number;
  activeConnections: number;
  idleConnections: number;
  waitingQueries: number;
  exhausted: boolean;
}

export interface QueryMetricMeta {
  operation?: string;
  model?: string;
  query?: string;
}

export interface PoolMonitorOptions {
  /** Slow query logging/counting threshold in ms (defaults to `DB_SLOW_QUERY_THRESHOLD_MS`, 200ms). */
  slowQueryThresholdMs?: number;
  /** Alert when `waitingCount` exceeds this queue length (default: 5). */
  poolExhaustionQueueThreshold?: number;
  /** Custom Prometheus registry (defaults to `prom-client` default register). */
  registry?: Registry;
  /** Optional callback invoked when pool exhaustion is detected. */
  onPoolExhaustion?: (snapshot: PoolStatsSnapshot) => void;
}

function getOrCreateGauge(
  registry: Registry,
  name: string,
  help: string
): Gauge<string> {
  const existing = registry.getSingleMetric(name);
  if (existing) return existing as Gauge<string>;
  return new Gauge({ name, help, registers: [registry] });
}

function getOrCreateHistogram(
  registry: Registry,
  name: string,
  help: string,
  labelNames: string[],
  buckets: number[]
): Histogram<string> {
  const existing = registry.getSingleMetric(name);
  if (existing) return existing as Histogram<string>;
  return new Histogram({ name, help, labelNames, buckets, registers: [registry] });
}

function getOrCreateCounter(
  registry: Registry,
  name: string,
  help: string,
  labelNames: string[] = []
): Counter<string> {
  const existing = registry.getSingleMetric(name);
  if (existing) return existing as Counter<string>;
  return new Counter({ name, help, labelNames, registers: [registry] });
}

const QUERY_LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.5, 1, 2.5, 5];

export const dbPoolActiveConnections = getOrCreateGauge(
  defaultRegister,
  'dorisio_db_pool_active_connections',
  'Number of active (checked-out) database connections in the pool'
);

export const dbPoolIdleConnections = getOrCreateGauge(
  defaultRegister,
  'dorisio_db_pool_idle_connections',
  'Number of idle database connections in the pool'
);

export const dbPoolWaitingQueries = getOrCreateGauge(
  defaultRegister,
  'dorisio_db_pool_waiting_queries',
  'Number of queued queries waiting for a database connection'
);

export const dbQueryLatencyHistogram = getOrCreateHistogram(
  defaultRegister,
  'dorisio_db_query_duration_seconds',
  'Database query execution latency in seconds',
  ['model', 'operation'],
  QUERY_LATENCY_BUCKETS
);

export const dbSlowQueriesCounter = getOrCreateCounter(
  defaultRegister,
  'dorisio_db_slow_queries_total',
  'Total number of database queries exceeding DB_SLOW_QUERY_THRESHOLD_MS',
  ['model', 'operation']
);

export const dbPoolExhaustionAlertsCounter = getOrCreateCounter(
  defaultRegister,
  'dorisio_db_pool_exhaustion_alerts_total',
  'Total number of database connection pool exhaustion alerts triggered'
);

/**
 * Monitors database connection pool saturation, query latency histograms,
 * slow query logging, and pool exhaustion alerting (#376).
 */
export class DatabasePoolMonitor {
  private readonly slowQueryThresholdMs: number;
  private readonly queueThreshold: number;
  private readonly onPoolExhaustion?: (snapshot: PoolStatsSnapshot) => void;
  private readonly activeGauge: Gauge<string>;
  private readonly idleGauge: Gauge<string>;
  private readonly waitingGauge: Gauge<string>;
  private readonly latencyHistogram: Histogram<string>;
  private readonly slowQueriesCounter: Counter<string>;
  private readonly exhaustionAlertsCounter: Counter<string>;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastSnapshot: PoolStatsSnapshot = {
    poolSize: 0,
    activeConnections: 0,
    idleConnections: 0,
    waitingQueries: 0,
    exhausted: false,
  };

  constructor(options: PoolMonitorOptions = {}) {
    const registry = options.registry ?? defaultRegister;
    this.slowQueryThresholdMs =
      options.slowQueryThresholdMs ?? config.DB_SLOW_QUERY_THRESHOLD_MS;
    this.queueThreshold = options.poolExhaustionQueueThreshold ?? 5;
    this.onPoolExhaustion = options.onPoolExhaustion;

    this.activeGauge = getOrCreateGauge(
      registry,
      'dorisio_db_pool_active_connections',
      'Number of active (checked-out) database connections in the pool'
    );
    this.idleGauge = getOrCreateGauge(
      registry,
      'dorisio_db_pool_idle_connections',
      'Number of idle database connections in the pool'
    );
    this.waitingGauge = getOrCreateGauge(
      registry,
      'dorisio_db_pool_waiting_queries',
      'Number of queued queries waiting for a database connection'
    );
    this.latencyHistogram = getOrCreateHistogram(
      registry,
      'dorisio_db_query_duration_seconds',
      'Database query execution latency in seconds',
      ['model', 'operation'],
      QUERY_LATENCY_BUCKETS
    );
    this.slowQueriesCounter = getOrCreateCounter(
      registry,
      'dorisio_db_slow_queries_total',
      'Total number of database queries exceeding DB_SLOW_QUERY_THRESHOLD_MS',
      ['model', 'operation']
    );
    this.exhaustionAlertsCounter = getOrCreateCounter(
      registry,
      'dorisio_db_pool_exhaustion_alerts_total',
      'Total number of database connection pool exhaustion alerts triggered'
    );
  }

  /**
   * Samples connection pool gauges and fires a pool exhaustion alert when
   * `waitingCount` exceeds the configured threshold.
   */
  collectPoolStats(pool: DatabasePoolLike): PoolStatsSnapshot {
    const poolSize = pool.poolSize ?? pool.totalCount ?? 0;
    const idleConnections = Math.max(0, pool.idleCount ?? 0);
    const activeConnections = Math.max(0, poolSize - idleConnections);
    const waitingQueries = Math.max(0, pool.waitingCount ?? 0);
    const exhausted = waitingQueries > this.queueThreshold;

    this.activeGauge.set(activeConnections);
    this.idleGauge.set(idleConnections);
    this.waitingGauge.set(waitingQueries);

    const snapshot: PoolStatsSnapshot = {
      poolSize,
      activeConnections,
      idleConnections,
      waitingQueries,
      exhausted,
    };
    this.lastSnapshot = snapshot;

    if (exhausted) {
      this.exhaustionAlertsCounter.inc();
      logger.error(
        {
          poolSize,
          activeConnections,
          idleConnections,
          waitingQueries,
          queueThreshold: this.queueThreshold,
        },
        'Database connection pool exhaustion alert: waiting query queue exceeded threshold'
      );
      this.onPoolExhaustion?.(snapshot);
    }

    return snapshot;
  }

  /** Starts periodic sampling of a database pool. */
  startPolling(pool: DatabasePoolLike, intervalMs = 5_000): void {
    this.stopPolling();
    this.collectPoolStats(pool);
    this.pollTimer = setInterval(() => {
      this.collectPoolStats(pool);
    }, intervalMs);
    if (typeof this.pollTimer.unref === 'function') {
      this.pollTimer.unref();
    }
  }

  /** Stops periodic pool sampling. */
  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Records a query's duration in the latency histogram, and increments the
   * slow query counter + logs when exceeding `slowQueryThresholdMs`.
   */
  recordQueryDuration(durationMs: number, meta: QueryMetricMeta = {}): boolean {
    const model = meta.model ?? 'raw';
    const operation = meta.operation ?? 'query';
    const durationSeconds = Math.max(0, durationMs) / 1_000;

    this.latencyHistogram.observe({ model, operation }, durationSeconds);

    const isSlow = durationMs > this.slowQueryThresholdMs;
    if (isSlow) {
      this.slowQueriesCounter.inc({ model, operation });
      logger.warn(
        {
          model,
          operation,
          durationMs: Math.round(durationMs * 100) / 100,
          thresholdMs: this.slowQueryThresholdMs,
          ...(meta.query ? { query: meta.query.slice(0, 500) } : {}),
        },
        'Slow database query detected'
      );
    }
    return isSlow;
  }

  /** Wraps an async database query and records its execution latency. */
  async trackQuery<T>(meta: QueryMetricMeta, fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      this.recordQueryDuration(performance.now() - start, meta);
    }
  }

  getLastSnapshot(): PoolStatsSnapshot {
    return { ...this.lastSnapshot };
  }
}

export const defaultDbPoolMonitor = new DatabasePoolMonitor();

/**
 * Attaches query latency and slow-query instrumentation to a PrismaClient
 * instance (when `$use` middleware is available).
 */
export function instrumentPrismaClient<T extends { $use?: (cb: any) => void }>(
  prisma: T,
  monitor: DatabasePoolMonitor = defaultDbPoolMonitor
): T {
  if (typeof prisma.$use === 'function') {
    prisma.$use(async (params: { model?: string; action?: string }, next: (p: any) => Promise<unknown>) => {
      return monitor.trackQuery(
        {
          model: params.model ?? 'prisma',
          operation: params.action ?? 'query',
        },
        () => next(params)
      );
    });
  }
  return prisma;
}

export const metricsRegister = defaultRegister;

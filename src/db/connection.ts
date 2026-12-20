import { Pool, type PoolConfig } from 'pg';
import { Counter, Gauge } from 'prom-client';
import { getConfig } from '../config/loader';
import { logger } from '../utils/logger';

export interface DbPoolMetrics {
  /** Connections currently executing queries (total - idle). */
  active: number;
  /** Connections currently idle in the pool. */
  idle: number;
  /** Clients currently queued waiting for a connection. */
  waiting: number;
  /** Total connections currently open in the pool. */
  total: number;
  /** Configured maximum pool size. */
  max: number;
}

export interface PoolLike {
  readonly totalCount: number;
  readonly idleCount: number;
  readonly waitingCount: number;
  options?: { max?: number };
  query?: (...args: unknown[]) => Promise<unknown>;
  end?: () => Promise<void>;
}

const DEFAULT_WAITING_ALERT_THRESHOLD = 5;

let poolInstance: Pool | null = null;
let lastAlertedWaiting = 0;

function createPoolFromConfig(): Pool {
  const cfg = getConfig();
  const poolConfig: PoolConfig = {
    connectionString: cfg.DATABASE_URL,
    min: cfg.DB_POOL_MIN,
    max: cfg.DB_POOL_MAX,
    idleTimeoutMillis: cfg.DB_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: cfg.DB_CONNECTION_TIMEOUT_MS,
  };
  return new Pool(poolConfig);
}

/**
 * Returns the shared `pg` connection pool, creating it lazily on first access.
 */
export function getDbPool(): Pool {
  if (!poolInstance) {
    poolInstance = createPoolFromConfig();
  }
  return poolInstance;
}

/**
 * Computes current pool state (`active`, `idle`, `waiting`, `total`, `max`)
 * from a `pg.Pool` (or compatible mock) and checks the waiting-client alert threshold.
 */
export function readPoolMetrics(
  pool: PoolLike = getDbPool(),
  waitingThreshold = getWaitingAlertThreshold()
): DbPoolMetrics {
  const total = pool.totalCount;
  const idle = pool.idleCount;
  const waiting = pool.waitingCount;
  const active = Math.max(0, total - idle);
  const max = pool.options?.max ?? getConfig().DB_POOL_MAX;

  const metrics: DbPoolMetrics = { active, idle, waiting, total, max };
  evaluateWaitingAlert(metrics, waitingThreshold);
  return metrics;
}

export function getWaitingAlertThreshold(): number {
  const raw = process.env.DB_POOL_WAITING_ALERT_THRESHOLD;
  if (!raw) return DEFAULT_WAITING_ALERT_THRESHOLD;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_WAITING_ALERT_THRESHOLD;
}

function evaluateWaitingAlert(metrics: DbPoolMetrics, threshold: number): void {
  if (metrics.waiting > threshold) {
    dbPoolExhaustionAlerts.inc();
    if (metrics.waiting !== lastAlertedWaiting) {
      logger.warn(
        {
          active: metrics.active,
          idle: metrics.idle,
          waiting: metrics.waiting,
          total: metrics.total,
          max: metrics.max,
          threshold,
        },
        'Database connection pool waiting clients exceeded threshold'
      );
      lastAlertedWaiting = metrics.waiting;
    }
  } else {
    lastAlertedWaiting = 0;
  }
}

export const dbPoolActiveConnections = new Gauge({
  name: 'dorisio_db_pool_active_connections',
  help: 'Number of active (in-use) database connections in the pool',
  collect() {
    this.set(readPoolMetrics().active);
  },
});

export const dbPoolIdleConnections = new Gauge({
  name: 'dorisio_db_pool_idle_connections',
  help: 'Number of idle database connections in the pool',
  collect() {
    this.set(readPoolMetrics().idle);
  },
});

export const dbPoolWaitingClients = new Gauge({
  name: 'dorisio_db_pool_waiting_clients',
  help: 'Number of clients waiting for a database connection from the pool',
  collect() {
    this.set(readPoolMetrics().waiting);
  },
});

export const dbPoolTotalConnections = new Gauge({
  name: 'dorisio_db_pool_total_connections',
  help: 'Total number of database connections currently in the pool',
  collect() {
    this.set(readPoolMetrics().total);
  },
});

export const dbPoolMaxConnections = new Gauge({
  name: 'dorisio_db_pool_max_connections',
  help: 'Configured maximum number of database connections in the pool',
  collect() {
    this.set(readPoolMetrics().max);
  },
});

export const dbPoolExhaustionAlerts = new Counter({
  name: 'dorisio_db_pool_exhaustion_alerts_total',
  help: 'Number of times waiting database pool clients exceeded the alert threshold',
});

/**
 * Updates all Prometheus pool gauges from the given pool (useful in tests or
 * explicit polling).
 */
export function updatePoolPrometheusMetrics(
  pool: PoolLike = getDbPool(),
  waitingThreshold = getWaitingAlertThreshold()
): DbPoolMetrics {
  const metrics = readPoolMetrics(pool, waitingThreshold);
  dbPoolActiveConnections.set(metrics.active);
  dbPoolIdleConnections.set(metrics.idle);
  dbPoolWaitingClients.set(metrics.waiting);
  dbPoolTotalConnections.set(metrics.total);
  dbPoolMaxConnections.set(metrics.max);
  return metrics;
}

/**
 * Builds the database pool section for the `/health` endpoint response.
 */
export function getPoolHealthStatus(
  pool: PoolLike = getDbPool(),
  waitingThreshold = getWaitingAlertThreshold()
): {
  status: 'ok' | 'degraded';
  pool: DbPoolMetrics;
  waitingThreshold: number;
  alert?: string;
} {
  const poolMetrics = readPoolMetrics(pool, waitingThreshold);
  const exhausted = poolMetrics.waiting > waitingThreshold;
  return {
    status: exhausted ? 'degraded' : 'ok',
    pool: poolMetrics,
    waitingThreshold,
    ...(exhausted
      ? {
          alert: `Database pool waiting connections (${poolMetrics.waiting}) exceeded threshold (${waitingThreshold})`,
        }
      : {}),
  };
}

/**
 * Gracefully closes the shared `pg` pool if it has been initialized.
 */
export async function closeDbPool(): Promise<void> {
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
  }
}

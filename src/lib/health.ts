import { Redis } from 'ioredis';
import { getConfig } from '../config/loader';
import { getDbPool } from '../db/connection';
import { logger } from '../utils/logger';

/** Each dependency check resolves when the dependency is usable and rejects otherwise. */
export type DependencyChecks = Record<'db' | 'redis' | 'stellar', () => Promise<unknown>>;
export type DependencyReport = Record<keyof DependencyChecks, 'ok' | 'error'>;

export const DEPENDENCY_TIMEOUT_MS = 5_000;

let redisClient: Redis | undefined;

/** One long-lived client, so that probes do not open a connection each time. */
function getRedisClient(): Redis {
  if (!redisClient) {
    redisClient = new Redis(getConfig().REDIS_URL, {
      maxRetriesPerRequest: 1,
      connectTimeout: DEPENDENCY_TIMEOUT_MS,
      commandTimeout: DEPENDENCY_TIMEOUT_MS,
    });
    // Failures are reported by the check itself; without a listener ioredis
    // prints every reconnection attempt.
    redisClient.on('error', () => {});
  }
  return redisClient;
}

export const defaultDependencyChecks: DependencyChecks = {
  db: () => getDbPool().query('SELECT 1'),
  redis: () => getRedisClient().ping(),
  stellar: async () => {
    const response = await fetch(getConfig().STELLAR_HORIZON_URL, {
      signal: AbortSignal.timeout(DEPENDENCY_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Horizon responded with ${response.status}`);
  },
};

async function withTimeout(check: () => Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    await Promise.race([check(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs all checks in parallel. Failure details are logged rather than returned,
 * because the probe endpoints are public.
 */
export async function checkDependencies(
  checks: DependencyChecks = defaultDependencyChecks,
  timeoutMs: number = DEPENDENCY_TIMEOUT_MS
): Promise<DependencyReport> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      try {
        await withTimeout(check, timeoutMs);
        return [name, 'ok'] as const;
      } catch (error) {
        logger.warn({ dependency: name, err: error }, 'Dependency health check failed');
        return [name, 'error'] as const;
      }
    })
  );
  return Object.fromEntries(entries) as DependencyReport;
}

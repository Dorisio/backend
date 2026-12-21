import type { PrismaClient } from '@prisma/client';
import { getConfig } from '../config/loader';
import { DatabaseUnavailableError } from '../utils/errors';
import { CircuitBreaker, CircuitBreakerOpenError } from './circuit-breaker';

const DATABASE_UNAVAILABLE_CODES = new Set([
  'P1001',
  'P1002',
  'P1008',
  'P1017',
  'P2024',
]);

function isDatabaseUnavailable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && DATABASE_UNAVAILABLE_CODES.has(code);
}

export function installDatabaseCircuitBreaker(
  prisma: PrismaClient,
  breaker?: CircuitBreaker
): void {
  const cfg = getConfig();
  const databaseBreaker =
    breaker ??
    new CircuitBreaker('database', {
      failureThreshold: cfg.DB_CIRCUIT_BREAKER_FAILURES,
      resetTimeoutMs: cfg.DB_CIRCUIT_BREAKER_RESET_MS,
      successThreshold: cfg.CIRCUIT_BREAKER_SUCCESS_THRESHOLD,
      timeoutMs: cfg.CIRCUIT_BREAKER_TIMEOUT_MS,
    });

  prisma.$use(async (params, next) => {
    try {
      return await databaseBreaker.execute(() => next(params), {
        shouldRecordFailure: isDatabaseUnavailable,
      });
    } catch (error) {
      if (error instanceof CircuitBreakerOpenError || isDatabaseUnavailable(error)) {
        throw new DatabaseUnavailableError('Database is temporarily unavailable', {
          cause: error,
        });
      }
      throw error;
    }
  });
}

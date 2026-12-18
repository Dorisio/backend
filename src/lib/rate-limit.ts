import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import Redis from 'ioredis';
import { config } from '../config/env';
import {
  RATE_LIMIT_ENABLED,
  RATE_LIMIT_EXEMPTIONS,
  RATE_LIMIT_POLICIES,
  RATE_LIMIT_RULES,
  RATE_LIMIT_STORE,
  routeMatches,
  type RateLimitPolicy,
} from '../config/rate-limit';
import { formatError } from '../types/response';
import { ACTOR_HEADER } from '../utils/actor';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';

export interface RateLimitViolation {
  ip: string;
  method: string;
  url: string;
  key: string;
  rateLimitClass: string;
  timestamp: string;
}

export interface RateLimitStats {
  totalViolations: number;
  violationsByRoute: Record<string, number>;
  recentViolations: RateLimitViolation[];
}

export interface RateLimitOptions {
  enabled?: boolean;
  store?: 'memory' | 'redis';
  redis?: Redis;
  policies?: Record<string, RateLimitPolicy>;
}

const MAX_RECENT_VIOLATIONS = 100;

class RateLimitTracker {
  private totalViolations = 0;
  private violationsByRoute = new Map<string, number>();
  private recentViolations: RateLimitViolation[] = [];

  recordViolation(violation: RateLimitViolation): void {
    this.totalViolations += 1;
    const routeKey = `${violation.method} ${violation.url}`;
    this.violationsByRoute.set(routeKey, (this.violationsByRoute.get(routeKey) ?? 0) + 1);
    this.recentViolations.push(violation);
    if (this.recentViolations.length > MAX_RECENT_VIOLATIONS) {
      this.recentViolations.shift();
    }
  }

  getStats(): RateLimitStats {
    return {
      totalViolations: this.totalViolations,
      violationsByRoute: Object.fromEntries(this.violationsByRoute.entries()),
      recentViolations: [...this.recentViolations],
    };
  }

  reset(): void {
    this.totalViolations = 0;
    this.violationsByRoute.clear();
    this.recentViolations = [];
  }
}

export const rateLimitTracker = new RateLimitTracker();

export function getRateLimitStats(): RateLimitStats {
  return rateLimitTracker.getStats();
}

export function resetRateLimitStats(): void {
  rateLimitTracker.reset();
}

export function isAuthenticatedRequest(request: FastifyRequest): boolean {
  const userId = (request as FastifyRequest & { user?: { id?: unknown } }).user?.id;
  if (typeof userId === 'string' && userId.length > 0) return true;

  const actorHeader = request.headers[ACTOR_HEADER];
  if (typeof actorHeader === 'string' && actorHeader.trim().length > 0) return true;

  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.trim().length > 0) return true;

  return false;
}

export function resolveClientKey(request: FastifyRequest): string {
  const userId = (request as FastifyRequest & { user?: { id?: unknown } }).user?.id;
  if (typeof userId === 'string' && userId.length > 0) {
    return `user:${userId}`;
  }
  const actorHeader = request.headers[ACTOR_HEADER];
  if (typeof actorHeader === 'string' && actorHeader.trim().length > 0) {
    return `user:${actorHeader.trim()}`;
  }
  return `ip:${request.ip}`;
}

export function isRouteExempt(method: string, url: string): boolean {
  return RATE_LIMIT_EXEMPTIONS.some((matcher) => routeMatches(matcher, method, url));
}

export function matchExplicitRule(method: string, url: string): string | null {
  for (const rule of RATE_LIMIT_RULES) {
    if (routeMatches(rule, method, url)) {
      return rule.class;
    }
  }
  return null;
}

function createRedisClient(): Redis {
  if (config.REDIS_HOST) {
    return new Redis({
      host: config.REDIS_HOST,
      port: config.REDIS_PORT ?? 6379,
      password: config.REDIS_PASSWORD,
      db: config.REDIS_DB ?? 0,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
  }
  return new Redis(config.REDIS_URL, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
  });
}

/**
 * Registers @fastify/rate-limit with centralized per-route classification,
 * Redis or in-memory storage, Retry-After headers on 429 responses, and
 * violation logging/tracking (issue #374).
 */
export async function registerRateLimit(
  app: FastifyInstance,
  options: RateLimitOptions = {}
): Promise<void> {
  const enabled = options.enabled ?? RATE_LIMIT_ENABLED;
  if (!enabled) {
    logger.info('Rate limiting is disabled via configuration');
    return;
  }

  const policies = options.policies ?? RATE_LIMIT_POLICIES;
  const store = options.store ?? RATE_LIMIT_STORE;
  const publicPolicy = policies.public ?? RATE_LIMIT_POLICIES.public;
  const authenticatedPolicy = policies.authenticated ?? RATE_LIMIT_POLICIES.authenticated;

  let redisClient: Redis | undefined = options.redis;
  let ownsRedisClient = false;

  if (store === 'redis' && !redisClient) {
    redisClient = createRedisClient();
    ownsRedisClient = true;
    redisClient.on('error', (err) => {
      logger.warn({ err }, 'Rate limit Redis connection error');
    });
  }

  // Classify routes before @fastify/rate-limit's own onRoute hook runs.
  app.addHook('onRoute', (routeOptions) => {
    const methods = Array.isArray(routeOptions.method)
      ? routeOptions.method
      : [routeOptions.method];
    const url = routeOptions.url;

    const existingConfig = (routeOptions.config ?? {}) as Record<string, unknown>;
    if (existingConfig.rateLimit !== undefined) {
      return;
    }

    if (methods.every((method) => isRouteExempt(method, url))) {
      routeOptions.config = { ...existingConfig, rateLimit: false };
      return;
    }

    const explicitClass = methods
      .map((method) => matchExplicitRule(method, url))
      .find((cls) => cls !== null);

    if (explicitClass && policies[explicitClass]) {
      const policy = policies[explicitClass];
      routeOptions.config = {
        ...existingConfig,
        rateLimitClass: explicitClass,
        rateLimit: {
          max: policy.max,
          timeWindow: policy.timeWindowMs,
        },
      };
      return;
    }

    routeOptions.config = {
      ...existingConfig,
      rateLimitClass: 'dynamic',
      rateLimit: {
        max: (request: FastifyRequest) =>
          isAuthenticatedRequest(request) ? authenticatedPolicy.max : publicPolicy.max,
        timeWindow: publicPolicy.timeWindowMs,
      },
    };
  });

  await app.register(rateLimit, {
    global: true,
    max: publicPolicy.max,
    timeWindow: publicPolicy.timeWindowMs,
    redis: redisClient,
    nameSpace: 'dorisio:ratelimit:',
    skipOnError: true,
    addHeadersOnExceeding: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
    },
    addHeaders: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
      'retry-after': true,
    },
    keyGenerator: (request) => {
      const routeUrl = request.routeOptions?.url ?? request.url;
      return `${resolveClientKey(request)}:${request.method}:${routeUrl}`;
    },
    onExceeded: (request, key) => {
      const routeUrl = request.routeOptions?.url ?? request.url;
      const routeConfig = (request.routeOptions?.config ?? {}) as Record<string, unknown>;
      const configuredClass =
        typeof routeConfig.rateLimitClass === 'string' ? routeConfig.rateLimitClass : 'public';
      const rateLimitClass =
        configuredClass === 'dynamic'
          ? isAuthenticatedRequest(request)
            ? 'authenticated'
            : 'public'
          : configuredClass;

      const violation: RateLimitViolation = {
        ip: request.ip,
        method: request.method,
        url: routeUrl,
        key,
        rateLimitClass,
        timestamp: new Date().toISOString(),
      };

      rateLimitTracker.recordViolation(violation);
      logger.warn(violation, 'Rate limit exceeded');
    },
    errorResponseBuilder: (_request, context) => {
      const retryAfterSeconds = Math.max(1, Math.ceil(context.ttl / 1000));
      return {
        statusCode: 429,
        ...formatError(
          'Too many requests, please try again later',
          ErrorCodes.RATE_LIMIT_EXCEEDED,
          {
            retryAfter: retryAfterSeconds,
            limit: context.max,
          }
        ),
      };
    },
  });

  if (ownsRedisClient && redisClient) {
    app.addHook('onClose', async () => {
      await redisClient!.quit().catch(() => {
        redisClient!.disconnect();
      });
    });
  }
}

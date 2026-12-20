import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import cors from '@fastify/cors';
import { config } from '../config/env';

/** Default allow-list used only in non-production when CORS_ORIGINS is unset. */
export const DEFAULT_DEV_ORIGINS = ['http://localhost:3000', 'http://localhost:5173'] as const;

export const ALLOWED_CORS_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'] as const;
export const ALLOWED_CORS_HEADERS = ['Content-Type', 'Authorization', 'X-Requested-With'] as const;

export interface ResolvedCorsPolicy {
  allowedOrigins: Set<string>;
  credentials: boolean;
  maxAge: number;
}

/**
 * Normalize a single origin string to `scheme://host[:port]`.
 * Returns `null` for invalid URLs or wildcard entries.
 */
function normalizeOrigin(rawOrigin: string): string | null {
  const trimmed = rawOrigin.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '*') return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Parse and validate CORS origins into an O(1)-lookup Set.
 *
 * Security invariants:
 * - Wildcard (`*`) is never allowed when `credentials` is `true`.
 * - In production, an empty or invalid `CORS_ORIGINS` yields an empty Set
 *   (fail-closed: all cross-origin browser requests are rejected with 403).
 * - In non-production, an unset `CORS_ORIGINS` falls back to explicit local
 *   development origins (`DEFAULT_DEV_ORIGINS`).
 */
export function resolveAllowedOrigins(
  rawOrigins: string | undefined = config.CORS_ORIGINS,
  options: { credentials?: boolean; nodeEnv?: string } = {},
): Set<string> {
  const credentials = options.credentials ?? Boolean(config.CORS_CREDENTIALS);
  const nodeEnv = options.nodeEnv ?? config.NODE_ENV;
  const trimmed = rawOrigins?.trim() ?? '';

  if (!trimmed) {
    if (nodeEnv === 'production') {
      return new Set<string>();
    }
    return new Set<string>(DEFAULT_DEV_ORIGINS);
  }

  const allowed = new Set<string>();
  for (const entry of trimmed.split(',')) {
    const candidate = entry.trim();
    if (!candidate) continue;

    if (candidate === '*') {
      if (credentials) {
        throw new Error(
          'Invalid CORS configuration: wildcard origin "*" cannot be used when CORS_CREDENTIALS is true.',
        );
      }
      continue;
    }

    const normalized = normalizeOrigin(candidate);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  return allowed;
}

/**
 * Check whether a request `Origin` header is strictly present in the allow-list.
 * Uses exact normalized origin matching to prevent prefix/subdomain spoofing.
 */
export function isOriginAllowed(origin: string, allowedOrigins: Set<string>): boolean {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  return allowedOrigins.has(normalized);
}

/**
 * Fastify plugin enforcing strict CORS origin validation.
 *
 * - Requests without an `Origin` header (same-origin, curl, server-to-server) pass through.
 * - Requests with an unauthorized `Origin` header are rejected in `onRequest` with HTTP 403
 *   and no `Access-Control-Allow-Origin` or `Access-Control-Allow-Credentials` headers.
 * - Authorized cross-origin requests are handled by `@fastify/cors` with explicit config.
 */
export function createCorsPlugin(overrides?: {
  rawOrigins?: string;
  credentials?: boolean;
  maxAge?: number;
  nodeEnv?: string;
}): FastifyPluginAsync {
  const credentials = overrides?.credentials ?? Boolean(config.CORS_CREDENTIALS);
  const maxAge = overrides?.maxAge ?? config.CORS_MAX_AGE;
  const allowedOrigins = resolveAllowedOrigins(overrides?.rawOrigins, {
    credentials,
    nodeEnv: overrides?.nodeEnv,
  });

  const plugin: FastifyPluginAsync = async (fastify: FastifyInstance) => {
    fastify.addHook('onRequest', async (request, reply) => {
      const originHeader = request.headers.origin;
      if (typeof originHeader !== 'string') return;

      if (!isOriginAllowed(originHeader, allowedOrigins)) {
        return reply.code(403).send({
          error: 'Origin not allowed',
        });
      }
    });

    await fastify.register(cors, {
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, false);
          return;
        }
        callback(null, isOriginAllowed(origin, allowedOrigins));
      },
      credentials,
      maxAge,
      methods: [...ALLOWED_CORS_METHODS],
      allowedHeaders: [...ALLOWED_CORS_HEADERS],
    });
  };

  // Expose the hook and @fastify/cors registration to the root Fastify scope
  // (equivalent to `fastify-plugin`, without adding a new dependency).
  (plugin as FastifyPluginAsync & { [key: symbol]: boolean })[Symbol.for('skip-override')] = true;

  return plugin;
}

export const corsPlugin = createCorsPlugin();

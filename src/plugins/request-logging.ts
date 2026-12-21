import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { bearerToken, verifyToken } from '../lib/auth-tokens';
import { logger as rootLogger } from '../utils/logger';

/** Health probes would otherwise drown real traffic in access logs. */
const SKIPPED_PATHS = new Set(['/health', '/readiness', '/liveness']);

/** Methods whose bodies may carry credentials and are therefore logged redacted. */
const BODY_LOGGING_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/** Keys whose values must never reach the log stream. */
const SENSITIVE_KEY_PATTERN = /password|token|secret|card|cvv|authorization|cookie/i;

const REDACTED = '[REDACTED]';

const MAX_REDACT_DEPTH = 6;

/** Minimal logger surface so tests can inject a capturing fake. */
export interface AccessLogger {
  info: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
}

export interface RequestLoggingOptions {
  /** Defaults to the application pino logger. */
  log?: AccessLogger;
}

/**
 * Deep-copies a request body, replacing values under sensitive keys
 * (password, token, secret, card, ...) with `[REDACTED]`.
 */
export function redactSensitiveFields(value: unknown, depth = 0): unknown {
  if (depth >= MAX_REDACT_DEPTH) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveFields(item, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      copy[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? REDACTED
        : redactSensitiveFields(source[key], depth + 1);
    }
    return copy;
  }
  return value;
}

/**
 * Best-effort caller identity for the access log: an auth layer's
 * `request.user`, else a valid access token, else the trusted gateway header
 * used by `resolveActor`.
 */
function resolveLogUserId(request: FastifyRequest): string | undefined {
  const user = (request as FastifyRequest & { user?: { id?: unknown } }).user;
  if (user && typeof user.id === 'string' && user.id.length > 0) return user.id;

  const token = bearerToken(request);
  if (token) {
    const claims = verifyToken(token, 'access');
    if (claims) return claims.sub;
  }

  const header = request.headers['x-user-id'];
  if (typeof header === 'string' && header.trim().length > 0) return header.trim();
  return undefined;
}

function pathOf(request: FastifyRequest): string {
  const questionMark = request.url.indexOf('?');
  return questionMark === -1 ? request.url : request.url.slice(0, questionMark);
}

/**
 * Structured request/response access logging:
 * - one entry per completed request with method, path, status, duration, IP,
 *   request id, and the authenticated user id when known;
 * - POST/PUT/PATCH bodies are logged with sensitive fields redacted;
 * - 5xx responses are logged at error level, everything else at info;
 * - health checks (/health, /readiness, /liveness) are excluded.
 *
 * Register with `installRequestLogging(app)` on the root instance; Fastify's
 * built-in request logging is disabled via `disableRequestLogging` so each
 * request produces exactly one access-log entry.
 */
export function installRequestLogging(app: FastifyInstance, options: RequestLoggingOptions = {}): void {
  const log: AccessLogger = options.log ?? rootLogger;
  const startedAt = new WeakMap<FastifyRequest, number>();

  app.addHook('onRequest', async (request) => {
    startedAt.set(request, performance.now());
  });

  app.addHook('onResponse', async (request, reply) => {
    const path = pathOf(request);
    if (SKIPPED_PATHS.has(path)) return;

    const start = startedAt.get(request);
    const durationMs = start === undefined ? 0 : Math.round((performance.now() - start) * 1000) / 1000;

    const entry: Record<string, unknown> = {
      requestId: request.id,
      method: request.method,
      path,
      status: reply.statusCode,
      durationMs,
      ip: request.ip,
    };

    const userId = resolveLogUserId(request);
    if (userId) entry.userId = userId;

    if (BODY_LOGGING_METHODS.has(request.method) && request.body !== undefined && request.body !== null) {
      entry.body = redactSensitiveFields(request.body);
    }

    if (reply.statusCode >= 500) {
      log.error(entry, 'request completed');
    } else {
      log.info(entry, 'request completed');
    }
  });
}

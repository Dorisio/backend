/**
 * Global error response standardization (issue #389).
 *
 * Every failure leaving the API is translated into the canonical shape:
 *   { success: false, error: { code, message, details? }, timestamp }
 *
 * Rules:
 * - AppError instances map through ERROR_CATALOG (status + expose flag).
 * - Zod errors become VALIDATION_ERROR with field-level details.
 * - Fastify operational errors (4xx) keep their status and a safe message.
 * - Unknown failures become INTERNAL_ERROR; stack traces never reach clients.
 * - 4xx is logged at warn, 5xx at error, both with request context.
 */
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { formatError } from '../types/response';
import {
  ErrorCodes,
  getErrorDefinition,
  isAppError,
  type ErrorDetails,
} from '../utils/errors';
import { isPayloadTooLargeError } from './body-limit';
import { logger } from '../utils/logger';

export interface ErrorLogContext {
  method: string;
  url: string;
  statusCode: number;
  code: string;
  userId?: string;
  ip?: string;
  body?: unknown;
  errorCode?: string;
  stack?: string;
}

export interface ErrorLogger {
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

function zodIssues(error: ZodError): ErrorDetails {
  return {
    issues: error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  };
}

function requestUserId(request: FastifyRequest): string | undefined {
  const user = (request as FastifyRequest & { user?: { id?: unknown } }).user;
  return typeof user?.id === 'string' ? user.id : undefined;
}

/** Strip anything sensitive before logging the request body. */
function safeBodyForLog(body: unknown): unknown {
  if (!body || typeof body !== 'object') return undefined;
  const allowed = ['email', 'name', 'resource', 'action', 'path', 'query'];
  const source = body as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

interface ResolvedError {
  statusCode: number;
  code: string;
  message: string;
  details?: ErrorDetails;
  logLevel: 'warn' | 'error';
}

/** Map any thrown value onto the standard error envelope. */
export function resolveErrorResponse(error: unknown): ResolvedError {
  if (isAppError(error)) {
    return {
      statusCode: error.statusCode,
      code: error.code,
      message: error.expose ? error.message : getErrorDefinition(ErrorCodes.INTERNAL_ERROR).message,
      details: error.expose ? error.details : undefined,
      logLevel: error.statusCode >= 500 ? 'error' : 'warn',
    };
  }

  if (error instanceof ZodError) {
    return {
      statusCode: 400,
      code: ErrorCodes.VALIDATION_ERROR,
      message: 'The request data is invalid',
      details: zodIssues(error),
      logLevel: 'warn',
    };
  }

  if (isPayloadTooLargeError(error)) {
    return {
      statusCode: 413,
      code: ErrorCodes.PAYLOAD_TOO_LARGE,
      message: 'Request body exceeds the maximum allowed size',
      logLevel: 'warn',
    };
  }

  const fastifyError = error as Partial<FastifyError> & { statusCode?: number };
  if (typeof fastifyError.statusCode === 'number' && fastifyError.statusCode < 500) {
    const code =
      fastifyError.statusCode === 404
        ? ErrorCodes.NOT_FOUND
        : fastifyError.statusCode === 401
          ? ErrorCodes.UNAUTHORIZED
          : fastifyError.statusCode === 403
            ? ErrorCodes.FORBIDDEN
            : fastifyError.statusCode === 429
              ? ErrorCodes.RATE_LIMIT_EXCEEDED
              : ErrorCodes.BAD_REQUEST;
    const definition = getErrorDefinition(code);
    return {
      statusCode: fastifyError.statusCode,
      code,
      message: definition.expose
        ? fastifyError.message || definition.message
        : definition.message,
      logLevel: 'warn',
    };
  }

  return {
    statusCode: 500,
    code: ErrorCodes.INTERNAL_ERROR,
    message: getErrorDefinition(ErrorCodes.INTERNAL_ERROR).message,
    logLevel: 'error',
  };
}

/**
 * Register the global error and not-found handlers.
 *
 * Replaces the body-limit-only handler: oversized payloads are still logged
 * and answered with 413, now through the same standard envelope.
 */
export function registerErrorHandler(
  app: FastifyInstance,
  log: ErrorLogger = logger
): void {
  app.setErrorHandler((error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    const resolved = resolveErrorResponse(error);
    const context: ErrorLogContext = {
      method: request.method,
      url: request.url,
      statusCode: resolved.statusCode,
      code: resolved.code,
      userId: requestUserId(request),
      ip: request.ip,
      body: safeBodyForLog(request.body),
      errorCode: (error as FastifyError).code,
    };

    if (resolved.logLevel === 'error') {
      context.stack = error instanceof Error ? error.stack : undefined;
      log.error(context, `Request failed: ${resolved.code}`);
    } else {
      log.warn(context, `Request rejected: ${resolved.code}`);
    }

    return reply.status(resolved.statusCode).send(
      formatError(resolved.message, resolved.code, resolved.details)
    );
  });

  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    log.warn(
      { method: request.method, url: request.url, ip: request.ip },
      'Route not found'
    );
    return reply.status(404).send(
      formatError(getErrorDefinition(ErrorCodes.NOT_FOUND).message, ErrorCodes.NOT_FOUND)
    );
  });
}

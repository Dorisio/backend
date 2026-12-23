import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config/env';
import { formatError } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { logger } from '../utils/logger';
import { requestLocale, translate } from '../i18n';

export const DEFAULT_BODY_LIMIT_BYTES = 1_048_576; // 1 MiB
export const DEFAULT_MEDIA_BODY_LIMIT_BYTES = 104_857_600; // 100 MiB

function parsePositiveIntEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Resolve the default Fastify request body limit in bytes. */
export function getRequestBodyLimitBytes(): number {
  return parsePositiveIntEnv(
    'REQUEST_BODY_LIMIT_BYTES',
    config.REQUEST_BODY_LIMIT_BYTES ?? DEFAULT_BODY_LIMIT_BYTES
  );
}

/** Resolve the body limit override in bytes for media upload endpoints. */
export function getMediaUploadBodyLimitBytes(): number {
  return parsePositiveIntEnv(
    'MEDIA_UPLOAD_BODY_LIMIT_BYTES',
    config.MEDIA_UPLOAD_BODY_LIMIT_BYTES ?? DEFAULT_MEDIA_BODY_LIMIT_BYTES
  );
}

/** True when Fastify rejected the request because its body exceeded `bodyLimit`. */
export function isPayloadTooLargeError(error: unknown): error is FastifyError {
  if (!error || typeof error !== 'object') return false;
  const err = error as Partial<FastifyError>;
  return err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || err.statusCode === 413;
}

export interface BodyLimitLogger {
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

/**
 * Register a Fastify error handler that logs oversized requests and returns
 * a structured 413 Payload Too Large response.
 */
export function registerBodyLimitErrorHandler(
  app: FastifyInstance,
  log: BodyLimitLogger = logger
): void {
  app.setErrorHandler((error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    if (isPayloadTooLargeError(error)) {
      log.warn(
        {
          event: 'request_body_too_large',
          method: request.method,
          url: request.url,
          ip: request.ip,
          contentLength: request.headers['content-length'],
          errorCode: error.code,
        },
        'Rejected request exceeding body size limit'
      );

      return reply.status(413).send(
        formatError(
          translate(requestLocale(request), 'body.too_large'),
          ErrorCodes.PAYLOAD_TOO_LARGE
        )
      );
    }

    return reply.send(error);
  });
}

/**
 * Request body size limits (issue #231).
 *
 * This is the ONLY place where request body limits are decided. Every route
 * inherits the server-wide default unless it opts into a larger limit, because
 * an endpoint that accepts big payloads (media upload, avatars, verification
 * documents) is exactly the kind of route a memory-exhaustion attack targets.
 *
 * The limit is enforced by Fastify itself: it rejects a body larger than the
 * limit with `FST_ERR_CTP_BODY_TOO_LARGE` (HTTP 413) before the body is
 * buffered, so an oversized payload never reaches a handler. The application
 * error handler maps it onto the canonical `PAYLOAD_TOO_LARGE` response code.
 */

import { config } from './env';

/**
 * Default request body limit, applied to every route that does not declare its
 * own. 1MB unless configured otherwise.
 */
export const DEFAULT_BODY_LIMIT_BYTES = config.REQUEST_BODY_LIMIT_BYTES;

/**
 * Limit for the media proxy upload route (`PUT /api/v1/media/uploads/:id/content`).
 *
 * The proxy path carries the file inline as base64 JSON, so the limit has to
 * cover the base64 expansion of the largest allowed video (base64 grows the
 * bytes by 4/3) plus the JSON envelope. Operators who raise the maximum
 * video size must raise this limit accordingly.
 */
export const MEDIA_UPLOAD_BODY_LIMIT_BYTES = config.MEDIA_UPLOAD_BODY_LIMIT_BYTES;

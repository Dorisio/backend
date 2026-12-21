import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/** Caller-supplied correlation headers, in order of preference. */
const REQUEST_ID_HEADERS = ['x-request-id', 'x-correlation-id'] as const;

/** Upper bound so a hostile header cannot bloat every log line. */
const MAX_REQUEST_ID_LENGTH = 200;

/**
 * Returns the caller-supplied correlation id from `X-Request-ID` /
 * `X-Correlation-ID`, or null when the header is absent, empty, or oversized.
 */
export function resolveRequestId(headers: Record<string, unknown>): string | null {
  for (const name of REQUEST_ID_HEADERS) {
    const raw = headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0 && trimmed.length <= MAX_REQUEST_ID_LENGTH) return trimmed;
    }
  }
  return null;
}

/** UUID4 request id used when the caller did not supply one. */
export function generateRequestId(): string {
  return randomUUID();
}

/** Fastify `genReqId`: honor the caller's correlation id, else generate a UUID4. */
export function requestIdGenReqId(req: { headers: Record<string, unknown> }): string {
  return resolveRequestId(req.headers) ?? generateRequestId();
}

/**
 * Request id tracing hooks:
 * - echoes `X-Request-ID` on every response so clients can quote it back;
 * - injects the id into JSON error bodies (status >= 400) so failures are
 *   correlatable with server logs without inspecting headers.
 *
 * The id itself is produced by {@link requestIdGenReqId} at request creation
 * and is already part of every Fastify log line (`reqId`) — pass it to
 * `installRequestLogging` entries and background job payloads as well.
 */
export function installRequestId(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (reply.statusCode < 400 || typeof payload !== 'string' || payload.length === 0) {
      return payload;
    }
    const contentType = reply.getHeader('content-type');
    if (typeof contentType !== 'string' || !contentType.includes('application/json')) {
      return payload;
    }
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        (parsed as Record<string, unknown>).requestId = request.id;
        return JSON.stringify(parsed);
      }
    } catch {
      // Not a JSON body after all; leave the payload untouched.
    }
    return payload;
  });
}

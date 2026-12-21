/**
 * Request validation middleware (issue #390).
 *
 * Reusable Fastify preHandlers that parse request parts with Zod and reject
 * invalid input with a 400 VALIDATION_ERROR envelope carrying field-level
 * details. On success the parsed (and coerced) value replaces the original
 * request part, so handlers only ever see typed data.
 *
 * Usage:
 *   app.post('/path', { preHandler: validateBody(schema) }, handler)
 *   app.get('/path', { preHandler: validateQuery(schema) }, handler)
 *   app.get('/path/:id', { preHandler: validateParams(schema) }, handler)
 *
 * Schemas live with their routes (or a shared src/schemas/ directory). Use
 * `.strict()` to reject unknown fields and `z.coerce.*` for string→number /
 * string→boolean coercion from query strings and form encodings.
 */
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { ZodTypeAny, z } from 'zod';
import { formatError } from '../types/response';
import { ErrorCodes } from '../utils/errors';

function validationFailure(reply: FastifyReply, error: z.ZodError) {
  return reply.status(400).send(
    formatError('The request data is invalid', ErrorCodes.VALIDATION_ERROR, {
      issues: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    })
  );
}

/** Validate and replace `request.body`. */
export function validateBody<S extends ZodTypeAny>(
  schema: S
): preHandlerHookHandler {
  return async function validateBodyHook(request: FastifyRequest, reply: FastifyReply) {
    const parsed = schema.safeParse(request.body ?? {});
    if (!parsed.success) return validationFailure(reply, parsed.error);
    request.body = parsed.data;
  };
}

/** Validate and replace `request.query`. */
export function validateQuery<S extends ZodTypeAny>(
  schema: S
): preHandlerHookHandler {
  return async function validateQueryHook(request: FastifyRequest, reply: FastifyReply) {
    const parsed = schema.safeParse(request.query ?? {});
    if (!parsed.success) return validationFailure(reply, parsed.error);
    request.query = parsed.data;
  };
}

/** Validate and replace `request.params`. */
export function validateParams<S extends ZodTypeAny>(
  schema: S
): preHandlerHookHandler {
  return async function validateParamsHook(request: FastifyRequest, reply: FastifyReply) {
    const parsed = schema.safeParse(request.params ?? {});
    if (!parsed.success) return validationFailure(reply, parsed.error);
    request.params = parsed.data;
  };
}

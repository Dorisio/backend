/**
 * JWT authentication middleware (issue #391).
 *
 * Central preHandler that validates the Authorization: Bearer <token> header,
 * rejects blacklisted/revoked tokens with 401, and attaches the authenticated
 * caller to `request.user` (and the full auth context to `request.auth`) so
 * downstream handlers can rely on `req.user`.
 *
 * Public routes simply omit this middleware, or are listed in `publicPaths`
 * when the plugin is registered globally.
 *
 * Usage (route-level):
 *   app.get('/me', { preHandler: authenticate(prisma) }, handler)
 *
 * Usage (global with public path skip):
 *   app.register(createAuthPlugin(prisma, { publicPaths: ['/health'] }))
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { preHandlerHookHandler } from 'fastify';
import { formatError } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import {
  bearerToken,
  verifyAccessToken,
  type AuthContext,
  type AuthPrisma,
} from './auth-tokens';

/** Routes that never require authentication. */
export const DEFAULT_PUBLIC_PATHS: readonly string[] = [
  '/health',
  '/readiness',
];

/** Prefixes treated as public (auth register/login/refresh, webhooks, docs). */
export const DEFAULT_PUBLIC_PREFIXES: readonly string[] = [
  '/api/v1/auth/',
  '/api/v1/webhooks/',
  '/docs',
  '/swagger',
];

export interface AuthenticatedUser {
  id: string;
  sessionId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth middleware on protected routes. */
    user?: AuthenticatedUser;
    /** Full token context (claims, token string) set alongside `user`. */
    auth?: AuthContext;
  }
}

function isPublicPath(url: string, publicPaths: readonly string[]): boolean {
  const path = url.split('?')[0];
  if (publicPaths.includes(path)) return true;
  return DEFAULT_PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function unauthorized(reply: FastifyReply) {
  return reply
    .status(401)
    .send(formatError('Authentication is required', ErrorCodes.UNAUTHORIZED));
}

/**
 * preHandler that authenticates the request via Bearer JWT.
 * On success attaches `request.user` and `request.auth`; on failure sends 401.
 */
export function authenticate(
  prisma: AuthPrisma,
  options: { publicPaths?: readonly string[] } = {}
): preHandlerHookHandler {
  const publicPaths = options.publicPaths ?? DEFAULT_PUBLIC_PATHS;

  return async function authPreHandler(request: FastifyRequest, reply: FastifyReply) {
    if (isPublicPath(request.url, publicPaths)) return;

    const token = bearerToken(request);
    const auth = token ? await verifyAccessToken(prisma, token) : null;
    if (!auth) return unauthorized(reply);

    request.user = { id: auth.userId, sessionId: auth.sessionId };
    request.auth = auth;
  };
}

/**
 * Global Fastify plugin wrapping `authenticate` with public-path skipping.
 * Registers as a root-scope preHandler so every route is covered unless its
 * path is public.
 */
export function createAuthPlugin(
  prisma: AuthPrisma,
  options: { publicPaths?: readonly string[] } = {}
): FastifyPluginAsync {
  const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
    app.addHook('preHandler', authenticate(prisma, options));
  };
  // Expose at root scope (equivalent to fastify-plugin, no new dependency).
  (plugin as FastifyPluginAsync & { [key: symbol]: boolean })[Symbol.for('skip-override')] =
    true;
  return plugin;
}

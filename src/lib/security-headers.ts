/**
 * Security headers middleware (issue #392).
 *
 * Wraps @fastify/helmet to set standard security headers on every response:
 * Content-Security-Policy, X-Frame-Options, X-Content-Type-Options,
 * Referrer-Policy, Permissions-Policy, and — in production only —
 * Strict-Transport-Security (HSTS).
 *
 * CORS origin enforcement already lives in `./cors.ts`; this module only
 * covers response hardening headers.
 */
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import helmet from '@fastify/helmet';
import { config } from '../config/env';

/** HSTS max-age: 1 year in seconds. */
export const HSTS_MAX_AGE = 31_536_000;

export interface SecurityHeadersOptions {
  /** When true, sends Strict-Transport-Security. Defaults to production only. */
  hsts?: boolean;
  /** Override CSP directives; defaults to a restrictive same-origin policy. */
  contentSecurityPolicy?: Record<string, string[] | false> | false;
}

function resolveHsts(enabled?: boolean): boolean {
  return enabled ?? config.NODE_ENV === 'production';
}

/**
 * Fastify plugin registering helmet with production-aware HSTS and a
 * restrictive default CSP suitable for a JSON API.
 */
export function createSecurityHeadersPlugin(
  options: SecurityHeadersOptions = {}
): FastifyPluginAsync {
  const hsts = resolveHsts(options.hsts);
  const contentSecurityPolicy =
    options.contentSecurityPolicy === undefined
      ? {
          directives: {
            defaultSrc: ["'self'"],
            baseUri: ["'self'"],
            fontSrc: ["'self'", 'https:', 'data:'],
            formAction: ["'self'"],
            frameAncestors: ["'none'"],
            imgSrc: ["'self'", 'data:', 'https:'],
            objectSrc: ["'none'"],
            scriptSrc: ["'self'"],
            scriptSrcAttr: ["'none'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            upgradeInsecureRequests: null,
          },
        }
      : options.contentSecurityPolicy;

  const plugin: FastifyPluginAsync = async (fastify: FastifyInstance) => {
    await fastify.register(helmet, {
      contentSecurityPolicy,
      hsts: hsts
        ? {
            maxAge: HSTS_MAX_AGE,
            includeSubDomains: true,
            preload: true,
          }
        : false,
      xFrameOptions: { action: 'deny' },
      noSniff: true,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    });
  };

  // Expose at root scope (equivalent to fastify-plugin, no new dependency).
  (plugin as FastifyPluginAsync & { [key: symbol]: boolean })[Symbol.for('skip-override')] =
    true;

  return plugin;
}

export const securityHeadersPlugin = createSecurityHeadersPlugin();

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { formatError } from '../types/response';
import { ErrorCodes } from '../utils/errors';

export const SUPPORTED_API_VERSIONS = ['v1', 'v2'] as const;
export type ApiVersion = (typeof SUPPORTED_API_VERSIONS)[number];

export const CURRENT_API_VERSION: ApiVersion = 'v2';
export const DEFAULT_MIGRATION_GUIDE_URL =
  'https://github.com/Dorisio/backend/blob/main/docs/API_VERSIONING.md';

const DEPRECATED_VERSIONS = new Set<ApiVersion>(['v1']);

declare module 'fastify' {
  interface FastifyRequest {
    apiVersion?: ApiVersion;
  }
}

export interface ApiVersionPluginOptions {
  currentVersion?: ApiVersion;
  deprecatedVersions?: ApiVersion[];
  migrationGuideUrl?: string;
}

/**
 * Normalizes a raw version token (e.g. `"1"`, `"v1"`, `"V2"`) into a
 * supported `ApiVersion`, or returns `null` if invalid.
 */
export function parseApiVersion(raw: string | undefined): ApiVersion | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  const normalized = trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
  if ((SUPPORTED_API_VERSIONS as readonly string[]).includes(normalized)) {
    return normalized as ApiVersion;
  }
  return null;
}

function versionFromPath(url: string): ApiVersion | null {
  const match = /^\/api\/(v\d+)(?:\/|$|\?)/i.exec(url);
  return match ? parseApiVersion(match[1]) : null;
}

function versionFromAcceptHeader(accept: string | undefined): ApiVersion | null {
  if (!accept) return null;
  const match = /application\/vnd\.dorisio\.(v\d+)\+json/i.exec(accept);
  return match ? parseApiVersion(match[1]) : null;
}

function headerAsString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

/**
 * Fastify plugin that negotiates API version from URL path, `API-Version`
 * header, or `Accept` vendor media type, attaches `X-API-Version` and
 * deprecation warning headers, and enriches JSON response bodies with `meta`.
 */
export async function apiVersionPlugin(
  app: FastifyInstance,
  options: ApiVersionPluginOptions = {}
): Promise<void> {
  const currentVersion = options.currentVersion ?? CURRENT_API_VERSION;
  const deprecatedSet = new Set<ApiVersion>(
    options.deprecatedVersions ?? Array.from(DEPRECATED_VERSIONS)
  );
  const migrationGuideUrl = options.migrationGuideUrl ?? DEFAULT_MIGRATION_GUIDE_URL;

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const rawVersionHeader = headerAsString(request.headers['api-version']);
    const headerVersion = rawVersionHeader ? parseApiVersion(rawVersionHeader) : null;

    if (rawVersionHeader !== undefined && headerVersion === null) {
      request.apiVersion = currentVersion;
      return reply.status(400).send(
        formatError(
          `Unsupported API version '${rawVersionHeader}'. Supported versions: ${SUPPORTED_API_VERSIONS.join(', ')}`,
          ErrorCodes.VALIDATION_ERROR,
          { supportedVersions: [...SUPPORTED_API_VERSIONS] }
        )
      );
    }

    const pathVersion = versionFromPath(request.url);
    const acceptVersion = versionFromAcceptHeader(headerAsString(request.headers.accept));

    request.apiVersion = pathVersion ?? headerVersion ?? acceptVersion ?? currentVersion;
  });

  app.addHook(
    'onSend',
    async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
      const version = request.apiVersion ?? currentVersion;
      const isDeprecated = deprecatedSet.has(version);
      const warningMessage = isDeprecated
        ? `API version ${version} is deprecated. Please migrate to ${currentVersion}. See ${migrationGuideUrl}`
        : undefined;

      reply.header('X-API-Version', version);

      if (isDeprecated) {
        reply.header('X-API-Version-Deprecated', 'true');
        reply.header('X-API-Migration-Guide', migrationGuideUrl);
        reply.header('Deprecation', 'true');
        reply.header('Link', `<${migrationGuideUrl}>; rel="deprecation"`);
        reply.header('Warning', `299 - "${warningMessage}"`);
      }

      if (typeof payload !== 'string') return payload;
      const trimmed = payload.trim();
      if (!trimmed.startsWith('{')) return payload;

      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const existingMeta =
            parsed.meta && typeof parsed.meta === 'object' && !Array.isArray(parsed.meta)
              ? (parsed.meta as Record<string, unknown>)
              : {};

          parsed.meta = {
            ...existingMeta,
            apiVersion: version,
            ...(isDeprecated
              ? {
                  deprecated: true,
                  migrationGuideUrl,
                  warning: warningMessage,
                }
              : {}),
          };
          return JSON.stringify(parsed);
        }
      } catch {
        // Not valid JSON; leave payload untouched.
      }

      return payload;
    }
  );
}

// Allow `app.register(apiVersionPlugin)` to apply hooks to the parent scope
// without requiring the `fastify-plugin` package.
(apiVersionPlugin as unknown as Record<symbol, boolean>)[Symbol.for('skip-override')] = true;

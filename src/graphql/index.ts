import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import depthLimit from 'graphql-depth-limit';
import mercurius from 'mercurius';
import { config } from '../config/env';
import { ACTOR_HEADER, type Actor } from '../utils/actor';
import { logger } from '../utils/logger';
import { createComplexityRule } from './complexity';
import { createResolvers, type GraphQLPrisma } from './resolvers';

export interface GraphQLPluginOptions {
  enabled?: boolean;
  maxDepth?: number;
  maxComplexity?: number;
  path?: string;
}

const schemaSource = readFileSync(new URL('./schema.graphql', import.meta.url), 'utf8');

async function resolveOptionalActor(
  prisma: GraphQLPrisma,
  request: FastifyRequest
): Promise<Actor | null> {
  const fromAuth = (request as FastifyRequest & { user?: { id?: unknown } }).user?.id;
  const header = request.headers[ACTOR_HEADER];
  const userId =
    typeof fromAuth === 'string' && fromAuth.length > 0
      ? fromAuth
      : typeof header === 'string' && header.trim().length > 0
        ? header.trim()
        : undefined;

  if (!userId) return null;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true },
  });
  return user ? { id: user.id, role: user.role } : null;
}

/**
 * Registers the GraphQL API layer via Mercurius (#375).
 *
 * Exposes `GET /graphql` and `POST /graphql` with schema-first types,
 * depth limiting (`GRAPHQL_MAX_DEPTH`), complexity limiting
 * (`GRAPHQL_MAX_COMPLEXITY`), and per-resolver auth checks.
 */
export function graphqlRoutes(prisma: GraphQLPrisma, options: GraphQLPluginOptions = {}) {
  const enabled = options.enabled ?? config.GRAPHQL_ENABLED;
  const maxDepth = options.maxDepth ?? config.GRAPHQL_MAX_DEPTH;
  const maxComplexity = options.maxComplexity ?? config.GRAPHQL_MAX_COMPLEXITY;
  const path = options.path ?? '/graphql';

  return async (app: FastifyInstance) => {
    if (!enabled) {
      logger.info('GraphQL API is disabled via GRAPHQL_ENABLED');
      return;
    }

    await app.register(mercurius, {
      schema: schemaSource,
      resolvers: createResolvers() as any,
      path,
      routes: true,
      validationRules: (reqParams: { variables?: Record<string, unknown> }) => [
        depthLimit(maxDepth),
        createComplexityRule(maxComplexity, reqParams?.variables),
      ],
      context: async (request: FastifyRequest) => {
        const actor = await resolveOptionalActor(prisma, request);
        return {
          actor,
          prisma,
        };
      },
    });

    logger.info({ path, maxDepth, maxComplexity }, 'GraphQL API registered');
  };
}

export { createComplexityRule, FIELD_COMPLEXITY_WEIGHTS } from './complexity';
export { createResolvers } from './resolvers';

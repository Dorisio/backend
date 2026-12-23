import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { requireAdmin } from '../utils/actor';
import { formatSuccess } from '../types/response';
import { getFailedJobsFromQueues, type BullLikeQueue } from '../lib/queue';

/**
 * Admin-only endpoints for inspecting failed background jobs stored in Redis/BullMQ.
 */
export function adminJobRoutes(
  prisma: PrismaClient,
  queues: readonly BullLikeQueue[] = [],
): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    app.get<{
      Querystring: { queue?: string; limit?: string; offset?: string };
    }>('/api/admin/jobs/failed', async (request, reply) => {
      const admin = await requireAdmin(prisma, request, reply);
      if (!admin) return;

      const limit = request.query.limit ? Number(request.query.limit) : undefined;
      const offset = request.query.offset ? Number(request.query.offset) : undefined;

      const result = await getFailedJobsFromQueues(queues, {
        queue: request.query.queue,
        limit: Number.isFinite(limit) ? limit : undefined,
        offset: Number.isFinite(offset) ? offset : undefined,
      });

      return reply.status(200).send(formatSuccess(result));
    });
  };
}

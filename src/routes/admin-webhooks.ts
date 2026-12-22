import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requireAdmin } from '../utils/actor';

type AdminWebhookPrisma = Pick<PrismaClient, 'user' | 'webhookEvent'>;

export function adminWebhookRoutes(prisma: AdminWebhookPrisma) {
  return async (app: FastifyInstance) => {
    app.get('/api/v1/admin/webhooks/dead-letter', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;
      const events = await prisma.webhookEvent.findMany({
        where: { status: 'dead_letter' },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      return reply.send(formatSuccess({ events }));
    });

    app.post('/api/v1/admin/webhooks/dead-letter/:id/replay', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;
      const { id } = request.params as { id: string };
      const event = await prisma.webhookEvent.findUnique({ where: { id } });
      if (!event || event.status !== 'dead_letter') {
        return reply
          .status(404)
          .send(formatError('Dead-letter webhook event not found', ErrorCodes.NOT_FOUND));
      }
      const replayed = await prisma.webhookEvent.update({
        where: { id },
        data: {
          status: 'pending',
          attempts: 0,
          nextRetryAt: null,
          lastError: null,
        },
      });
      return reply.send(formatSuccess(replayed));
    });
  };
}

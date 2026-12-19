import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { verifyHmacSha256 } from '../lib/hmac';
import { validateIdParams } from '../middleware/validation';
import { logger } from '../utils/logger';

export function webhookRoutes(prisma: Pick<PrismaClient, 'webhook' | 'webhookNonce' | 'webhookEvent'>) {
  return async (app: FastifyInstance) => {
    app.addHook('preHandler', validateIdParams);
    app.post('/api/v1/webhooks/incoming/:webhookId', async (request, reply) => {
      const { webhookId } = request.params as { webhookId: string };
      const webhook = await prisma.webhook.findUnique({ where: { id: webhookId } });
      if (!webhook?.active) {
        logger.warn({ webhookId }, 'Webhook rejected: unknown or inactive webhook');
        return reply.status(401).send({ error: 'Unauthorized' });
      }

      const payload = typeof request.body === 'string'
        ? request.body
        : JSON.stringify(request.body ?? {});
      const signature = (
        request.headers['x-webhook-signature'] ??
        request.headers['x-hub-signature-256'] ??
        request.headers['stripe-signature']
      ) as string | undefined;

      if (!verifyHmacSha256(webhook.secret, payload, signature)) {
        logger.warn({ webhookId }, 'Webhook rejected: invalid HMAC signature');
        return reply.status(401).send({ error: 'Unauthorized' });
      }

      await prisma.webhookEvent.create({
        data: {
          webhookId,
          eventType: typeof request.body === 'object'
            ? String((request.body as { type?: string }).type ?? 'webhook.received')
            : 'webhook.received',
          payload,
          status: 'pending',
        },
      });
      return reply.status(202).send({ received: true });
    });
  };
}

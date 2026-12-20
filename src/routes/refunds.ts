import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';
import { parseStatusOrReply, RefundStatusSchema } from '../lib/status-enums';

interface RefundRequest {
  paymentId: string;
  amount: number;
  currency?: string;
  reason?: string;
  idempotencyKey: string;
}

export function refundRoutes(prisma: Pick<PrismaClient, 'refund' | 'payment' | 'paymentEvent'>) {
  return async (app: FastifyInstance) => {
    app.post('/api/v1/refunds', async (request, reply) => {
      const body = request.body as RefundRequest;
      if (!body.paymentId || !body.idempotencyKey || !Number.isFinite(body.amount) || body.amount <= 0) {
        return reply.status(400).send({ error: 'Invalid refund request' });
      }

      const existing = await prisma.refund.findUnique({
        where: { idempotencyKey: body.idempotencyKey },
      });
      if (existing) return reply.status(200).send(existing);

      const payment = await prisma.payment.findUnique({ where: { id: body.paymentId } });
      if (!payment) return reply.status(404).send({ error: 'Payment not found' });

      const refund = await prisma.refund.create({
        data: {
          paymentId: body.paymentId,
          idempotencyKey: body.idempotencyKey,
          amount: body.amount,
          currency: body.currency ?? payment.currency,
          reason: body.reason,
          status: 'pending',
        },
      });

      try {
        const secret = process.env.STRIPE_SECRET_KEY;
        if (!secret) throw new Error('STRIPE_SECRET_KEY is not configured');
        if (!payment.providerRef) throw new Error('Payment provider reference is missing');

        const form = new URLSearchParams({
          payment_intent: payment.providerRef,
          amount: String(Math.round(body.amount * 100)),
          currency: (body.currency ?? payment.currency).toLowerCase(),
        });
        const response = await fetch(`${process.env.STRIPE_API_BASE || 'https://api.stripe.com'}/v1/refunds`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${secret}`,
            'content-type': 'application/x-www-form-urlencoded',
            'idempotency-key': body.idempotencyKey,
          },
          body: form,
        });
        if (!response.ok) throw new Error(`Stripe refund failed: ${await response.text()}`);
        const provider = await response.json() as { id: string };

        const succeeded = await prisma.refund.update({
          where: { id: refund.id },
          data: { status: 'succeeded', providerRef: provider.id },
        });
        await prisma.paymentEvent.create({
          data: {
            paymentId: payment.id,
            type: 'refund.created',
            actor: 'system',
            data: { refundId: refund.id, providerRef: provider.id },
          },
        });
        return reply.status(201).send(succeeded);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Refund processing failed';
        logger.error({ error: message, refundId: refund.id }, 'Refund processing failed');
        const failed = await prisma.refund.update({
          where: { id: refund.id },
          data: { status: 'failed', reason: message },
        });
        return reply.status(502).send(failed);
      }
    });

    app.post('/api/v1/webhooks/refunds', async (request, reply) => {
      const event = request.body as {
        type?: string;
        data?: { object?: { id?: string; payment_intent?: string; status?: string } };
      };
      const refundObject = event.data?.object;
      if (!refundObject?.id) return reply.status(400).send({ error: 'Invalid Stripe webhook' });

      const refund = await prisma.refund.findFirst({ where: { providerRef: refundObject.id } });
      if (!refund) return reply.status(404).send({ error: 'Refund not found' });

      const status =
        refundObject.status === undefined
          ? 'pending'
          : parseStatusOrReply(reply, RefundStatusSchema, refundObject.status, 'status');
      if (!status) return reply;
      await prisma.refund.update({ where: { id: refund.id }, data: { status } });
      await prisma.paymentEvent.create({
        data: {
          paymentId: refund.paymentId,
          type: 'webhook.received',
          actor: 'provider',
          data: { providerEvent: event.type, refundId: refund.id },
          providerEventId: typeof request.headers['stripe-event-id'] === 'string'
            ? request.headers['stripe-event-id']
            : undefined,
        },
      });
      return reply.status(200).send({ received: true });
    });
  };
}

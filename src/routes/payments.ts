import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { PaymentStatusSchema } from '../lib/status-enums';

/**
 * Batch payment status checks (#257).
 *
 * Clients that track many payments at once poll this endpoint instead of
 * fetching each payment individually. The caller only ever sees their own
 * payments: rows belonging to other users are reported as not found rather
 * than leaking their existence.
 */

/** Largest number of payment ids accepted in one request. */
export const MAX_BATCH_PAYMENT_IDS = 100;

const DateStringSchema = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'must be a valid ISO date');

export const BatchPaymentStatusSchema = z
  .object({
    paymentIds: z
      .array(z.string().trim().min(1))
      .min(1)
      .max(MAX_BATCH_PAYMENT_IDS),
    status: PaymentStatusSchema.optional(),
    startDate: DateStringSchema.optional(),
    endDate: DateStringSchema.optional(),
  })
  .refine(
    (data) =>
      data.startDate === undefined ||
      data.endDate === undefined ||
      Date.parse(data.startDate) < Date.parse(data.endDate),
    { message: 'startDate must be before endDate', path: ['startDate'] }
  );

export type BatchPaymentStatusInput = z.infer<typeof BatchPaymentStatusSchema>;

type PaymentsPrisma = Pick<PrismaClient, 'user' | 'payment'>;

export function paymentRoutes(prisma: PaymentsPrisma) {
  return async (app: FastifyInstance) => {
    /**
     * POST /api/payments/batch/status — status of up to 100 payments in one
     * request. Body: { paymentIds: string[], status?, startDate?, endDate? }.
     *
     * Payments that do not exist or belong to another user come back with a
     * null status so the response always covers every requested id.
     */
    app.post('/api/payments/batch/status', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;

      const parsed = BatchPaymentStatusSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('Invalid batch status request', ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
            })),
          })
        );
      }

      const { paymentIds, status, startDate, endDate } = parsed.data;

      const rows = await prisma.payment.findMany({
        where: {
          id: { in: paymentIds },
          userId: actor.id,
          ...(status ? { status } : {}),
          ...(startDate || endDate
            ? {
                createdAt: {
                  ...(startDate ? { gte: new Date(startDate) } : {}),
                  ...(endDate ? { lte: new Date(endDate) } : {}),
                },
              }
            : {}),
        },
        select: {
          id: true,
          status: true,
          amount: true,
          currency: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { createdAt: 'desc' },
      });

      const byId = new Map(rows.map((row) => [row.id, row]));
      const payments = paymentIds.map(
        (id) =>
          byId.get(id) ?? {
            id,
            status: null,
            amount: null,
            currency: null,
            createdAt: null,
            updatedAt: null,
          }
      );

      return reply.status(200).send(formatSuccess({ payments, count: payments.length }));
    });
  };
}

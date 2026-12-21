import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requestLocale, translate } from '../i18n';
import {
  formatInvoiceNumber,
  generateInvoicePdf,
  getCreatorInvoice,
  listCreatorInvoices,
  parseInvoicePeriod,
} from '../lib/invoices';

export function invoiceRoutes(prisma: PrismaClient): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    /**
     * GET /api/creators/me/invoices
     * List monthly invoice summaries for the authenticated creator.
     */
    app.get<{
      Querystring: { prefix?: string; limit?: string; offset?: string };
    }>('/api/creators/me/invoices', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      const locale = requestLocale(request, actor.language);

      const creator = await prisma.creator.findFirst({
        where: { userId: actor.id },
        select: { id: true },
      });

      if (!creator) {
        return reply
          .status(404)
          .send(formatError(translate(locale, 'invoices.creator_not_found'), ErrorCodes.NOT_FOUND));
      }

      let prefix: string | undefined;
      if (request.query.prefix) {
        try {
          formatInvoiceNumber('2026-01', { prefix: request.query.prefix });
          prefix = request.query.prefix;
        } catch (err) {
          return reply
            .status(400)
            .send(formatError((err as Error).message, ErrorCodes.VALIDATION_ERROR));
        }
      }

      const limit = request.query.limit ? Number(request.query.limit) : undefined;
      const offset = request.query.offset ? Number(request.query.offset) : undefined;

      const result = await listCreatorInvoices(prisma, creator.id, { prefix, limit, offset });
      return reply.status(200).send(formatSuccess(result));
    });

    /**
     * GET /api/creators/me/invoices/:id
     * Download a PDF invoice for the authenticated creator and `YYYY-MM` period.
     */
    app.get<{
      Params: { id: string };
      Querystring: { invoiceNumber?: string; prefix?: string };
    }>('/api/creators/me/invoices/:id', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      const locale = requestLocale(request, actor.language);

      if (!parseInvoicePeriod(request.params.id)) {
        return reply
          .status(400)
          .send(
            formatError(
              translate(locale, 'invoices.invalid_period'),
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      try {
        formatInvoiceNumber(request.params.id, {
          prefix: request.query.prefix,
          customNumber: request.query.invoiceNumber,
        });
      } catch (err) {
        return reply
          .status(400)
          .send(formatError((err as Error).message, ErrorCodes.VALIDATION_ERROR));
      }

      const creator = await prisma.creator.findFirst({
        where: { userId: actor.id },
        select: {
          id: true,
          userId: true,
          displayName: true,
          user: { select: { email: true } },
        },
      });

      if (!creator) {
        return reply
          .status(404)
          .send(
            formatError(
              translate(locale, 'invoices.creator_not_found'),
              ErrorCodes.NOT_FOUND
            )
          );
      }

      const invoice = await getCreatorInvoice(
        prisma,
        {
          id: creator.id,
          userId: creator.userId,
          displayName: creator.displayName || 'Creator',
          email: creator.user?.email ?? null,
        },
        request.params.id,
        {
          prefix: request.query.prefix,
          customNumber: request.query.invoiceNumber,
        },
      );

      if (!invoice) {
        return reply
          .status(404)
          .send(
            formatError(
              translate(locale, 'invoices.not_found_for_period'),
              ErrorCodes.NOT_FOUND
            )
          );
      }

      const pdfBuffer = await generateInvoicePdf(invoice);

      return reply
        .status(200)
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `attachment; filename="invoice-${invoice.invoiceNumber}.pdf"`)
        .header('Cache-Control', 'private, no-store')
        .send(pdfBuffer);
    });
  };
}

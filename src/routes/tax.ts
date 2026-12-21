import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess, type ApiErrorResponse } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requestLocale, translate, translateValidationMessage, type Locale } from '../i18n';
import { MAX_USAGE_RANGE_DAYS } from '../lib/api-usage';
import {
  buildJurisdictionReportRows,
  notifyCreatorTaxObligations,
  type TipTaxRow,
} from '../lib/tax-service';
import { usageDayEnd, usageDayStart } from '../lib/api-usage';

/**
 * Creator tax compliance endpoints: jurisdiction reports over the per-tip
 * tax columns written at tip creation time, plus obligation notifications.
 */

type TaxPrisma = Pick<
  PrismaClient,
  | 'user'
  | 'creator'
  | 'tip'
  | 'taxReport'
  | 'notification'
  | 'auditLog'
  | '$transaction'
>;

const dateField = (field: string) =>
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/, `${field} must be a YYYY-MM-DD date`);

const reportBodySchema = z.object({
  from: dateField('from'),
  to: dateField('to'),
});

const reportQuerySchema = z.object({
  from: dateField('from').optional(),
  to: dateField('to').optional(),
  jurisdiction: z.string().trim().min(1).optional(),
});

interface TaxRange {
  from: string;
  to: string;
}

function parseTaxRange(
  from: string | undefined,
  to: string | undefined,
  locale: Locale
): TaxRange | { error: ApiErrorResponse } {
  const today = new Date().toISOString().slice(0, 10);
  const end = to ?? today;
  const start =
    from ?? new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const startTime = usageDayStart(start).getTime();
  const endTime = usageDayStart(end).getTime();
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || startTime > endTime) {
    return {
      error: formatError(
        translate(locale, 'tax.report_invalid_range'),
        ErrorCodes.VALIDATION_ERROR
      ),
    };
  }
  if (Math.round((endTime - startTime) / (24 * 60 * 60 * 1000)) + 1 > MAX_USAGE_RANGE_DAYS) {
    return {
      error: formatError(
        translate(locale, 'developers.usage_range_too_long', { max: MAX_USAGE_RANGE_DAYS }),
        ErrorCodes.VALIDATION_ERROR
      ),
    };
  }
  return { from: start, to: end };
}

function validationError(error: z.ZodError, locale: Locale) {
  return formatError(translate(locale, ErrorCodes.VALIDATION_ERROR), ErrorCodes.VALIDATION_ERROR, {
    issues: error.issues.map((i) => ({
      path: i.path.join('.'),
      message: translateValidationMessage(locale, i.message),
    })),
  });
}

export function taxRoutes(prisma: TaxPrisma) {
  return async (app: FastifyInstance) => {
    /** POST /api/v1/creators/me/tax/reports — build jurisdiction reports. */
    app.post('/api/v1/creators/me/tax/reports', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      const locale = requestLocale(request, actor.language);

      const parsed = reportBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(validationError(parsed.error, locale));
      }
      const range = parseTaxRange(parsed.data.from, parsed.data.to, locale);
      if ('error' in range) return reply.status(400).send(range.error);

      const creator = await prisma.creator.findFirst({
        where: { userId: actor.id },
        select: { id: true, userId: true },
      });
      if (!creator) {
        return reply
          .status(404)
          .send(formatError(translate(locale, 'invoices.creator_not_found'), ErrorCodes.NOT_FOUND));
      }

      const tips = await prisma.tip.findMany({
        where: {
          creatorId: creator.id,
          createdAt: { gte: usageDayStart(range.from), lte: usageDayEnd(range.to) },
        },
        orderBy: { createdAt: 'asc' },
      });
      const rows = buildJurisdictionReportRows(tips as TipTaxRow[]);
      if (rows.length === 0) {
        return reply.send(
          formatSuccess({
            reports: [],
            notice: translate(locale, 'tax.no_taxable_transactions'),
          })
        );
      }

      const periodStart = usageDayStart(range.from);
      const periodEnd = usageDayEnd(range.to);
      await prisma.$transaction(async (tx) => {
        for (const row of rows) {
          await tx.taxReport.upsert({
            where: {
              creatorId_jurisdiction_periodStart_periodEnd: {
                creatorId: creator.id,
                jurisdiction: row.jurisdiction,
                periodStart,
                periodEnd,
              },
            },
            create: {
              creatorId: creator.id,
              jurisdiction: row.jurisdiction,
              periodStart,
              periodEnd,
              currency: row.currency,
              grossAmount: row.grossAmount,
              taxAmount: row.taxAmount,
              transactionCount: row.transactionCount,
            },
            update: {
              currency: row.currency,
              grossAmount: row.grossAmount,
              taxAmount: row.taxAmount,
              transactionCount: row.transactionCount,
              notifiedAt: null,
            },
          });
        }
        await tx.auditLog.create({
          data: {
            userId: actor.id,
            action: 'creator.tax_report_generated',
            resource: 'taxReport',
            resourceId: creator.id,
            changes: {
              from: range.from,
              to: range.to,
              jurisdictions: rows.map((row) => row.jurisdiction),
            },
            ipAddress: request.ip,
            requestId: request.id,
          },
        });
      });

      const notification = await notifyCreatorTaxObligations(prisma, {
        userId: creator.userId,
        language: actor.language,
        period: range,
        rows,
      });

      return reply.send(
        formatSuccess({ reports: rows, notificationId: notification?.id ?? null })
      );
    });

    /** GET /api/v1/creators/me/tax/reports — list stored reports, optionally filtered. */
    app.get('/api/v1/creators/me/tax/reports', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      const locale = requestLocale(request, actor.language);

      const parsedQuery = reportQuerySchema.safeParse(request.query ?? {});
      if (!parsedQuery.success) {
        return reply.status(400).send(validationError(parsedQuery.error, locale));
      }
      const range = parseTaxRange(parsedQuery.data.from, parsedQuery.data.to, locale);
      if ('error' in range) return reply.status(400).send(range.error);

      const creator = await prisma.creator.findFirst({
        where: { userId: actor.id },
        select: { id: true },
      });
      if (!creator) {
        return reply
          .status(404)
          .send(formatError(translate(locale, 'invoices.creator_not_found'), ErrorCodes.NOT_FOUND));
      }

      const reports = await prisma.taxReport.findMany({
        where: {
          creatorId: creator.id,
          ...(parsedQuery.data.jurisdiction
            ? { jurisdiction: parsedQuery.data.jurisdiction }
            : {}),
          periodStart: { gte: usageDayStart(range.from) },
          periodEnd: { lte: usageDayEnd(range.to) },
        },
        orderBy: { periodStart: 'asc' },
      });
      return reply.send(formatSuccess({ reports }));
    });

    /** POST /api/v1/creators/me/tax/notify — send the obligation notice for a period. */
    app.post('/api/v1/creators/me/tax/notify', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      const locale = requestLocale(request, actor.language);

      const parsed = reportBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(validationError(parsed.error, locale));
      }
      const range = parseTaxRange(parsed.data.from, parsed.data.to, locale);
      if ('error' in range) return reply.status(400).send(range.error);

      const creator = await prisma.creator.findFirst({
        where: { userId: actor.id },
        select: { id: true, userId: true },
      });
      if (!creator) {
        return reply
          .status(404)
          .send(formatError(translate(locale, 'invoices.creator_not_found'), ErrorCodes.NOT_FOUND));
      }

      const stored = await prisma.taxReport.findMany({
        where: {
          creatorId: creator.id,
          periodStart: { gte: usageDayStart(range.from) },
          periodEnd: { lte: usageDayEnd(range.to) },
        },
        orderBy: { periodStart: 'asc' },
      });
      if (stored.length === 0) {
        return reply.status(400).send(
          formatError(translate(locale, 'tax.no_taxable_transactions'), ErrorCodes.VALIDATION_ERROR)
        );
      }

      const rows = stored.map((report) => ({
        jurisdiction: report.jurisdiction,
        transactionCount: report.transactionCount,
        grossAmount: report.grossAmount,
        taxAmount: report.taxAmount,
        currency: report.currency,
      }));
      const notification = await notifyCreatorTaxObligations(prisma, {
        userId: creator.userId,
        language: actor.language,
        period: range,
        rows,
      });
      await prisma.$transaction(async (tx) => {
        await tx.taxReport.updateMany({
          where: {
            id: { in: stored.map((report) => report.id) },
          },
          data: { notifiedAt: new Date() },
        });
        await tx.auditLog.create({
          data: {
            userId: actor.id,
            action: 'creator.tax_notification_sent',
            resource: 'notification',
            resourceId: notification?.id ?? creator.id,
            changes: { from: range.from, to: range.to, reports: stored.length },
            ipAddress: request.ip,
            requestId: request.id,
          },
        });
      });

      return reply.send(formatSuccess({ notificationId: notification?.id ?? null }));
    });
  };
}

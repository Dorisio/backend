import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess, type ApiErrorResponse } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requestLocale, translate, translateValidationMessage, type Locale } from '../i18n';
import { generateApiKey } from '../lib/api-keys';
import {
  MAX_USAGE_RANGE_DAYS,
  buildUsageReport,
  usageDay,
  usageDayEnd,
  usageDayStart,
  usageReportToCsv,
} from '../lib/api-usage';

/**
 * Developer integration endpoints: API key lifecycle plus per-key usage
 * analytics. Usage events are written by the tracking hooks installed in
 * `src/index.ts` (see `apiKeyUsageTracking`); these routes only read them.
 */

type DevelopersPrisma = Pick<
  PrismaClient,
  'user' | 'apiKey' | 'apiKeyUsageEvent' | 'auditLog' | '$transaction'
>;

const createKeySchema = z.object({
  name: z
    .string({
      required_error: 'name is required',
      invalid_type_error: 'name must be 1-100 characters',
    })
    .trim()
    .min(1, 'name is required')
    .max(100, 'name must be 1-100 characters'),
  permissions: z.array(z.string().trim().min(1)).max(20).optional(),
  expiresAt: z.string().datetime('expiresAt must be a valid ISO-8601 date').optional(),
});

const usageQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'from must be a YYYY-MM-DD date').optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'to must be a YYYY-MM-DD date').optional(),
  keyId: z.string().trim().min(1).optional(),
});

const keyListSelect = {
  id: true,
  name: true,
  keyPrefix: true,
  permissions: true,
  revokedAt: true,
  expiresAt: true,
  lastUsedAt: true,
  createdAt: true,
} as const;

function validationError(error: z.ZodError, locale: Locale) {
  return formatError(translate(locale, ErrorCodes.VALIDATION_ERROR), ErrorCodes.VALIDATION_ERROR, {
    issues: error.issues.map((i) => ({
      path: i.path.join('.'),
      message: translateValidationMessage(locale, i.message),
    })),
  });
}

interface UsageRange {
  from: string;
  to: string;
}

/** Defaults to the last 30 UTC days; rejects inverted or oversized windows. */
function parseUsageRange(
  query: Record<string, unknown>,
  locale: Locale
): UsageRange | { error: ApiErrorResponse } {
  const today = usageDay(new Date());
  const to = typeof query.to === 'string' && query.to ? query.to : today;
  const from =
    typeof query.from === 'string' && query.from
      ? query.from
      : usageDay(new Date(usageDayStart(to).getTime() - 29 * 24 * 60 * 60 * 1000));

  const fromTime = usageDayStart(from).getTime();
  const toTime = usageDayStart(to).getTime();
  if (!Number.isFinite(fromTime) || !Number.isFinite(toTime) || fromTime > toTime) {
    return {
      error: formatError(
        translate(locale, 'developers.usage_invalid_range'),
        ErrorCodes.VALIDATION_ERROR
      ),
    };
  }
  const spanDays = Math.round((toTime - fromTime) / (24 * 60 * 60 * 1000)) + 1;
  if (spanDays > MAX_USAGE_RANGE_DAYS) {
    return {
      error: formatError(
        translate(locale, 'developers.usage_range_too_long', { max: MAX_USAGE_RANGE_DAYS }),
        ErrorCodes.VALIDATION_ERROR
      ),
    };
  }
  return { from, to };
}

export function developerRoutes(prisma: DevelopersPrisma) {
  return async (app: FastifyInstance) => {
    /** Create an API key; the raw key is returned exactly once. */
    app.post('/api/v1/developers/keys', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      const locale = requestLocale(request, actor.language);

      const parsed = createKeySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send(validationError(parsed.error, locale));
      }

      const { name, permissions, expiresAt } = parsed.data;
      const generated = generateApiKey();

      const key = await prisma.$transaction(async (tx) => {
        const created = await tx.apiKey.create({
          data: {
            userId: actor.id,
            name,
            keyHash: generated.keyHash,
            keyPrefix: generated.keyPrefix,
            permissions: permissions ?? [],
            ...(expiresAt ? { expiresAt: new Date(expiresAt) } : {}),
          },
          select: keyListSelect,
        });
        await tx.auditLog.create({
          data: {
            userId: actor.id,
            action: 'developer.api_key_created',
            resource: 'apiKey',
            resourceId: created.id,
            changes: { name, permissions: permissions ?? [] },
            ipAddress: request.ip,
            requestId: request.id,
          },
        });
        return created;
      });

      return reply.status(201).send(formatSuccess({ apiKey: key, key: generated.raw }));
    });

    /** List the caller's keys (metadata only; hashes never leave the server). */
    app.get('/api/v1/developers/keys', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;

      const keys = await prisma.apiKey.findMany({
        where: { userId: actor.id },
        orderBy: { createdAt: 'desc' },
        select: keyListSelect,
      });
      return reply.send(formatSuccess({ keys }));
    });

    /** Revoke a key; attributed traffic stops immediately afterwards. */
    app.post('/api/v1/developers/keys/:id/revoke', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      const locale = requestLocale(request, actor.language);

      const { id } = request.params as { id: string };
      const existing = await prisma.apiKey.findUnique({ where: { id } });
      if (!existing || existing.userId !== actor.id) {
        return reply
          .status(404)
          .send(formatError(translate(locale, 'developers.key_not_found'), ErrorCodes.NOT_FOUND));
      }

      const revoked = await prisma.$transaction(async (tx) => {
        const updated = await tx.apiKey.update({
          where: { id },
          data: { revokedAt: existing.revokedAt ?? new Date() },
          select: keyListSelect,
        });
        await tx.auditLog.create({
          data: {
            userId: actor.id,
            action: 'developer.api_key_revoked',
            resource: 'apiKey',
            resourceId: id,
            changes: { revoked: true },
            ipAddress: request.ip,
            requestId: request.id,
          },
        });
        return updated;
      });

      return reply.send(formatSuccess({ apiKey: revoked }));
    });

    /**
     * GET /api/v1/developers/usage — calls, errors (4xx/5xx split) and
     * latency per API key, as totals plus a zero-filled daily time-series.
     * Query: `from`, `to` (YYYY-MM-DD, default last 30 days) and `keyId`.
     */
    app.get('/api/v1/developers/usage', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      const locale = requestLocale(request, actor.language);

      const parsedQuery = usageQuerySchema.safeParse(request.query ?? {});
      if (!parsedQuery.success) {
        return reply.status(400).send(validationError(parsedQuery.error, locale));
      }
      const range = parseUsageRange(parsedQuery.data, locale);
      if ('error' in range) return reply.status(400).send(range.error);

      const keys = await prisma.apiKey.findMany({
        where: { userId: actor.id, ...(parsedQuery.data.keyId ? { id: parsedQuery.data.keyId } : {}) },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, keyPrefix: true },
      });
      if (parsedQuery.data.keyId && keys.length === 0) {
        return reply
          .status(404)
          .send(formatError(translate(locale, 'developers.key_not_found'), ErrorCodes.NOT_FOUND));
      }

      const events = await prisma.apiKeyUsageEvent.findMany({
        where: {
          apiKeyId: { in: keys.map((key) => key.id) },
          createdAt: { gte: usageDayStart(range.from), lte: usageDayEnd(range.to) },
        },
        orderBy: { createdAt: 'asc' },
      });

      return reply.send(
        formatSuccess(buildUsageReport(events, keys, { from: range.from, to: range.to }))
      );
    });

    /**
     * GET /api/v1/developers/usage/export — the same report flattened to CSV
     * (one row per key per day plus totals) for billing pipelines.
     */
    app.get('/api/v1/developers/usage/export', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return;
      const locale = requestLocale(request, actor.language);

      const parsedQuery = usageQuerySchema.safeParse(request.query ?? {});
      if (!parsedQuery.success) {
        return reply.status(400).send(validationError(parsedQuery.error, locale));
      }
      const range = parseUsageRange(parsedQuery.data, locale);
      if ('error' in range) return reply.status(400).send(range.error);

      const keys = await prisma.apiKey.findMany({
        where: { userId: actor.id, ...(parsedQuery.data.keyId ? { id: parsedQuery.data.keyId } : {}) },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, keyPrefix: true },
      });
      if (parsedQuery.data.keyId && keys.length === 0) {
        return reply
          .status(404)
          .send(formatError(translate(locale, 'developers.key_not_found'), ErrorCodes.NOT_FOUND));
      }

      const events = await prisma.apiKeyUsageEvent.findMany({
        where: {
          apiKeyId: { in: keys.map((key) => key.id) },
          createdAt: { gte: usageDayStart(range.from), lte: usageDayEnd(range.to) },
        },
        orderBy: { createdAt: 'asc' },
      });

      const csv = usageReportToCsv(
        buildUsageReport(events, keys, { from: range.from, to: range.to })
      );
      return reply
        .status(200)
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="api-usage_${range.from}_${range.to}.csv"`)
        .header('Cache-Control', 'private, no-store')
        .send(csv);
    });
  };
}

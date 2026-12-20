import type { FastifyInstance } from 'fastify';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { requireAdmin } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { redactAuditValue } from '../lib/audit-log';

const text = z.string().min(1).max(200);
const cursorSchema = z.object({ timestamp: z.string().datetime(), id: text });
const querySchema = z
  .object({
    userId: text.optional(),
    action: text.optional(),
    resource: text.optional(),
    resourceId: text.optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().max(1024).optional(),
  })
  .strict()
  .refine(
    (query) => !query.from || !query.to || Date.parse(query.from) <= Date.parse(query.to),
    'from must precede to'
  );

export function auditLogRoutes(prisma: Pick<PrismaClient, 'user' | 'auditLog'>) {
  return async (app: FastifyInstance) => {
    app.get('/api/v1/admin/audit-log', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success)
        return reply
          .code(400)
          .send(formatError('Invalid audit-log filters', ErrorCodes.VALIDATION_ERROR));
      const query = parsed.data;
      let cursor: z.infer<typeof cursorSchema> | undefined;
      if (query.cursor) {
        try {
          cursor = cursorSchema.parse(
            JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'))
          );
        } catch {
          return reply
            .code(400)
            .send(formatError('Invalid audit-log cursor', ErrorCodes.VALIDATION_ERROR));
        }
      }
      const where: Prisma.AuditLogWhereInput = {
        userId: query.userId,
        action: query.action,
        resource: query.resource,
        resourceId: query.resourceId,
        timestamp: {
          gte: query.from ? new Date(query.from) : undefined,
          lte: query.to ? new Date(query.to) : undefined,
        },
        ...(cursor
          ? {
              OR: [
                { timestamp: { lt: new Date(cursor.timestamp) } },
                { timestamp: new Date(cursor.timestamp), id: { lt: cursor.id } },
              ],
            }
          : {}),
      };
      const rows = await prisma.auditLog.findMany({
        where,
        orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
      });
      const hasMore = rows.length > query.limit;
      const entries = rows.slice(0, query.limit);
      const last = entries.at(-1);
      const nextCursor =
        hasMore && last
          ? Buffer.from(
              JSON.stringify({ timestamp: last.timestamp.toISOString(), id: last.id })
            ).toString('base64url')
          : null;
      return formatSuccess({
        entries: entries.map((row) => ({ ...row, changes: redactAuditValue(row.changes) })),
        nextCursor,
      });
    });
  };
}

import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

interface Cursor {
  verified: boolean;
  totalEarnings: number;
  id: string;
}

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string): Cursor | null {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (
      typeof c?.verified === 'boolean' &&
      typeof c?.totalEarnings === 'number' &&
      Number.isFinite(c.totalEarnings) &&
      typeof c?.id === 'string'
    ) {
      return c;
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Keyset "after" filter for ordering (verified desc, totalEarnings desc, id desc).
 * Offset pagination is never used.
 */
export function afterCursorWhere(c: Cursor) {
  const lower: object[] = [
    { verified: c.verified, totalEarnings: { lt: c.totalEarnings } },
    { verified: c.verified, totalEarnings: c.totalEarnings, id: { lt: c.id } },
  ];
  // verified=true sorts before verified=false, so false rows follow every true row.
  if (c.verified) lower.push({ verified: false });
  return { OR: lower };
}

/**
 * GET /api/v1/creators/discover — public creator feed.
 * Only isPublic creators; verified first, then top earners; keyset pagination.
 */
export function creatorDiscoveryRoutes(prisma: Pick<PrismaClient, 'creator'>) {
  return async (app: FastifyInstance) => {
    app.get('/api/v1/creators/discover', async (request, reply) => {
      const q = request.query as { limit?: string; cursor?: string };

      let limit = DEFAULT_LIMIT;
      if (q.limit !== undefined) {
        limit = Number(q.limit);
        if (!Number.isInteger(limit) || limit < 1) {
          return reply.status(400).send({ error: 'limit must be a positive integer' });
        }
        limit = Math.min(limit, MAX_LIMIT);
      }

      let cursor: Cursor | null = null;
      if (q.cursor !== undefined) {
        cursor = decodeCursor(q.cursor);
        if (!cursor) return reply.status(400).send({ error: 'invalid cursor' });
      }

      const rows = await prisma.creator.findMany({
        where: { isPublic: true, ...(cursor ? afterCursorWhere(cursor) : {}) },
        orderBy: [{ verified: 'desc' }, { totalEarnings: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: {
          id: true,
          username: true,
          displayName: true,
          bio: true,
          avatar: true,
          verified: true,
          totalEarnings: true,
        },
      });

      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const last = items[items.length - 1];
      return {
        data: items,
        nextCursor:
          hasMore && last
            ? encodeCursor({ verified: last.verified, totalEarnings: last.totalEarnings, id: last.id })
            : null,
        hasMore,
      };
    });
  };
}

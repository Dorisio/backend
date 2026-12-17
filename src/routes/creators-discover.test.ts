import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { afterCursorWhere, creatorDiscoveryRoutes, decodeCursor, encodeCursor } from './creators-discover';

type Row = { id: string; username: string; verified: boolean; totalEarnings: number; isPublic: boolean };

const DATA: Row[] = [
  { id: 'a', username: 'a', verified: false, totalEarnings: 900, isPublic: true },
  { id: 'b', username: 'b', verified: true, totalEarnings: 10, isPublic: true },
  { id: 'c', username: 'c', verified: true, totalEarnings: 50, isPublic: true },
  { id: 'd', username: 'd', verified: true, totalEarnings: 999, isPublic: false },
  { id: 'e', username: 'e', verified: false, totalEarnings: 20, isPublic: true },
];

// Minimal in-memory evaluator for the exact where/orderBy this route produces.
function match(r: Row, w: any): boolean {
  return Object.entries(w).every(([k, v]: [string, any]) => {
    if (k === 'OR') return v.some((x: any) => match(r, x));
    const val = (r as any)[k];
    if (v && typeof v === 'object') return v.lt !== undefined ? val < v.lt : true;
    return val === v;
  });
}
const prisma: any = {
  creator: {
    findMany: async ({ where, take }: any) =>
      DATA.filter((r) => match(r, where))
        .sort((x, y) => Number(y.verified) - Number(x.verified) || y.totalEarnings - x.totalEarnings || (y.id < x.id ? -1 : 1))
        .slice(0, take),
  },
};

async function app() {
  const a = Fastify();
  await a.register(creatorDiscoveryRoutes(prisma));
  return a;
}

describe('GET /api/v1/creators/discover', () => {
  it('hides private creators and orders verified first, then earnings', async () => {
    const res = await (await app()).inject('/api/v1/creators/discover');
    expect(res.json().data.map((c: Row) => c.id)).toEqual(['c', 'b', 'a', 'e']);
  });

  it('paginates with a keyset cursor across the verified boundary without gaps or repeats', async () => {
    const a = await app();
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const url = `/api/v1/creators/discover?limit=1${cursor ? `&cursor=${cursor}` : ''}`;
      const body = (await a.inject(url)).json();
      ids.push(...body.data.map((c: Row) => c.id));
      cursor = body.nextCursor;
    } while (cursor);
    expect(ids).toEqual(['c', 'b', 'a', 'e']);
  });

  it('rejects a malformed cursor and a bad limit', async () => {
    const a = await app();
    expect((await a.inject('/api/v1/creators/discover?cursor=%%%')).statusCode).toBe(400);
    expect((await a.inject('/api/v1/creators/discover?limit=0')).statusCode).toBe(400);
  });

  it('round-trips cursors and rejects bad shapes', () => {
    const c = { verified: true, totalEarnings: 5, id: 'x' };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    expect(decodeCursor('bm90LWpzb24')).toBeNull();
    expect(afterCursorWhere(c).OR).toHaveLength(3);
  });
});

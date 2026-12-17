import Fastify from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  REFERRAL_CODE_ALPHABET,
  REFERRAL_CODE_PATTERN,
  generateReferralCode,
  recordReferralCodeUse,
  referralCodeRoutes,
} from './referral-codes';

type Row = Record<string, any>;

// Minimal in-memory Prisma stand-in for the exact queries the routes issue.
function createPrisma() {
  const db = {
    users: [
      { id: 'admin', role: 'admin' },
      { id: 'creator', role: 'creator' },
      { id: 'creator2', role: 'creator' },
      { id: 'fan', role: 'fan' },
    ] as Row[],
    tiers: [{ id: 'tier_std', name: 'standard', commissionRate: 0.05, isDefault: true, createdAt: 1 }] as Row[],
    codes: [] as Row[],
  };
  let seq = 0;
  const failNextCreates: Row[] = [];

  const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => row[k] === v);
  const withTier = (row: Row | undefined) =>
    row ? { ...row, tier: db.tiers.find((t) => t.id === row.tierId) ?? null } : null;

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => db.users.find((u) => u.id === where.id) ?? null,
    },
    referralTier: {
      findFirst: async ({ where }: any) => db.tiers.find((t) => matches(t, where)) ?? null,
    },
    referralCode: {
      findUnique: async ({ where }: any) => withTier(db.codes.find((c) => matches(c, where))),
      findMany: async ({ where }: any) => db.codes.filter((c) => matches(c, where)).map(withTier),
      create: async ({ data }: any) => {
        const failure = failNextCreates.shift();
        if (failure) throw failure;
        if (db.codes.some((c) => c.userId === data.userId)) {
          throw { code: 'P2002', meta: { target: ['userId'] } };
        }
        if (db.codes.some((c) => c.code === data.code)) {
          throw { code: 'P2002', meta: { target: ['code'] } };
        }
        const row = {
          id: `rc_${++seq}`,
          isActive: true,
          lockedAt: null,
          lockReason: null,
          usageCount: 0,
          createdAt: seq,
          ...data,
        };
        db.codes.push(row);
        return withTier(row);
      },
      updateMany: async ({ where, data }: any) => {
        const rows = db.codes.filter((c) => matches(c, where));
        for (const row of rows) {
          for (const [k, v] of Object.entries(data) as [string, any][]) {
            row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + v.increment : v;
          }
        }
        return { count: rows.length };
      },
    },
  };

  return { prisma, db, failNextCreates };
}

let ctx: ReturnType<typeof createPrisma>;

async function build() {
  const app = Fastify();
  await app.register(referralCodeRoutes(ctx.prisma));
  return app;
}

const as = (userId: string) => ({ 'x-user-id': userId });

beforeEach(() => {
  ctx = createPrisma();
});

describe('generateReferralCode', () => {
  it('produces URL-safe codes of the requested length from the alphabet', () => {
    for (const length of [8, 10, 12]) {
      for (let i = 0; i < 50; i++) {
        const code = generateReferralCode(length);
        expect(code).toHaveLength(length);
        expect(REFERRAL_CODE_PATTERN.test(code)).toBe(true);
        expect(encodeURIComponent(code)).toBe(code);
        for (const ch of code) expect(REFERRAL_CODE_ALPHABET).toContain(ch);
      }
    }
  });

  it('rejects lengths outside 8-12', () => {
    expect(() => generateReferralCode(7)).toThrow(RangeError);
    expect(() => generateReferralCode(13)).toThrow(RangeError);
  });
});

describe('POST /api/v1/referral-codes', () => {
  it('generates a code for a creator with the default tier', async () => {
    const res = await (await build()).inject({ method: 'POST', url: '/api/v1/referral-codes', headers: as('creator') });

    expect(res.statusCode).toBe(201);
    const data = res.json().data;
    expect(data).toMatchObject({ userId: 'creator', tierId: 'tier_std', isActive: true, usageCount: 0 });
    expect(data.code).toHaveLength(10);
    expect(data.tier).toMatchObject({ name: 'standard' });
  });

  it('honours a custom length', async () => {
    const res = await (await build()).inject({
      method: 'POST',
      url: '/api/v1/referral-codes',
      headers: as('creator'),
      payload: { length: 12 },
    });
    expect(res.json().data.code).toHaveLength(12);
  });

  it('returns 409 with the existing code on a second request', async () => {
    const app = await build();
    const first = await app.inject({ method: 'POST', url: '/api/v1/referral-codes', headers: as('creator') });
    const second = await app.inject({ method: 'POST', url: '/api/v1/referral-codes', headers: as('creator') });

    expect(second.statusCode).toBe(409);
    expect(second.json().error.details.referralCode.code).toBe(first.json().data.code);
    expect(ctx.db.codes).toHaveLength(1);
  });

  it('retries on a code collision', async () => {
    ctx.failNextCreates.push({ code: 'P2002', meta: { target: ['code'] } });
    const res = await (await build()).inject({ method: 'POST', url: '/api/v1/referral-codes', headers: as('creator') });
    expect(res.statusCode).toBe(201);
  });

  it('rejects non-creators, unauthenticated callers, a chosen tier and a bad length', async () => {
    const app = await build();
    const post = (headers: Row, payload?: Row) =>
      app.inject({ method: 'POST', url: '/api/v1/referral-codes', headers, payload });

    expect((await post({})).statusCode).toBe(401);
    expect((await post(as('fan'))).statusCode).toBe(403);
    expect((await post(as('admin'))).statusCode).toBe(403);
    expect((await post(as('creator'), { tierId: 'tier_gold' })).statusCode).toBe(400);
    expect((await post(as('creator'), { length: 7 })).statusCode).toBe(400);
    expect((await post(as('creator'), { length: 13 })).statusCode).toBe(400);
    expect(ctx.db.codes).toHaveLength(0);
  });
});

describe('GET /api/v1/referral-codes', () => {
  it("lists only the caller's own codes", async () => {
    const app = await build();
    await app.inject({ method: 'POST', url: '/api/v1/referral-codes', headers: as('creator') });
    await app.inject({ method: 'POST', url: '/api/v1/referral-codes', headers: as('creator2') });

    const res = await app.inject({ url: '/api/v1/referral-codes', headers: as('creator') });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.referralCodes.map((c: Row) => c.userId)).toEqual(['creator']);
  });

  it("forbids a creator from listing another creator's codes", async () => {
    const res = await (await build()).inject({ url: '/api/v1/referral-codes?userId=creator2', headers: as('creator') });
    expect(res.statusCode).toBe(403);
  });

  it("lets an admin inspect a creator's codes", async () => {
    const app = await build();
    await app.inject({ method: 'POST', url: '/api/v1/referral-codes', headers: as('creator2') });
    const res = await app.inject({ url: '/api/v1/referral-codes?userId=creator2', headers: as('admin') });
    expect(res.json().data.referralCodes).toHaveLength(1);
  });

  it('forbids fans', async () => {
    const res = await (await build()).inject({ url: '/api/v1/referral-codes', headers: as('fan') });
    expect(res.statusCode).toBe(403);
  });
});

describe('POST /api/v1/referral-codes/:id/lock', () => {
  async function createCode(app: any) {
    return (await app.inject({ method: 'POST', url: '/api/v1/referral-codes', headers: as('creator') })).json().data;
  }

  it('lets an admin lock a code with a reason', async () => {
    const app = await build();
    const code = await createCode(app);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/referral-codes/${code.id}/lock`,
      headers: as('admin'),
      payload: { reason: 'Self-referral fraud' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ isActive: false, lockReason: 'Self-referral fraud' });
    expect(res.json().data.lockedAt).not.toBeNull();
  });

  it('refuses non-admins, a missing reason, unknown codes and double locks', async () => {
    const app = await build();
    const code = await createCode(app);
    const lock = (user: string, payload: Row, id = code.id) =>
      app.inject({ method: 'POST', url: `/api/v1/referral-codes/${id}/lock`, headers: as(user), payload });

    expect((await lock('creator', { reason: 'mine' })).statusCode).toBe(403);
    expect((await lock('admin', {})).statusCode).toBe(400);
    expect((await lock('admin', { reason: 'x' }, 'missing')).statusCode).toBe(404);
    expect((await lock('admin', { reason: 'fraud' })).statusCode).toBe(200);
    expect((await lock('admin', { reason: 'again' })).statusCode).toBe(409);
    expect(ctx.db.codes[0].lockReason).toBe('fraud');
  });
});

describe('recordReferralCodeUse', () => {
  it('increments usageCount for an active code, case-insensitively', async () => {
    const app = await build();
    const code = (await app.inject({ method: 'POST', url: '/api/v1/referral-codes', headers: as('creator') })).json().data;

    expect(await recordReferralCodeUse(ctx.prisma, code.code.toLowerCase())).toBe(code.id);
    expect(await recordReferralCodeUse(ctx.prisma, code.code)).toBe(code.id);
    expect(ctx.db.codes[0].usageCount).toBe(2);
  });

  it('does not count uses of locked, unknown or malformed codes', async () => {
    const app = await build();
    const code = (await app.inject({ method: 'POST', url: '/api/v1/referral-codes', headers: as('creator') })).json().data;
    await app.inject({
      method: 'POST',
      url: `/api/v1/referral-codes/${code.id}/lock`,
      headers: as('admin'),
      payload: { reason: 'fraud' },
    });

    expect(await recordReferralCodeUse(ctx.prisma, code.code)).toBeNull();
    expect(await recordReferralCodeUse(ctx.prisma, 'ZZZZZZZZZZ')).toBeNull();
    expect(await recordReferralCodeUse(ctx.prisma, 'not a code!')).toBeNull();
    expect(ctx.db.codes[0].usageCount).toBe(0);
  });
});

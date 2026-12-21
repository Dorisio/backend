import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { developerRoutes } from './developers';
import { apiKeyUsageTracking } from '../lib/api-usage';
import { hashApiKey } from '../lib/api-keys';

type Row = Record<string, any>;

function pick(row: Row | undefined, select?: Row): Row | null {
  if (!row) return null;
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]));
}

function createPrisma() {
  const db = {
    users: [] as Row[],
    apiKeys: [] as Row[],
    usageEvents: [] as Row[],
    auditLogs: [] as Row[],
  };
  let seq = 0;

  const prisma: any = {
    user: {
      findUnique: async ({ where, select }: any) =>
        pick(db.users.find((u) => (where.id ? u.id === where.id : u.email === where.email)), select),
    },
    apiKey: {
      findUnique: async ({ where }: any) =>
        db.apiKeys.find((k) => (where.keyHash ? k.keyHash === where.keyHash : k.id === where.id)) ??
        null,
      findMany: async ({ where, orderBy, select }: any) => {
        let rows = db.apiKeys.filter((k) =>
          Object.entries(where).every(([field, value]) => {
            if (field === 'id') return k.id === value;
            return k[field] === value;
          })
        );
        if (orderBy?.createdAt === 'asc') {
          rows = [...rows].sort(
            (a, b) => a.createdAt.getTime() - b.createdAt.getTime()
          );
        }
        return rows.map((row) => pick(row, select)).filter(Boolean);
      },
      create: async ({ data, select }: any) => {
        const row = {
          id: `key_${++seq}`,
          revokedAt: null,
          expiresAt: null,
          lastUsedAt: null,
          createdAt: new Date(),
          permissions: [],
          ...data,
        };
        db.apiKeys.push(row);
        return pick(row, select);
      },
      update: async ({ where, data }: any) => {
        const row = db.apiKeys.find((k) => k.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    apiKeyUsageEvent: {
      create: async ({ data }: any) => {
        const row = { id: `evt_${++seq}`, ...data };
        db.usageEvents.push(row);
        return row;
      },
      findMany: async ({ where }: any) =>
        db.usageEvents
          .filter(
            (e) =>
              where.apiKeyId.in.includes(e.apiKeyId) &&
              e.createdAt >= where.createdAt.gte &&
              e.createdAt <= where.createdAt.lte
          )
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    },
    auditLog: {
      create: async ({ data }: any) => {
        db.auditLogs.push(data);
        return data;
      },
    },
    $transaction: async (fn: any) => fn(prisma),
  };

  return { db, prisma };
}

async function buildApp(prisma: any): Promise<FastifyInstance> {
  const app = Fastify();
  const tracking = apiKeyUsageTracking(prisma);
  app.addHook('onRequest', tracking.onRequest);
  app.addHook('onResponse', tracking.onResponse);
  await app.register(developerRoutes(prisma));
  await app.ready();
  return app;
}

const ACTOR = { 'x-user-id': 'user_seed' };

describe('developer routes', () => {
  let app: FastifyInstance;
  let ctx: ReturnType<typeof createPrisma>;

  beforeEach(async () => {
    ctx = createPrisma();
    ctx.db.users.push({
      id: 'user_seed',
      email: 'dev@example.com',
      role: 'fan',
      language: 'en',
    });
    app = await buildApp(ctx.prisma);
  });

  afterEach(async () => {
    await app.close();
  });

  describe('POST /api/v1/developers/keys', () => {
    it('creates a hashed key, returns the raw value once, and audits it', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/developers/keys',
        headers: ACTOR,
        payload: { name: 'Integration key', permissions: ['tips:read'] },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json().data;
      expect(body.key).toMatch(/^dk_/);
      expect(body.apiKey).toMatchObject({ name: 'Integration key', permissions: ['tips:read'] });
      expect(body.apiKey.keyHash).toBeUndefined();

      const stored = ctx.db.apiKeys[0];
      expect(stored.keyHash).toBe(hashApiKey(body.key));
      expect(stored.keyPrefix).toBe(body.apiKey.keyPrefix);
      expect(ctx.db.auditLogs[0]).toMatchObject({
        action: 'developer.api_key_created',
        userId: 'user_seed',
      });
    });

    it('rejects a missing name with a localized message', async () => {
      ctx.db.users[0].language = 'fr';
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/developers/keys',
        headers: ACTOR,
        payload: { permissions: ['tips:read'] },
      });
      ctx.db.users[0].language = 'en';
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toBe('Les données de la requête sont invalides');
      expect(res.json().error.details.issues[0].message).toBe('name est obligatoire');
      expect(ctx.db.apiKeys).toHaveLength(0);
    });
  });

  describe('usage tracking hooks', () => {
    it('records one event per authenticated API-key request', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/developers/keys',
        headers: ACTOR,
        payload: { name: 'Tracked key' },
      });
      const raw = created.json().data.key;
      const keyId = ctx.db.apiKeys[0].id;

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/developers/keys',
        headers: { ...ACTOR, 'x-api-key': raw },
      });
      expect(res.statusCode).toBe(200);

      expect(ctx.db.usageEvents).toHaveLength(1);
      expect(ctx.db.usageEvents[0]).toMatchObject({
        apiKeyId: keyId,
        success: true,
        statusCode: 200,
        method: 'GET',
      });
      expect(ctx.db.usageEvents[0].latencyMs).toBeGreaterThanOrEqual(0);
      expect(ctx.db.usageEvents[0].path).toContain('/api/v1/developers/keys');
      expect(ctx.db.apiKeys[0].lastUsedAt).toBeInstanceOf(Date);
    });

    it('does not attribute traffic from revoked or unknown keys', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/developers/keys',
        headers: ACTOR,
        payload: { name: 'Soon revoked' },
      });
      const raw = created.json().data.key;

      await app.inject({
        method: 'POST',
        url: `/api/v1/developers/keys/${ctx.db.apiKeys[0].id}/revoke`,
        headers: ACTOR,
      });
      expect(ctx.db.apiKeys[0].revokedAt).toBeInstanceOf(Date);

      const revoked = await app.inject({
        method: 'GET',
        url: '/api/v1/developers/keys',
        headers: { ...ACTOR, 'x-api-key': raw },
      });
      const unknown = await app.inject({
        method: 'GET',
        url: '/api/v1/developers/keys',
        headers: { ...ACTOR, 'x-api-key': 'dk_totally_unknown' },
      });
      expect(revoked.statusCode).toBe(200);
      expect(unknown.statusCode).toBe(200);
      expect(ctx.db.usageEvents).toHaveLength(0);
      expect(ctx.db.auditLogs).toContainEqual(
        expect.objectContaining({ action: 'developer.api_key_revoked' })
      );
    });
  });

  describe('GET /api/v1/developers/usage', () => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    beforeEach(() => {
      ctx.db.apiKeys.push({
        id: 'key_seed',
        userId: 'user_seed',
        name: 'Seeded integration',
        keyPrefix: 'dk_se',
        keyHash: 'deadbeef',
        permissions: [],
        revokedAt: null,
        expiresAt: null,
        lastUsedAt: null,
        createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
      });
      const at = (day: string, hour: number) =>
        new Date(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`);
      ctx.db.usageEvents.push(
        { apiKeyId: 'key_seed', success: true, statusCode: 200, latencyMs: 100, createdAt: at(yesterday, 1) },
        { apiKeyId: 'key_seed', success: false, statusCode: 404, latencyMs: 40, createdAt: at(yesterday, 2) },
        { apiKeyId: 'key_seed', success: false, statusCode: 500, latencyMs: 250, createdAt: at(today, 3) }
      );
    });

    it('returns totals, a daily series and a per-key breakdown', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/developers/usage?from=${yesterday}&to=${today}`,
        headers: ACTOR,
      });
      expect(res.statusCode).toBe(200);
      const report = res.json().data;
      expect(report.from).toBe(yesterday);
      expect(report.to).toBe(today);
      expect(report.totals).toMatchObject({
        calls: 3,
        errors: 2,
        errors4xx: 1,
        errors5xx: 1,
        avgLatencyMs: 130,
      });
      expect(report.series).toHaveLength(2);
      expect(report.series[0]).toMatchObject({ date: yesterday, calls: 2, errors: 1 });
      expect(report.series[1]).toMatchObject({ date: today, calls: 1, errors5xx: 1 });
      expect(report.perKey).toHaveLength(1);
      expect(report.perKey[0]).toMatchObject({ apiKeyId: 'key_seed', name: 'Seeded integration' });
    });

    it('filters by a key the caller owns', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/developers/usage?from=${yesterday}&to=${today}&keyId=key_seed`,
        headers: ACTOR,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.perKey).toHaveLength(1);

      const missing = await app.inject({
        method: 'GET',
        url: `/api/v1/developers/usage?from=${yesterday}&to=${today}&keyId=key_other`,
        headers: ACTOR,
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.message).toBe('API key not found');
    });

    it('rejects inverted ranges with a localized message', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/developers/usage?from=${today}&to=${yesterday}`,
        headers: ACTOR,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toBe(
        'from and to must be valid YYYY-MM-DD dates with from on or before to'
      );

      ctx.db.users[0].language = 'es';
      const localized = await app.inject({
        method: 'GET',
        url: `/api/v1/developers/usage?from=${today}&to=${yesterday}`,
        headers: ACTOR,
      });
      ctx.db.users[0].language = 'en';
      expect(localized.statusCode).toBe(400);
      expect(localized.json().error.message).toBe(
        'from y to deben ser fechas válidas YYYY-MM-DD y from debe ser anterior o igual a to'
      );
    });

    it('bounds the reportable window', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/developers/usage?from=2024-01-01&to=2026-12-21',
        headers: ACTOR,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toContain('cannot exceed 366 days');
    });

    it('requires authentication', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/developers/usage?from=${yesterday}&to=${today}`,
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('GET /api/v1/developers/usage/export', () => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    beforeEach(() => {
      ctx.db.apiKeys.push({
        id: 'key_seed',
        userId: 'user_seed',
        name: 'Billing export key',
        keyPrefix: 'dk_se',
        keyHash: 'deadbeef',
        permissions: [],
        revokedAt: null,
        expiresAt: null,
        lastUsedAt: null,
        createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
      });
      ctx.db.usageEvents.push({
        apiKeyId: 'key_seed',
        success: true,
        statusCode: 200,
        latencyMs: 120,
        createdAt: new Date(`${today}T12:00:00.000Z`),
      });
    });

    it('returns a CSV attachment with per-key daily rows and totals', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/developers/usage/export?from=${yesterday}&to=${today}`,
        headers: ACTOR,
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-disposition']).toContain(
        `api-usage_${yesterday}_${today}.csv`
      );
      const body = res.body;
      const lines = body.trimEnd().split('\n');
      expect(lines[0]).toBe(
        'apiKeyId,keyName,date,calls,errors,errors4xx,errors5xx,avgLatencyMs,p95LatencyMs'
      );
      // header + 1 key * (2 days + 1 TOTAL) + grand TOTAL
      expect(lines).toHaveLength(1 + 1 * (2 + 1) + 1);
      expect(lines.at(-1)).toMatch(/^,ALL_KEYS,TOTAL,1,0,0,0,120,120$/);
      expect(body).toContain(`key_seed,Billing export key,${today},1,0,0,0,120,120`);
    });
  });
});

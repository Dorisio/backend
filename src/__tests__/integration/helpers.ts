import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';

type Row = Record<string, any>;

export interface TestDb {
  users: Row[];
  sessions: Row[];
  blacklistedTokens: Row[];
  blacklistedRefreshTokens: Row[];
  verificationTokens: Row[];
  auditLogs: Row[];
  creators: Row[];
  freezes: Row[];
  wallets: Row[];
  assets: Row[];
  tips: Row[];
  referrals: Row[];
  webhooks: Row[];
  webhookEvents: Row[];
}

function pick(row: Row | undefined, select?: Row): Row | null {
  if (!row) return null;
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).map((key) => [key, row[key]]));
}

function uniqueViolation(target: string[] = []): Error {
  return Object.assign(new Error('unique constraint violated'), { code: 'P2002', meta: { target } });
}

function applyData(row: Row, data: Row): void {
  for (const [key, value] of Object.entries<any>(data)) {
    row[key] = value && typeof value === 'object' && 'increment' in value ? row[key] + value.increment : value;
  }
  row.updatedAt = new Date();
}

/**
 * In-memory Prisma stand-in covering the models used by the integration
 * suites (auth, tips, creators, webhooks, confirmation polling). Only the
 * query shapes the routes actually issue are implemented.
 */
export function createTestDb(): { db: TestDb; prisma: any } {
  const db: TestDb = {
    users: [],
    sessions: [],
    blacklistedTokens: [],
    blacklistedRefreshTokens: [],
    verificationTokens: [],
    auditLogs: [],
    creators: [],
    freezes: [],
    wallets: [],
    assets: [
      { id: 'asset_usdc', code: 'USDC', issuer: 'GISSUER', decimals: 7, enabled: true },
    ],
    tips: [],
    referrals: [],
    webhooks: [],
    webhookEvents: [],
  };
  let seq = 0;

  const prisma: any = {
    user: {
      findUnique: async ({ where, select }: any) => {
        const row = db.users.find((user) =>
          where.id !== undefined ? user.id === where.id : user.email === where.email
        );
        return pick(row, select);
      },
      create: async ({ data, select }: any) => {
        if (db.users.some((user) => user.email === data.email)) throw uniqueViolation(['email']);
        const row = { id: `user_${++seq}`, authVersion: 0, role: 'fan', createdAt: new Date(), ...data };
        db.users.push(row);
        return pick(row, select);
      },
      update: async ({ where, data, select }: any) => {
        const row = db.users.find((user) => user.id === where.id);
        if (!row) throw new Error(`user ${where.id} not found`);
        applyData(row, data);
        return pick(row, select);
      },
    },
    session: {
      create: async ({ data }: any) => {
        const row = { revokedAt: null, ...data };
        db.sessions.push(row);
        return row;
      },
      findUnique: async ({ where }: any) => pick(db.sessions.find((session) => session.id === where.id)),
      updateMany: async ({ where, data }: any) => {
        const rows = db.sessions.filter((session) =>
          Object.entries(where).every(([key, value]) => session[key] === value || (value === null && session[key] == null))
        );
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
    },
    blacklistedToken: {
      findUnique: async ({ where }: any) =>
        pick(db.blacklistedTokens.find((entry) => entry.token === where.token)),
      upsert: async ({ where, create, update }: any) => {
        const found = db.blacklistedTokens.find((entry) => entry.token === where.token);
        if (found) {
          Object.assign(found, update);
          return found;
        }
        const row = { ...create };
        db.blacklistedTokens.push(row);
        return row;
      },
    },
    blacklistedRefreshToken: {
      findUnique: async ({ where }: any) =>
        pick(db.blacklistedRefreshTokens.find((entry) => entry.jti === where.jti)),
      upsert: async ({ where, create, update }: any) => {
        const found = db.blacklistedRefreshTokens.find((entry) => entry.jti === where.jti);
        if (found) {
          Object.assign(found, update);
          return found;
        }
        const row = { ...create };
        db.blacklistedRefreshTokens.push(row);
        return row;
      },
    },
    verificationToken: {
      create: async ({ data }: any) => {
        db.verificationTokens.push(data);
        return data;
      },
    },
    auditLog: {
      create: async ({ data }: any) => {
        db.auditLogs.push(data);
        return data;
      },
    },
    creator: {
      findUnique: async ({ where, select }: any) => {
        const row = db.creators.find((creator) => {
          if (where.id !== undefined) return creator.id === where.id;
          if (where.userId !== undefined) return creator.userId === where.userId;
          return creator.username === where.username;
        });
        return pick(row, select);
      },
      create: async ({ data, select }: any) => {
        if (db.creators.some((creator) => creator.userId === data.userId)) {
          throw uniqueViolation(['userId']);
        }
        if (db.creators.some((creator) => creator.username === data.username)) {
          throw uniqueViolation(['username']);
        }
        const row = {
          id: `creator_${++seq}`,
          verified: false,
          isPublic: true,
          totalEarnings: 0,
          pendingBalance: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        db.creators.push(row);
        return pick(row, select);
      },
    },
    accountFreeze: {
      findFirst: async ({ where }: any) => {
        const now = where?.OR?.[1]?.expiresAt?.gt ?? new Date();
        return (
          db.freezes.find(
            (freeze) =>
              freeze.creatorId === where.creatorId &&
              !freeze.resolved &&
              (freeze.expiresAt === null || freeze.expiresAt > now)
          ) ?? null
        );
      },
    },
    wallet: {
      findFirst: async ({ where }: any) =>
        db.wallets.find((wallet) => wallet.userId === where.userId && wallet.verified === where.verified) ?? null,
    },
    stellarAsset: {
      findFirst: async ({ where }: any) =>
        db.assets.find((asset) => asset.code === where.code && asset.enabled === where.enabled) ?? null,
    },
    tip: {
      create: async ({ data, select }: any) => {
        if (data.idempotencyKey && db.tips.some((tip) => tip.idempotencyKey === data.idempotencyKey)) {
          throw uniqueViolation(['idempotencyKey']);
        }
        const row = { id: `tip_${++seq}`, version: 1, createdAt: new Date(), updatedAt: new Date(), ...data };
        db.tips.push(row);
        return pick(row, select);
      },
      findUnique: async ({ where, select }: any) => {
        const row =
          where.id !== undefined
            ? db.tips.find((tip) => tip.id === where.id)
            : db.tips.find((tip) => tip.idempotencyKey === where.idempotencyKey);
        return pick(row, select);
      },
      update: async ({ where, data, select }: any) => {
        const row = db.tips.find((tip) => tip.id === where.id);
        if (!row) throw new Error(`tip ${where.id} not found`);
        applyData(row, data);
        return pick(row, select);
      },
      updateMany: async ({ where, data }: any) => {
        const rows = db.tips.filter(
          (tip) =>
            tip.id === where.id &&
            tip.status === where.status &&
            (where.version === undefined || tip.version === where.version)
        );
        rows.forEach((row) => applyData(row, data));
        return { count: rows.length };
      },
      findMany: async ({ where }: any) =>
        db.tips.filter(
          (tip) =>
            tip.status === where.status &&
            (where.transactionHash?.not === null ? tip.transactionHash != null : true)
        ),
    },
    referral: {
      updateMany: async ({ where, data }: any) => {
        const rows = db.referrals.filter(
          (referral) => referral.refereeId === where.refereeId && referral.status === where.status
        );
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
    },
    webhook: {
      findUnique: async ({ where, select }: any) =>
        pick(db.webhooks.find((webhook) => webhook.id === where.id), select),
      create: async ({ data, select }: any) => {
        const row = { id: `wh_${++seq}`, createdAt: new Date(), ...data };
        db.webhooks.push(row);
        return pick(row, select);
      },
      findMany: async ({ where }: any) =>
        db.webhooks.filter(
          (webhook) =>
            webhook.creatorId === where.creatorId &&
            webhook.active === where.active &&
            webhook.events.includes(where.events.has)
        ),
    },
    webhookEvent: {
      create: async ({ data }: any) => {
        const row = { id: `event_${++seq}`, status: 'pending', createdAt: new Date(), ...data };
        db.webhookEvents.push(row);
        return row;
      },
      createMany: async ({ data }: any) => {
        for (const entry of data) {
          db.webhookEvents.push({ id: `event_${++seq}`, status: 'pending', createdAt: new Date(), ...entry });
        }
        return { count: data.length };
      },
    },
    $transaction: async (fn: any) => fn(prisma),
  };

  return { db, prisma };
}

/** Builds a Fastify app with the given route plugins, ready for inject(). */
export async function buildApp(...plugins: any[]): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  for (const plugin of plugins) await app.register(plugin);
  await app.ready();
  return app;
}

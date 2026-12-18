import Fastify from 'fastify';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { payoutRoutes } from './payouts';

function createPrisma() {
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;
  const users = [
    { id: 'user-1', role: 'creator' },
    { id: 'user-2', role: 'creator' },
  ];
  const creators = [
    { id: 'creator-1', userId: 'user-1', username: 'alice', verified: false },
    { id: 'creator-2', userId: 'user-2', username: 'bob', verified: true },
  ];
  const freezes: Array<{
    id: string;
    creatorId: string;
    reason: string;
    notes: string | null;
    expiresAt: Date | null;
    frozenBy: string;
    resolved: boolean;
  }> = [];
  const payouts: Array<{
    id: string;
    creatorId: string;
    amount: number;
    walletAddress: string;
    status: string;
    createdAt: Date;
    updatedAt: Date;
  }> = [];
  const statusLogs: Array<{
    id: string;
    payoutId: string;
    fromStatus: string | null;
    toStatus: string;
    reason: string | null;
    createdAt: Date;
  }> = [];

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => users.find((u) => u.id === where.id) ?? null,
    },
    creator: {
      findUnique: async ({ where }: any) =>
        creators.find((c) => c.userId === where.userId || c.id === where.id) ?? null,
    },
    accountFreeze: {
      findFirst: async ({ where }: any) =>
        freezes.find((f) => f.creatorId === where.creatorId && f.resolved === false) ?? null,
    },
    payout: {
      create: async ({ data }: any) => {
        const now = new Date();
        const payout = {
          id: nextId('payout'),
          creatorId: data.creatorId,
          amount: data.amount,
          walletAddress: data.walletAddress,
          status: data.status ?? 'pending',
          createdAt: now,
          updatedAt: now,
        };
        payouts.push(payout);
        return payout;
      },
      findMany: async ({ where, include, skip = 0, take = 20 }: any) => {
        const filtered = payouts
          .filter(
            (p) =>
              p.creatorId === where.creatorId &&
              (where.status === undefined || p.status === where.status)
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(skip, skip + take);

        if (include?.statusHistory) {
          return filtered.map((p) => ({
            ...p,
            statusHistory: statusLogs.filter((l) => l.payoutId === p.id),
          }));
        }
        return filtered;
      },
      count: async ({ where }: any) =>
        payouts.filter(
          (p) =>
            p.creatorId === where.creatorId &&
            (where.status === undefined || p.status === where.status)
        ).length,
    },
    payoutStatusLog: {
      create: async ({ data }: any) => {
        const log = {
          id: nextId('log'),
          payoutId: data.payoutId,
          fromStatus: data.fromStatus ?? null,
          toStatus: data.toStatus,
          reason: data.reason ?? null,
          createdAt: new Date(),
        };
        statusLogs.push(log);
        return log;
      },
    },
  };

  return { prisma, freezes, payouts, statusLogs };
}

describe('Payout request and history routes (#372)', () => {
  it('requests payout -> creates pending record -> returns history with status transitions', async () => {
    const { prisma, statusLogs } = createPrisma();
    const app = Fastify();
    await app.register(payoutRoutes(prisma, { minPayoutAmount: 50, verificationThreshold: 500 }));

    const walletAddress = Keypair.random().publicKey();

    // Request valid payout
    const reqRes = await app.inject({
      method: 'POST',
      url: '/api/v1/payouts/request',
      headers: { 'x-user-id': 'user-1' },
      payload: { amount: 100, walletAddress },
    });
    expect(reqRes.statusCode).toBe(201);
    const created = reqRes.json().data;
    expect(created.status).toBe('pending');
    expect(created.amount).toBe(100);

    // Simulate a status transition
    statusLogs.push({
      id: 'log-transition',
      payoutId: created.id,
      fromStatus: 'pending',
      toStatus: 'processing',
      reason: 'Picked up by worker',
      createdAt: new Date(),
    });

    // View payout history
    const histRes = await app.inject({
      method: 'GET',
      url: '/api/v1/payouts/history',
      headers: { 'x-user-id': 'user-1' },
    });
    expect(histRes.statusCode).toBe(200);
    const { payouts, pagination } = histRes.json().data;
    expect(payouts).toHaveLength(1);
    expect(payouts[0].statusHistory).toHaveLength(2);
    expect(payouts[0].statusHistory[0].toStatus).toBe('pending');
    expect(payouts[0].statusHistory[1].toStatus).toBe('processing');
    expect(pagination.total).toBe(1);
  });

  it('enforces minimum payout amount, freeze check, and verification threshold', async () => {
    const { prisma, freezes } = createPrisma();
    const app = Fastify();
    await app.register(payoutRoutes(prisma, { minPayoutAmount: 50, verificationThreshold: 500 }));

    const walletAddress = Keypair.random().publicKey();

    // Below minimum ($50)
    const belowMin = await app.inject({
      method: 'POST',
      url: '/api/v1/payouts/request',
      headers: { 'x-user-id': 'user-1' },
      payload: { amount: 25, walletAddress },
    });
    expect(belowMin.statusCode).toBe(400);

    // Above verification threshold for unverified creator
    const unverifiedHigh = await app.inject({
      method: 'POST',
      url: '/api/v1/payouts/request',
      headers: { 'x-user-id': 'user-1' },
      payload: { amount: 1000, walletAddress },
    });
    expect(unverifiedHigh.statusCode).toBe(403);

    // Above verification threshold for verified creator succeeds
    const verifiedHigh = await app.inject({
      method: 'POST',
      url: '/api/v1/payouts/request',
      headers: { 'x-user-id': 'user-2' },
      payload: { amount: 1000, walletAddress },
    });
    expect(verifiedHigh.statusCode).toBe(201);

    // Frozen creator rejected
    freezes.push({
      id: 'freeze-1',
      creatorId: 'creator-2',
      reason: 'Compliance hold',
      notes: null,
      expiresAt: null,
      frozenBy: 'admin-1',
      resolved: false,
    });
    const frozenRes = await app.inject({
      method: 'POST',
      url: '/api/v1/payouts/request',
      headers: { 'x-user-id': 'user-2' },
      payload: { amount: 100, walletAddress },
    });
    expect(frozenRes.statusCode).toBe(403);
  });
});

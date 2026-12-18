import Fastify from 'fastify';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { walletRoutes } from './wallets';

interface MockWallet {
  id: string;
  userId: string;
  publicKey: string;
  name: string | null;
  verified: boolean;
  createdAt: Date;
  updatedAt: Date;
}

function createPrisma() {
  let seq = 0;
  const nextId = () => `w-${++seq}`;
  const users = [
    { id: 'user-1', role: 'fan' },
    { id: 'user-2', role: 'fan' },
  ];
  const wallets: MockWallet[] = [];
  const tips: Array<{ id: string; fromUserId: string; status: string }> = [];

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => users.find((u) => u.id === where.id) ?? null,
    },
    wallet: {
      findUnique: async ({ where }: any) =>
        wallets.find((w) => (where.id && w.id === where.id) || (where.publicKey && w.publicKey === where.publicKey)) ??
        null,
      findMany: async ({ where }: any) =>
        wallets.filter(
          (w) =>
            w.userId === where.userId &&
            (where.verified === undefined || w.verified === where.verified)
        ),
      create: async ({ data }: any) => {
        const now = new Date();
        const wallet: MockWallet = {
          id: nextId(),
          userId: data.userId,
          publicKey: data.publicKey,
          name: data.name ?? null,
          verified: data.verified ?? false,
          createdAt: now,
          updatedAt: now,
        };
        wallets.push(wallet);
        return wallet;
      },
      update: async ({ where, data }: any) => {
        const wallet = wallets.find((w) => w.id === where.id)!;
        Object.assign(wallet, data, { updatedAt: new Date() });
        return wallet;
      },
      delete: async ({ where }: any) => {
        const idx = wallets.findIndex((w) => w.id === where.id);
        const [removed] = wallets.splice(idx, 1);
        return removed;
      },
    },
    tip: {
      count: async ({ where }: any) =>
        tips.filter(
          (t) =>
            t.fromUserId === where.fromUserId &&
            (where.status?.in ? where.status.in.includes(t.status) : true)
        ).length,
    },
  };

  return { prisma, wallets, tips };
}

describe('Wallet verification and management routes (#370, #371)', () => {
  it('completes nonce -> sign -> verify flow and enforces one-time use', async () => {
    const { prisma } = createPrisma();
    const app = Fastify();
    await app.register(walletRoutes(prisma));

    const keypair = Keypair.random();
    const publicKey = keypair.publicKey();

    const nonceRes = await app.inject({
      method: 'GET',
      url: `/api/v1/wallet/nonce?publicKey=${encodeURIComponent(publicKey)}`,
      headers: { 'x-user-id': 'user-1' },
    });
    expect(nonceRes.statusCode).toBe(200);
    const { nonce } = nonceRes.json().data;
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);

    const signature = keypair.sign(Buffer.from(nonce, 'utf8')).toString('base64');

    const verifyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/wallet/verify',
      headers: { 'x-user-id': 'user-1' },
      payload: { publicKey, signature },
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json().data.verified).toBe(true);
    expect(verifyRes.json().data.wallet.verified).toBe(true);

    // Replaying the same nonce must fail (one-time use)
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/wallet/verify',
      headers: { 'x-user-id': 'user-1' },
      payload: { publicKey, signature },
    });
    expect(replayRes.statusCode).toBe(400);
  });

  it('rejects expired nonces', async () => {
    const { prisma } = createPrisma();
    let currentTime = new Date('2026-01-01T00:00:00.000Z');
    const app = Fastify();
    await app.register(walletRoutes(prisma, { now: () => currentTime, nonceExpirySeconds: 600 }));

    const keypair = Keypair.random();
    const publicKey = keypair.publicKey();

    const nonceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/wallet/nonce',
      headers: { 'x-user-id': 'user-1' },
      payload: { publicKey },
    });
    const { nonce } = nonceRes.json().data;

    // Advance past 10-minute expiry
    currentTime = new Date('2026-01-01T00:10:01.000Z');
    const signature = keypair.sign(Buffer.from(nonce, 'utf8')).toString('base64');

    const verifyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/wallet/verify',
      headers: { 'x-user-id': 'user-1' },
      payload: { publicKey, signature },
    });
    expect(verifyRes.statusCode).toBe(400);
  });

  it('adds wallet -> verifies -> lists wallets -> enforces ownership and pending tips on delete', async () => {
    const { prisma, tips } = createPrisma();
    const app = Fastify();
    await app.register(walletRoutes(prisma));

    const keypair = Keypair.random();
    const publicKey = keypair.publicKey();

    // Add wallet (initiates verification)
    const addRes = await app.inject({
      method: 'POST',
      url: '/api/v1/wallets',
      headers: { 'x-user-id': 'user-1' },
      payload: { publicKey, name: 'Primary Stellar' },
    });
    expect(addRes.statusCode).toBe(201);
    const { wallet, verification } = addRes.json().data;
    expect(wallet.verified).toBe(false);
    expect(verification.nonce).toMatch(/^[0-9a-f]{64}$/);

    // Verify wallet
    const signature = keypair.sign(Buffer.from(verification.nonce, 'utf8')).toString('base64');
    const verifyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/wallet/verify',
      headers: { 'x-user-id': 'user-1' },
      payload: { publicKey, signature },
    });
    expect(verifyRes.statusCode).toBe(200);

    // List wallets and check verified status
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/wallets',
      headers: { 'x-user-id': 'user-1' },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data.wallets).toHaveLength(1);
    expect(listRes.json().data.wallets[0].verified).toBe(true);

    // Another user cannot delete this wallet
    const forbiddenDel = await app.inject({
      method: 'DELETE',
      url: `/api/v1/wallets/${wallet.id}`,
      headers: { 'x-user-id': 'user-2' },
    });
    expect(forbiddenDel.statusCode).toBe(403);

    // Cannot delete wallet while tips are pending
    tips.push({ id: 'tip-1', fromUserId: 'user-1', status: 'pending' });
    const blockedDel = await app.inject({
      method: 'DELETE',
      url: `/api/v1/wallets/${wallet.id}`,
      headers: { 'x-user-id': 'user-1' },
    });
    expect(blockedDel.statusCode).toBe(409);

    // Clear pending tip and delete
    tips.length = 0;
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/wallets/${wallet.id}`,
      headers: { 'x-user-id': 'user-1' },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().data.deleted).toBe(true);
  });
});

import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { graphqlRoutes } from './index';

describe('GraphQL API Layer (#375)', () => {
  const now = new Date('2026-01-15T12:00:00.000Z');

  function makePrisma() {
    const users = [
      {
        id: 'user_1',
        email: 'alice@example.com',
        name: 'Alice',
        bio: 'Supporter',
        avatar: null,
        role: 'fan',
        verified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'admin_1',
        email: 'admin@example.com',
        name: 'Admin',
        bio: null,
        avatar: null,
        role: 'admin',
        verified: true,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const creators = [
      {
        id: 'creator_1',
        userId: 'user_1',
        username: 'alice_creates',
        displayName: 'Alice Creates',
        bio: 'Digital artist',
        avatar: null,
        verified: true,
        isPublic: true,
        totalEarnings: 250.5,
        pendingBalance: 45,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const tips = [
      {
        id: 'tip_1',
        fromUserId: 'user_1',
        creatorId: 'creator_1',
        amount: 25,
        assetCode: 'USDC',
        assetIssuer: null,
        message: 'Great work!',
        status: 'confirmed',
        transactionHash: 'tx_abc',
        moderationState: 'visible',
        createdAt: now,
        updatedAt: now,
        creator: { userId: 'user_1' },
      },
    ];

    const payouts = [
      {
        id: 'payout_1',
        creatorId: 'creator_1',
        amount: 100,
        status: 'completed',
        transactionHash: 'tx_payout_1',
        walletAddress: 'GABC123',
        errorMessage: null,
        retryCount: 0,
        createdAt: now,
        updatedAt: now,
        creator: { userId: 'user_1' },
      },
    ];

    const wallets = [
      {
        id: 'wallet_1',
        userId: 'user_1',
        publicKey: 'GABC123',
        name: 'Primary',
        verified: true,
        createdAt: now,
        updatedAt: now,
      },
    ];

    return {
      user: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          return users.find((u) => u.id === where.id) ?? null;
        }),
      },
      creator: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where.id) return creators.find((c) => c.id === where.id) ?? null;
          if (where.username) return creators.find((c) => c.username === where.username) ?? null;
          if (where.userId) return creators.find((c) => c.userId === where.userId) ?? null;
          return null;
        }),
        findMany: vi.fn().mockResolvedValue(creators),
      },
      tip: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          return tips.find((t) => t.id === where.id) ?? null;
        }),
        findMany: vi.fn().mockResolvedValue(tips),
      },
      payout: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          return payouts.find((p) => p.id === where.id) ?? null;
        }),
        findMany: vi.fn().mockResolvedValue(payouts),
      },
      wallet: {
        findMany: vi.fn().mockResolvedValue(wallets),
      },
    };
  }

  it('serves GraphQL queries over POST and GET /graphql for core types', async () => {
    const app = Fastify();
    await app.register(graphqlRoutes(makePrisma() as any));
    await app.ready();

    const postRes = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: { 'x-user-id': 'user_1' },
      payload: {
        query: `
          query {
            me {
              id
              email
              wallets { id publicKey }
            }
            creators(limit: 5) {
              id
              username
              tips(limit: 5) { id amount assetCode }
            }
            payouts(limit: 5) {
              id
              amount
              status
            }
          }
        `,
      },
    });

    expect(postRes.statusCode).toBe(200);
    const body = postRes.json();
    expect(body.errors).toBeUndefined();
    expect(body.data.me.id).toBe('user_1');
    expect(body.data.me.wallets).toHaveLength(1);
    expect(body.data.creators[0].username).toBe('alice_creates');
    expect(body.data.creators[0].tips[0].amount).toBe(25);
    expect(body.data.payouts[0].status).toBe('completed');

    const getRes = await app.inject({
      method: 'GET',
      url: `/graphql?query=${encodeURIComponent('{ creators(limit: 1) { id username } }')}`,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().data.creators[0].username).toBe('alice_creates');

    await app.close();
  });

  it('enforces authentication and authorization on protected queries', async () => {
    const app = Fastify();
    await app.register(graphqlRoutes(makePrisma() as any));
    await app.ready();

    const unauth = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: { query: '{ me { id } }' },
    });
    const unauthBody = unauth.json();
    expect(unauthBody.errors).toBeDefined();
    expect(unauthBody.errors[0].extensions.code).toBe('UNAUTHORIZED');

    const forbidden = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: { 'x-user-id': 'user_1' },
      payload: { query: '{ user(id: "admin_1") { id email } }' },
    });
    const forbiddenBody = forbidden.json();
    expect(forbiddenBody.errors).toBeDefined();
    expect(forbiddenBody.errors[0].extensions.code).toBe('FORBIDDEN');

    await app.close();
  });

  it('enforces depth limits on deeply nested queries', async () => {
    const app = Fastify();
    await app.register(graphqlRoutes(makePrisma() as any, { maxDepth: 3 }));
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: { 'x-user-id': 'user_1' },
      payload: {
        query: `
          query {
            creators(limit: 1) {
              tips(limit: 1) {
                creator {
                  tips(limit: 1) {
                    id
                  }
                }
              }
            }
          }
        `,
      },
    });

    const body = res.json();
    expect(body.errors).toBeDefined();
    expect(body.errors[0].message).toMatch(/depth/i);

    await app.close();
  });

  it('enforces complexity limits on expensive queries', async () => {
    const app = Fastify();
    await app.register(graphqlRoutes(makePrisma() as any, { maxComplexity: 50 }));
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: { 'x-user-id': 'user_1' },
      payload: {
        query: `
          query {
            creators(limit: 50) {
              id
              username
              tips(limit: 50) {
                id
                amount
              }
            }
          }
        `,
      },
    });

    const body = res.json();
    expect(body.errors).toBeDefined();
    expect(body.errors[0].extensions.code).toBe('GRAPHQL_COMPLEXITY_EXCEEDED');

    await app.close();
  });
});

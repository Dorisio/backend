import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { creatorRegistrationRoutes } from './creators-register';
import { creatorProfileRoutes } from './creator-operations';

type Row = Record<string, any>;

function createPrisma() {
  const db = {
    users: [
      { id: 'user_1', role: 'fan' },
      { id: 'user_2', role: 'fan' },
    ] as Row[],
    creators: [] as Row[],
    auditLogs: [] as Row[],
  };
  let seq = 0;

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => db.users.find((u) => u.id === where.id) ?? null,
    },
    creator: {
      findUnique: async ({ where }: any) => {
        const [key, value] = Object.entries(where)[0];
        return db.creators.find((c) => c[key] === value) ?? null;
      },
      create: async ({ data }: any) => {
        if (db.creators.some((c) => c.username === data.username)) {
          throw Object.assign(new Error('unique'), {
            code: 'P2002',
            meta: { target: ['username'] },
          });
        }
        if (db.creators.some((c) => c.userId === data.userId)) {
          throw Object.assign(new Error('unique'), { code: 'P2002', meta: { target: ['userId'] } });
        }
        const now = new Date();
        const row = {
          id: `creator_${++seq}`,
          avatar: null,
          verifiedAt: null,
          totalEarnings: 0,
          pendingBalance: 0,
          createdAt: now,
          updatedAt: now,
          ...data,
        };
        db.creators.push(row);
        return row;
      },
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

async function buildApp(prisma: any) {
  const app = Fastify();
  await app.register(creatorRegistrationRoutes(prisma));
  await app.register(creatorProfileRoutes(prisma));
  await app.ready();
  return app;
}

function register(app: any, userId: string | null, payload: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/creators',
    headers: userId ? { 'x-user-id': userId } : {},
    payload,
  });
}

describe('POST /api/v1/creators', () => {
  it('requires authentication', async () => {
    const { prisma } = createPrisma();
    const app = await buildApp(prisma);

    const res = await register(app, null, { username: 'alice' });

    expect(res.statusCode).toBe(401);
  });

  it('registers a creator, enforces a unique username and serves the public profile', async () => {
    const { db, prisma } = createPrisma();
    const app = await buildApp(prisma);

    const created = await register(app, 'user_1', {
      username: 'alice_01',
      displayName: 'Alice',
      bio: 'I make music',
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().data).toMatchObject({
      userId: 'user_1',
      username: 'alice_01',
      displayName: 'Alice',
      bio: 'I make music',
      verified: false,
      isPublic: true,
      earnings: { totalEarnings: 0, pendingBalance: 0 },
    });
    expect(db.creators[0]).toMatchObject({ verified: false, isPublic: true });
    expect(db.auditLogs).toEqual([
      expect.objectContaining({
        userId: 'user_1',
        action: 'creator.registered',
        resource: 'creator',
        resourceId: db.creators[0].id,
      }),
    ]);

    const duplicate = await register(app, 'user_2', { username: 'alice_01' });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.message).toBe('Username is already taken');

    const profile = await app.inject({ method: 'GET', url: '/api/v1/creators/alice_01' });
    expect(profile.statusCode).toBe(200);
    expect(profile.json().data).toMatchObject({ username: 'alice_01', userId: 'user_1' });
  });

  it('allows a user only one creator record', async () => {
    const { db, prisma } = createPrisma();
    const app = await buildApp(prisma);

    expect((await register(app, 'user_1', { username: 'first' })).statusCode).toBe(201);
    const second = await register(app, 'user_1', { username: 'second' });

    expect(second.statusCode).toBe(409);
    expect(second.json().error.message).toBe('User is already registered as a creator');
    expect(db.creators).toHaveLength(1);
  });

  it('maps a concurrent unique violation to 409', async () => {
    const { db, prisma } = createPrisma();
    const app = await buildApp(prisma);
    const findUnique = prisma.creator.findUnique;
    prisma.creator.findUnique = async () => null;
    db.creators.push({ id: 'creator_x', userId: 'user_2', username: 'taken' });

    const res = await register(app, 'user_1', { username: 'taken' });

    prisma.creator.findUnique = findUnique;
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe('Username is already taken');
  });

  it.each([
    ['too short', { username: 'ab' }],
    ['too long', { username: 'a'.repeat(31) }],
    ['with a dash', { username: 'bad-name' }],
    ['with a space', { username: 'bad name' }],
    ['missing', { displayName: 'No Username' }],
    ['with unknown fields', { username: 'valid_name', verified: true }],
  ])('rejects a username %s', async (_label, payload) => {
    const { db, prisma } = createPrisma();
    const app = await buildApp(prisma);

    const res = await register(app, 'user_1', payload);

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(db.creators).toHaveLength(0);
  });

  it('accepts 3 and 30 character usernames with mixed case', async () => {
    const { prisma } = createPrisma();
    const app = await buildApp(prisma);

    expect((await register(app, 'user_1', { username: 'A_b' })).statusCode).toBe(201);
    expect((await register(app, 'user_2', { username: 'Z'.repeat(30) })).statusCode).toBe(201);
  });
});

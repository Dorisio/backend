import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { meRoutes } from './me';

type Row = Record<string, any>;

function createPrisma() {
  const db = {
    users: [
      {
        id: 'user_1',
        email: 'fan@example.com',
        password: 'hash',
        role: 'fan',
        name: 'Old Name',
        bio: null,
        avatar: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ] as Row[],
    auditLogs: [] as Row[],
  };

  const pick = (row: Row, select?: Row) =>
    select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : row;

  const prisma: any = {
    user: {
      findUnique: async ({ where, select }: any) => {
        const row = db.users.find((u) => u.id === where.id);
        return row ? pick(row, select) : null;
      },
      update: async ({ where, data, select }: any) => {
        const row = db.users.find((u) => u.id === where.id)!;
        Object.assign(row, data);
        return pick(row, select);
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
  await app.register(meRoutes(prisma));
  await app.ready();
  return app;
}

const auth = { 'x-user-id': 'user_1' };

describe('GET/PATCH /api/v1/me', () => {
  it('requires authentication', async () => {
    const { prisma } = createPrisma();
    const app = await buildApp(prisma);

    expect((await app.inject({ method: 'GET', url: '/api/v1/me' })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'PATCH', url: '/api/v1/me', payload: { name: 'x' } })).statusCode
    ).toBe(401);
  });

  it('returns only public profile fields', async () => {
    const { prisma } = createPrisma();
    const app = await buildApp(prisma);

    const res = await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth });

    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(Object.keys(data).sort()).toEqual(['avatar', 'bio', 'createdAt', 'email', 'id', 'name']);
    expect(data).toMatchObject({ id: 'user_1', email: 'fan@example.com', name: 'Old Name' });
    expect(data.password).toBeUndefined();
  });

  it('gets the profile, updates it, records an audit entry and returns the change', async () => {
    const { db, prisma } = createPrisma();
    const app = await buildApp(prisma);

    const before = await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth });
    expect(before.json().data.name).toBe('Old Name');

    const update = await app.inject({
      method: 'PATCH',
      url: '/api/v1/me',
      headers: auth,
      payload: {
        name: '  New Name 2 ',
        bio: 'Hello there',
        avatar: 'https://cdn.example.com/a.png',
      },
    });
    expect(update.statusCode).toBe(200);
    expect(update.json().data).toMatchObject({
      name: 'New Name 2',
      bio: 'Hello there',
      avatar: 'https://cdn.example.com/a.png',
    });

    const after = await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth });
    expect(after.json().data).toMatchObject({
      name: 'New Name 2',
      bio: 'Hello there',
      avatar: 'https://cdn.example.com/a.png',
    });

    expect(db.auditLogs).toHaveLength(1);
    expect(db.auditLogs[0]).toMatchObject({
      userId: 'user_1',
      action: 'user.profile_updated',
      resource: 'user',
      resourceId: 'user_1',
      changes: { name: 'New Name 2', bio: 'Hello there', avatar: 'https://cdn.example.com/a.png' },
    });
  });

  it('clears bio and avatar with null or an empty bio', async () => {
    const { db, prisma } = createPrisma();
    db.users[0].bio = 'old';
    db.users[0].avatar = 'https://cdn.example.com/old.png';
    const app = await buildApp(prisma);

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/me',
      headers: auth,
      payload: { bio: '', avatar: null },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ bio: null, avatar: null });
  });

  it.each([
    ['empty body', {}],
    ['name over 100 chars', { name: 'a'.repeat(101) }],
    ['name with special characters', { name: 'Robert<script>' }],
    ['blank name', { name: '   ' }],
    ['bio over 500 chars', { bio: 'b'.repeat(501) }],
    ['avatar that is not a URL', { avatar: 'not a url' }],
    ['unknown field', { email: 'other@example.com' }],
  ])('rejects %s', async (_label, payload) => {
    const { db, prisma } = createPrisma();
    const app = await buildApp(prisma);

    const res = await app.inject({ method: 'PATCH', url: '/api/v1/me', headers: auth, payload });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(db.auditLogs).toHaveLength(0);
    expect(db.users[0].name).toBe('Old Name');
  });

  it('accepts a 100 character name and a 500 character bio', async () => {
    const { prisma } = createPrisma();
    const app = await buildApp(prisma);

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/me',
      headers: auth,
      payload: { name: 'a'.repeat(100), bio: 'b'.repeat(500) },
    });

    expect(res.statusCode).toBe(200);
  });
});

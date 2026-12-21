import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { creatorRegistrationRoutes } from '../../routes/creators-register';
import { buildApp, createTestDb } from './helpers';

describe('integration: creator registration', () => {
  let app: any;
  let ctx: ReturnType<typeof createTestDb>;

  beforeEach(async () => {
    ctx = createTestDb();
    ctx.db.users.push({ id: 'fan_1', email: 'fan@example.com', role: 'fan', authVersion: 0 });
    app = await buildApp(creatorRegistrationRoutes(ctx.prisma));
  });

  afterEach(async () => {
    await app.close();
  });

  const register = (payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/creators',
      headers: { 'x-user-id': 'fan_1', ...headers },
      payload,
    });

  it('registers the caller as a creator and records an audit entry', async () => {
    const res = await register({ username: 'ada_creates', displayName: 'Ada', bio: 'art' });

    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({
      userId: 'fan_1',
      username: 'ada_creates',
      displayName: 'Ada',
      verified: false,
      earnings: { totalEarnings: 0, pendingBalance: 0 },
    });

    expect(ctx.db.creators).toHaveLength(1);
    expect(ctx.db.creators[0]).toMatchObject({ userId: 'fan_1', isPublic: true });
    expect(ctx.db.auditLogs[0]).toMatchObject({ action: 'creator.registered', userId: 'fan_1' });
  });

  it('rejects duplicate usernames and double registration', async () => {
    expect((await register({ username: 'ada_creates' })).statusCode).toBe(201);

    const sameUser = await register({ username: 'different_name' });
    expect(sameUser.statusCode).toBe(409);

    ctx.db.users.push({ id: 'fan_2', email: 'fan2@example.com', role: 'fan', authVersion: 0 });
    const takenName = await register({ username: 'ada_creates' }, { 'x-user-id': 'fan_2' });
    expect(takenName.statusCode).toBe(409);
    expect(ctx.db.creators).toHaveLength(1);
  });

  it('rejects invalid usernames', async () => {
    const res = await register({ username: 'x' });
    expect(res.statusCode).toBe(400);
    expect(ctx.db.creators).toHaveLength(0);
  });

  it('requires an authenticated caller', async () => {
    const res = await register({ username: 'ada_creates' }, { 'x-user-id': '' });
    expect(res.statusCode).toBe(401);
    expect(ctx.db.creators).toHaveLength(0);
  });
});

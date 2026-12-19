import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, beforeEach } from 'vitest';
import { calculatePayoutSplits, canManageRole, teamRoutes } from './teams';

type Team = {
  id: string;
  name: string;
  slug: string;
  payoutMode: 'team' | 'split';
};
type Member = {
  id: string;
  teamId: string;
  creatorId: string;
  role: 'owner' | 'admin' | 'member';
  status: 'active' | 'removed';
  removedAt?: Date | null;
  removedById?: string | null;
};

function createPrisma() {
  // IDs must be well-formed resource identifiers (UUID/cuid) so they pass the
  // path-parameter validation middleware exercised by these tests.
  const id = () => randomUUID();
  const teams: Team[] = [];
  const members: Member[] = [];
  const splits: Array<{
    id: string;
    teamId: string;
    memberId: string;
    shareBps: number;
    enabled: boolean;
  }> = [];
  const audits: Array<{
    id: string;
    teamId: string;
    action: string;
    actorId?: string;
    metadata?: unknown;
  }> = [];

  const prisma: any = {
    creatorTeam: {
      findUnique: async ({ where }: any) =>
        teams.find((team) => team.id === where.id || team.slug === where.slug) ?? null,
      create: async ({ data }: any) => {
        const team = { id: id(), payoutMode: 'team', ...data } as Team;
        teams.push(team);
        return team;
      },
    },
    creatorTeamMember: {
      findMany: async ({ where }: any) =>
        members.filter((member) => member.teamId === where.teamId),
      create: async ({ data }: any) => {
        const member = { id: id(), status: 'active', ...data } as Member;
        members.push(member);
        return member;
      },
      update: async ({ where, data }: any) => {
        const member = members.find((entry) => entry.id === where.id)!;
        Object.assign(member, data);
        return member;
      },
    },
    teamRevenueSplit: {
      findMany: async ({ where }: any) => splits.filter((split) => split.teamId === where.teamId),
      upsert: async ({ where, create, update }: any) => {
        const found = splits.find(
          (split) =>
            split.teamId === where.teamId_memberId.teamId &&
            split.memberId === where.teamId_memberId.memberId
        );
        if (found) {
          Object.assign(found, update);
          return found;
        }
        const split = { id: id(), enabled: true, ...create };
        splits.push(split);
        return split;
      },
    },
    teamAuditLog: {
      create: async ({ data }: any) => {
        const audit = { id: id(), ...data };
        audits.push(audit);
        return audit;
      },
      findMany: async ({ where, orderBy }: any) => {
        const rows = audits.filter((audit) => audit.teamId === where.teamId);
        return orderBy?.createdAt === 'desc' ? [...rows].reverse() : rows;
      },
    },
  };

  return { prisma, teams, members, splits, audits };
}

async function app(prisma: any) {
  const instance = Fastify();
  await instance.register(teamRoutes(prisma));
  return instance;
}

describe('Creator team management (issue #352)', () => {
  let store: ReturnType<typeof createPrisma>;

  beforeEach(() => {
    store = createPrisma();
  });

  it('creates a team with an active owner and audits the creation', async () => {
    const instance = await app(store.prisma);
    const response = await instance.inject({
      method: 'POST',
      url: '/api/v1/teams',
      payload: { name: 'Studio', slug: 'studio', ownerCreatorId: 'creator-owner' },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().owner).toMatchObject({
      creatorId: 'creator-owner',
      role: 'owner',
      status: 'active',
    });
    expect(store.audits.map((audit) => audit.action)).toContain('team.created');
  });

  it('adds members by role, enforces the hierarchy and keeps removed members in history', async () => {
    const instance = await app(store.prisma);
    const created = await instance.inject({
      method: 'POST',
      url: '/api/v1/teams',
      payload: { name: 'Studio', slug: 'studio', ownerCreatorId: 'creator-owner' },
    });
    const { id: teamId } = created.json().team;

    const admin = await instance.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members`,
      payload: {
        creatorId: 'creator-admin',
        role: 'admin',
        actorCreatorId: 'creator-owner',
        shareBps: 7000,
      },
    });
    expect(admin.statusCode).toBe(201);
    expect(admin.json().member).toMatchObject({ role: 'admin', status: 'active' });

    const member = await instance.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members`,
      payload: {
        creatorId: 'creator-member',
        role: 'member',
        actorCreatorId: 'creator-admin',
        shareBps: 3000,
      },
    });
    expect(member.statusCode).toBe(201);

    const denied = await instance.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members`,
      payload: { creatorId: 'creator-new-admin', role: 'admin', actorCreatorId: 'creator-member' },
    });
    expect(denied.statusCode).toBe(403);

    const removed = await instance.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${teamId}/members/${admin.json().member.id}`,
      payload: { actorCreatorId: 'creator-owner', status: 'removed' },
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().member).toMatchObject({ status: 'removed' });
    expect(removed.json().member.removedAt).toBeTruthy();
    expect(store.members).toHaveLength(3);

    const auditActions = store.audits.map((audit) => audit.action);
    expect(auditActions).toEqual(expect.arrayContaining(['member.added', 'member.removed']));
    expect(
      (await instance.inject({ url: `/api/v1/teams/${teamId}/audit` })).json().data
    ).toHaveLength(4);
  });

  it('calculates collective and individual payout splits', async () => {
    expect(canManageRole('owner', 'admin')).toBe(true);
    expect(canManageRole('admin', 'owner')).toBe(false);
    expect(canManageRole('admin', 'member')).toBe(true);

    expect(calculatePayoutSplits('team', 100)).toEqual({
      mode: 'team',
      total: 100,
      payouts: [],
    });

    const split = calculatePayoutSplits('split', 10, [
      { creatorId: 'a', shareBps: 5000 },
      { creatorId: 'b', shareBps: 5000 },
    ]);
    expect(split.payouts).toEqual([
      { creatorId: 'a', amount: 5 },
      { creatorId: 'b', amount: 5 },
    ]);
    expect(split.total).toBe(10);
  });

  it('rejects malformed team and member IDs with 400 before the handler runs', async () => {
    const instance = await app(store.prisma);

    const badTeam = await instance.inject({ url: '/api/v1/teams/not-a-uuid/members' });
    expect(badTeam.statusCode).toBe(400);
    expect(badTeam.json()).toMatchObject({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Invalid id format' },
    });

    const badMember = await instance.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${randomUUID()}/members/not-a-uuid`,
      payload: { actorCreatorId: 'creator-owner', status: 'removed' },
    });
    expect(badMember.statusCode).toBe(400);
    expect(badMember.json().error.details.issues[0].path).toBe('memberId');

    const badAudit = await instance.inject({
      url: '/api/v1/teams/c%3Cscript%3Ealert(1)%3C%2Fscript%3E/audit',
    });
    expect(badAudit.statusCode).toBe(400);
  });

  it('still returns 404 for well-formed unknown team IDs', async () => {
    const instance = await app(store.prisma);
    const res = await instance.inject({ url: `/api/v1/teams/${randomUUID()}/members` });
    expect(res.statusCode).toBe(404);
  });
});

import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import {
  extractRequestContext,
  logSecurityEvent,
  SecurityEventTypes,
} from '../lib/security-events';

type TeamRole = 'owner' | 'admin' | 'member';
type TeamMemberStatus = 'active' | 'removed';
type TeamPayoutMode = 'team' | 'split';

const ROLE_RANK: Record<TeamRole, number> = { member: 1, admin: 2, owner: 3 };

interface TeamRecord {
  id: string;
  name: string;
  slug: string;
  payoutMode?: TeamPayoutMode;
}

interface MemberRecord {
  id: string;
  teamId: string;
  creatorId: string;
  role: TeamRole;
  status: TeamMemberStatus;
}

interface SplitInput {
  creatorId?: string;
  memberId?: string;
  shareBps?: number;
  enabled?: boolean;
}

type PrismaLike = Pick<
  PrismaClient,
  'creatorTeam' | 'creatorTeamMember' | 'teamRevenueSplit' | 'teamAuditLog'
>;

function fail(status: number, error: string) {
  return { status, error };
}

function isRole(value: unknown): value is TeamRole {
  return value === 'owner' || value === 'admin' || value === 'member';
}

function isPayoutMode(value: unknown): value is TeamPayoutMode {
  return value === 'team' || value === 'split';
}

export function roleRank(role: TeamRole): number {
  return ROLE_RANK[role];
}

/** owner > admin > member: an actor may only manage strictly lower roles. */
export function canManageRole(actorRole: TeamRole, targetRole: TeamRole): boolean {
  return roleRank(actorRole) > roleRank(targetRole);
}

function parseShareBps(value: unknown): number | null {
  if (value === undefined) return null;
  const bps = Number(value);
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) return null;
  return bps;
}

/**
 * Calculate payouts for one team revenue event.
 * `team` mode keeps a single collective payout; `split` mode distributes the
 * amount by basis-point share and sends the rounding remainder to the largest
 * share so the returned amounts always add up to the original amount.
 */
export function calculatePayoutSplits(
  mode: TeamPayoutMode,
  amount: number,
  splits: SplitInput[] = []
): { mode: TeamPayoutMode; total: number; payouts: Array<{ creatorId: string; amount: number }> } {
  if (!Number.isFinite(amount) || amount < 0)
    throw new Error('amount must be a non-negative number');

  const cents = Math.round(amount * 100);
  if (mode === 'team') return { mode, total: amount, payouts: [] };

  const active = splits.filter((split) => split.enabled !== false);
  const explicit = active.filter((split) => parseShareBps(split.shareBps) !== null);
  const shares = explicit.length
    ? explicit.map((split) => ({
        id: split.creatorId ?? split.memberId ?? '',
        bps: parseShareBps(split.shareBps)!,
      }))
    : active.map((split) => ({ id: split.creatorId ?? split.memberId ?? '', bps: 0 }));
  const totalBps = shares.reduce((sum, share) => sum + share.bps, 0);

  if (shares.length === 0 || totalBps <= 0) {
    throw new Error('split payout mode requires at least one enabled revenue share');
  }

  const uncapped = shares.map((share) => ({
    id: share.id,
    bps: share.bps,
    cents: (cents * share.bps) / totalBps,
  }));
  const allocated = uncapped.map((share) => ({
    id: share.id,
    amount: Math.floor(share.cents) / 100,
  }));
  let remainder =
    cents - allocated.reduce((sum, payout) => sum + Math.round(payout.amount * 100), 0);
  const order = [...uncapped.keys()].sort((a, b) => {
    const byRemainder = (uncapped[b].cents % 1) - (uncapped[a].cents % 1);
    return byRemainder || uncapped[a].bps - uncapped[b].bps || a - b;
  });
  for (let index = 0; remainder > 0; index = (index + 1) % order.length) {
    allocated[order[index]].amount += 0.01;
    remainder -= 1;
  }

  return {
    mode,
    total: Math.round(allocated.reduce((sum, payout) => sum + payout.amount, 0) * 100) / 100,
    payouts: allocated.map((payout) => ({
      creatorId: payout.id,
      amount: Math.round(payout.amount * 100) / 100,
    })),
  };
}

interface TeamManagementPrisma extends PrismaLike {
  $transaction?: <T>(fn: (tx: TeamManagementPrisma) => Promise<T>) => Promise<T>;
  securityEvent?: PrismaClient['securityEvent'];
}

export function teamRoutes(prisma: TeamManagementPrisma) {
  const audit = async (
    client: PrismaLike,
    data: Record<string, unknown> & { teamId: string; action: string }
  ) => {
    await client.teamAuditLog.create({ data: data as never });
  };

  return async (app: FastifyInstance) => {
    app.addHook('preHandler', validateIdParams);
    app.post('/api/v1/teams', async (request, reply) => {
      const body = request.body as {
        name?: string;
        slug?: string;
        ownerCreatorId?: string;
        payoutMode?: TeamPayoutMode;
        [key: string]: unknown;
      };
      if (typeof body?.name !== 'string' || !body.name.trim()) {
        return reply.status(400).send(fail(400, 'name is required'));
      }
      if (typeof body.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(body.slug)) {
        return reply.status(400).send(fail(400, 'slug must be a lowercase kebab-case string'));
      }
      if (typeof body.ownerCreatorId !== 'string' || !body.ownerCreatorId) {
        return reply.status(400).send(fail(400, 'ownerCreatorId is required'));
      }
      if (body.payoutMode !== undefined && !isPayoutMode(body.payoutMode)) {
        return reply.status(400).send(fail(400, 'payoutMode must be team or split'));
      }

      const existing = await prisma.creatorTeam.findUnique({ where: { slug: body.slug } });
      if (existing) return reply.status(409).send(fail(409, 'Team slug already exists'));

      const create = async (client: PrismaLike) => {
        const team = (await client.creatorTeam.create({
          data: {
            name: body.name.trim(),
            slug: body.slug,
            payoutMode: body.payoutMode ?? 'team',
            ...(typeof body.description === 'string' ? { description: body.description } : {}),
            ...(typeof body.avatar === 'string' ? { avatar: body.avatar } : {}),
            ...(typeof body.payoutWalletAddress === 'string'
              ? { payoutWalletAddress: body.payoutWalletAddress }
              : {}),
          },
        })) as TeamRecord;
        const owner = (await client.creatorTeamMember.create({
          data: {
            teamId: team.id,
            creatorId: body.ownerCreatorId,
            role: 'owner',
            status: 'active',
          },
        })) as MemberRecord;
        await audit(client, {
          teamId: team.id,
          action: 'team.created',
          actorId: body.ownerCreatorId,
          targetMemberId: owner.id,
          targetCreatorId: body.ownerCreatorId,
          metadata: { name: team.name, slug: team.slug, payoutMode: team.payoutMode },
        });
        return { team, owner };
      };

      const result = prisma.$transaction
        ? await prisma.$transaction((tx) => create(tx))
        : await create(prisma);
      return reply.status(201).send(result);
    });

    app.patch('/api/v1/teams/:id/members/:memberId', async (request, reply) => {
      const { id, memberId } = request.params as { id: string; memberId: string };
      const body = request.body as {
        actorCreatorId?: string;
        role?: TeamRole;
        status?: TeamMemberStatus;
      };
      if (body?.role !== undefined && !isRole(body.role)) {
        return reply.status(400).send(fail(400, 'role must be owner, admin or member'));
      }
      if (body?.status !== undefined && body.status !== 'active' && body.status !== 'removed') {
        return reply.status(400).send(fail(400, 'status must be active or removed'));
      }
      if (body?.role === undefined && body?.status === undefined) {
        return reply.status(400).send(fail(400, 'role or status is required'));
      }

      const team = (await prisma.creatorTeam.findUnique({ where: { id } })) as TeamRecord | null;
      if (!team) return reply.status(404).send(fail(404, 'Team not found'));

      const members = (await prisma.creatorTeamMember.findMany({
        where: { teamId: id },
      })) as MemberRecord[];
      const target = members.find((member) => member.id === memberId);
      if (!target) return reply.status(404).send(fail(404, 'Team member not found'));

      const actor = body.actorCreatorId
        ? members.find(
            (member) => member.creatorId === body.actorCreatorId && member.status === 'active'
          )
        : members.find((member) => member.role === 'owner' && member.status === 'active');
      if (!actor)
        return reply.status(403).send(fail(403, 'Only active team members can manage membership'));

      const targetRole = body.role ?? target.role;
      if (target.creatorId !== actor.creatorId && !canManageRole(actor.role, target.role)) {
        return reply.status(403).send(fail(403, `${actor.role} cannot manage ${target.role} role`));
      }
      if (targetRole === 'owner' && actor.role !== 'owner') {
        return reply.status(403).send(fail(403, 'Only an owner can assign the owner role'));
      }

      const targetStatus = body.status ?? target.status;
      if (
        targetStatus === 'removed' &&
        target.role === 'owner' &&
        members.filter((member) => member.role === 'owner' && member.status === 'active').length <=
          1
      ) {
        return reply.status(409).send(fail(409, 'Cannot remove the last active owner'));
      }

      const updated = (await prisma.creatorTeamMember.update({
        where: { id: memberId },
        data: {
          role: targetRole,
          status: targetStatus,
          ...(targetStatus === 'removed' && target.status !== 'removed'
            ? { removedAt: new Date(), removedById: actor.creatorId }
            : {}),
          ...(targetStatus === 'active' && target.status === 'removed'
            ? { removedAt: null, removedById: null }
            : {}),
        },
      })) as MemberRecord;

      await audit(prisma, {
        teamId: id,
        action:
          targetRole !== target.role
            ? 'member.role_changed'
            : targetStatus === 'removed'
              ? 'member.removed'
              : 'member.status_changed',
        actorId: actor.creatorId,
        targetMemberId: updated.id,
        targetCreatorId: updated.creatorId,
        metadata: {
          previousRole: target.role,
          role: targetRole,
          previousStatus: target.status,
          status: targetStatus,
        },
      });

      if (targetRole !== target.role && prisma.securityEvent) {
        const { ip, userAgent } = extractRequestContext(request);
        await logSecurityEvent(
          { securityEvent: prisma.securityEvent },
          {
            userId: actor.creatorId,
            eventType: SecurityEventTypes.PERMISSION_CHANGED,
            description: `Team ${id} member ${updated.creatorId} role changed from ${target.role} to ${targetRole}`,
            ip,
            userAgent,
            metadata: {
              teamId: id,
              targetMemberId: updated.id,
              targetCreatorId: updated.creatorId,
              previousRole: target.role,
              newRole: targetRole,
            },
          }
        );
      }

      return reply.status(200).send({ member: updated, auditLogged: true });
    });

    app.get('/api/v1/teams/:id/members', async (request, reply) => {
      const { id } = request.params as { id: string };
      const team = (await prisma.creatorTeam.findUnique({ where: { id } })) as TeamRecord | null;
      if (!team) return reply.status(404).send(fail(404, 'Team not found'));
      const members = (await prisma.creatorTeamMember.findMany({
        where: { teamId: id },
      })) as MemberRecord[];
      const active = members.filter((member) => member.status === 'active');
      const splits = (await prisma.teamRevenueSplit.findMany({
        where: { teamId: id },
      })) as SplitInput[];
      const amount = Number((request.query as { amount?: string }).amount ?? 0);
      const payout =
        Number.isFinite(amount) && amount > 0
          ? calculatePayoutSplits(team.payoutMode ?? 'team', amount, splits)
          : null;
      return reply.status(200).send({ team, members, active, payout });
    });

    app.get('/api/v1/teams/:id/audit', async (request, reply) => {
      const { id } = request.params as { id: string };
      const team = (await prisma.creatorTeam.findUnique({ where: { id } })) as TeamRecord | null;
      if (!team) return reply.status(404).send(fail(404, 'Team not found'));
      const logs = await prisma.teamAuditLog.findMany({
        where: { teamId: id },
        orderBy: { createdAt: 'desc' },
      });
      return reply.status(200).send({ data: logs });
    });

    app.post('/api/v1/teams/:id/members', async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = request.body as {
        creatorId?: string;
        role?: TeamRole;
        actorCreatorId?: string;
        status?: TeamMemberStatus;
        shareBps?: number;
        [key: string]: unknown;
      };
      if (typeof body?.creatorId !== 'string' || !body.creatorId) {
        return reply.status(400).send(fail(400, 'creatorId is required'));
      }
      if (body.role !== undefined && !isRole(body.role)) {
        return reply.status(400).send(fail(400, 'role must be owner, admin or member'));
      }
      if (body.status !== undefined && body.status !== 'active' && body.status !== 'removed') {
        return reply.status(400).send(fail(400, 'status must be active or removed'));
      }

      const shareBps = parseShareBps(body.shareBps);
      if (body.shareBps !== undefined && shareBps === null) {
        return reply.status(400).send(fail(400, 'shareBps must be an integer between 0 and 10000'));
      }

      const team = (await prisma.creatorTeam.findUnique({ where: { id } })) as TeamRecord | null;
      if (!team) return reply.status(404).send(fail(404, 'Team not found'));

      const members = (await prisma.creatorTeamMember.findMany({
        where: { teamId: id },
      })) as MemberRecord[];
      const actor = body.actorCreatorId
        ? members.find(
            (member) => member.creatorId === body.actorCreatorId && member.status === 'active'
          )
        : members.find((member) => member.role === 'owner' && member.status === 'active');
      if (!actor)
        return reply.status(403).send(fail(403, 'Only active team members can manage membership'));

      const targetRole: TeamRole = body.role ?? 'member';
      if (!canManageRole(actor.role, targetRole)) {
        return reply.status(403).send(fail(403, `${actor.role} cannot manage ${targetRole} role`));
      }

      const existing = members.find((member) => member.creatorId === body.creatorId);
      if (existing && existing.status === 'active') {
        return reply.status(409).send(fail(409, 'Creator is already an active team member'));
      }

      const requestedStatus: TeamMemberStatus = body.status ?? 'active';
      const change = async (client: PrismaLike) => {
        let member: MemberRecord;
        if (existing) {
          member = (await client.creatorTeamMember.update({
            where: { id: existing.id },
            data: {
              role: targetRole,
              status: requestedStatus,
              ...(requestedStatus === 'removed'
                ? { removedAt: new Date(), removedById: actor.creatorId }
                : { removedAt: null, removedById: null }),
            },
          })) as MemberRecord;
        } else {
          member = (await client.creatorTeamMember.create({
            data: {
              teamId: id,
              creatorId: body.creatorId,
              role: targetRole,
              status: requestedStatus,
              invitedById: actor.creatorId,
            },
          })) as MemberRecord;
        }

        if (shareBps !== null) {
          await client.teamRevenueSplit.upsert({
            where: { teamId_memberId: { teamId: id, memberId: member.id } },
            create: { teamId: id, memberId: member.id, shareBps, updatedById: actor.creatorId },
            update: { shareBps, enabled: true, updatedById: actor.creatorId },
          });
        }

        await audit(client, {
          teamId: id,
          action:
            requestedStatus === 'removed'
              ? 'member.removed'
              : existing
                ? 'member.role_changed'
                : 'member.added',
          actorId: actor.creatorId,
          targetMemberId: member.id,
          targetCreatorId: body.creatorId,
          metadata: {
            role: targetRole,
            previousRole: existing?.role ?? null,
            status: requestedStatus,
            previousStatus: existing?.status ?? null,
            shareBps,
          },
        });
        return member;
      };

      const member = prisma.$transaction
        ? await prisma.$transaction((tx) => change(tx))
        : await change(prisma);
      const membersAfter = (await prisma.creatorTeamMember.findMany({
        where: { teamId: id },
      })) as MemberRecord[];
      const splits = (await prisma.teamRevenueSplit.findMany({
        where: { teamId: id },
      })) as SplitInput[];
      const amount = typeof body.amount === 'number' ? body.amount : 0;
      const payout =
        amount > 0 ? calculatePayoutSplits(team.payoutMode ?? 'team', amount, splits) : null;

      return reply.status(201).send({
        member,
        team,
        members: membersAfter,
        payout,
        auditLogged: true,
      });
    });
  };
}

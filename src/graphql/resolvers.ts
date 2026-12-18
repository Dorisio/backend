import { GraphQLError } from 'graphql';
import type { PrismaClient } from '@prisma/client';
import type { MercuriusContext } from 'mercurius';
import type { Actor } from '../utils/actor';
import { isAdmin } from '../utils/roles';

export type GraphQLPrisma = Pick<
  PrismaClient,
  'user' | 'creator' | 'tip' | 'payout' | 'wallet'
>;

export interface GraphQLContext extends MercuriusContext {
  actor: Actor | null;
  prisma: GraphQLPrisma;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function clampLimit(limit?: number | null): number {
  if (typeof limit !== 'number' || Number.isNaN(limit) || limit < 1) {
    return DEFAULT_LIMIT;
  }
  return Math.min(Math.trunc(limit), MAX_LIMIT);
}

function clampOffset(offset?: number | null): number {
  if (typeof offset !== 'number' || Number.isNaN(offset) || offset < 0) {
    return 0;
  }
  return Math.trunc(offset);
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function requireAuth(context: GraphQLContext): Actor {
  if (!context.actor) {
    throw new GraphQLError('Authentication is required', {
      extensions: { code: 'UNAUTHORIZED', statusCode: 401 },
    });
  }
  return context.actor;
}

function requireSelfOrAdmin(actor: Actor, targetUserId: string): void {
  if (actor.id !== targetUserId && !isAdmin(actor.role)) {
    throw new GraphQLError('You do not have permission to access this resource', {
      extensions: { code: 'FORBIDDEN', statusCode: 403 },
    });
  }
}

export function createResolvers() {
  return {
    Query: {
      me: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
        const actor = requireAuth(ctx);
        return ctx.prisma.user.findUnique({ where: { id: actor.id } });
      },

      user: async (
        _parent: unknown,
        args: { id: string },
        ctx: GraphQLContext
      ) => {
        const actor = requireAuth(ctx);
        requireSelfOrAdmin(actor, args.id);
        return ctx.prisma.user.findUnique({ where: { id: args.id } });
      },

      creator: async (
        _parent: unknown,
        args: { id?: string; username?: string },
        ctx: GraphQLContext
      ) => {
        if (!args.id && !args.username) {
          throw new GraphQLError('Either id or username must be provided', {
            extensions: { code: 'BAD_USER_INPUT', statusCode: 400 },
          });
        }
        const creator = args.id
          ? await ctx.prisma.creator.findUnique({ where: { id: args.id } })
          : await ctx.prisma.creator.findUnique({ where: { username: args.username! } });

        if (!creator) return null;

        if (!creator.isPublic) {
          const actor = requireAuth(ctx);
          requireSelfOrAdmin(actor, creator.userId);
        }
        return creator;
      },

      creators: async (
        _parent: unknown,
        args: { limit?: number; offset?: number; verifiedOnly?: boolean },
        ctx: GraphQLContext
      ) => {
        return ctx.prisma.creator.findMany({
          where: {
            isPublic: true,
            ...(args.verifiedOnly ? { verified: true } : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: clampLimit(args.limit),
          skip: clampOffset(args.offset),
        });
      },

      tip: async (
        _parent: unknown,
        args: { id: string },
        ctx: GraphQLContext
      ) => {
        const actor = requireAuth(ctx);
        const tip = await ctx.prisma.tip.findUnique({
          where: { id: args.id },
          include: { creator: { select: { userId: true } } },
        });
        if (!tip) return null;

        const isOwner =
          tip.fromUserId === actor.id ||
          (tip as { creator?: { userId?: string } }).creator?.userId === actor.id;
        if (!isOwner && !isAdmin(actor.role)) {
          throw new GraphQLError('You do not have permission to view this tip', {
            extensions: { code: 'FORBIDDEN', statusCode: 403 },
          });
        }
        return tip;
      },

      tips: async (
        _parent: unknown,
        args: { creatorId?: string; fromUserId?: string; limit?: number; offset?: number },
        ctx: GraphQLContext
      ) => {
        const actor = requireAuth(ctx);
        const where: Record<string, unknown> = {};

        if (isAdmin(actor.role)) {
          if (args.creatorId) where.creatorId = args.creatorId;
          if (args.fromUserId) where.fromUserId = args.fromUserId;
        } else if (args.creatorId) {
          const creator = await ctx.prisma.creator.findUnique({
            where: { id: args.creatorId },
            select: { userId: true },
          });
          if (!creator || creator.userId !== actor.id) {
            throw new GraphQLError('You do not have permission to view tips for this creator', {
              extensions: { code: 'FORBIDDEN', statusCode: 403 },
            });
          }
          where.creatorId = args.creatorId;
        } else {
          if (args.fromUserId && args.fromUserId !== actor.id) {
            throw new GraphQLError('You do not have permission to view another user\'s tips', {
              extensions: { code: 'FORBIDDEN', statusCode: 403 },
            });
          }
          where.fromUserId = actor.id;
        }

        return ctx.prisma.tip.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          take: clampLimit(args.limit),
          skip: clampOffset(args.offset),
        });
      },

      payout: async (
        _parent: unknown,
        args: { id: string },
        ctx: GraphQLContext
      ) => {
        const actor = requireAuth(ctx);
        const payout = await ctx.prisma.payout.findUnique({
          where: { id: args.id },
          include: { creator: { select: { userId: true } } },
        });
        if (!payout) return null;

        const creatorUserId = (payout as { creator?: { userId?: string } }).creator?.userId;
        if (creatorUserId !== actor.id && !isAdmin(actor.role)) {
          throw new GraphQLError('You do not have permission to view this payout', {
            extensions: { code: 'FORBIDDEN', statusCode: 403 },
          });
        }
        return payout;
      },

      payouts: async (
        _parent: unknown,
        args: { creatorId?: string; limit?: number; offset?: number },
        ctx: GraphQLContext
      ) => {
        const actor = requireAuth(ctx);
        let creatorId = args.creatorId;

        if (!isAdmin(actor.role)) {
          const ownCreator = await ctx.prisma.creator.findUnique({
            where: { userId: actor.id },
            select: { id: true },
          });
          if (!ownCreator) return [];
          if (creatorId && creatorId !== ownCreator.id) {
            throw new GraphQLError('You do not have permission to view payouts for this creator', {
              extensions: { code: 'FORBIDDEN', statusCode: 403 },
            });
          }
          creatorId = ownCreator.id;
        }

        return ctx.prisma.payout.findMany({
          where: creatorId ? { creatorId } : {},
          orderBy: { createdAt: 'desc' },
          take: clampLimit(args.limit),
          skip: clampOffset(args.offset),
        });
      },

      wallets: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
        const actor = requireAuth(ctx);
        return ctx.prisma.wallet.findMany({
          where: { userId: actor.id },
          orderBy: { createdAt: 'desc' },
        });
      },
    },

    User: {
      createdAt: (parent: { createdAt: Date | string }) => toIsoString(parent.createdAt),
      updatedAt: (parent: { updatedAt: Date | string }) => toIsoString(parent.updatedAt),
      creator: async (parent: { id: string }, _args: unknown, ctx: GraphQLContext) => {
        return ctx.prisma.creator.findUnique({ where: { userId: parent.id } });
      },
      wallets: async (parent: { id: string }, _args: unknown, ctx: GraphQLContext) => {
        const actor = requireAuth(ctx);
        requireSelfOrAdmin(actor, parent.id);
        return ctx.prisma.wallet.findMany({
          where: { userId: parent.id },
          orderBy: { createdAt: 'desc' },
        });
      },
      tips: async (
        parent: { id: string },
        args: { limit?: number; offset?: number },
        ctx: GraphQLContext
      ) => {
        const actor = requireAuth(ctx);
        requireSelfOrAdmin(actor, parent.id);
        return ctx.prisma.tip.findMany({
          where: { fromUserId: parent.id },
          orderBy: { createdAt: 'desc' },
          take: clampLimit(args.limit),
          skip: clampOffset(args.offset),
        });
      },
    },

    Creator: {
      createdAt: (parent: { createdAt: Date | string }) => toIsoString(parent.createdAt),
      updatedAt: (parent: { updatedAt: Date | string }) => toIsoString(parent.updatedAt),
      user: async (parent: { userId: string }, _args: unknown, ctx: GraphQLContext) => {
        const actor = ctx.actor;
        if (!actor || (actor.id !== parent.userId && !isAdmin(actor.role))) {
          return null;
        }
        return ctx.prisma.user.findUnique({ where: { id: parent.userId } });
      },
      tips: async (
        parent: { id: string },
        args: { limit?: number; offset?: number },
        ctx: GraphQLContext
      ) => {
        return ctx.prisma.tip.findMany({
          where: { creatorId: parent.id, moderationState: 'visible' },
          orderBy: { createdAt: 'desc' },
          take: clampLimit(args.limit),
          skip: clampOffset(args.offset),
        });
      },
      payouts: async (
        parent: { id: string; userId: string },
        args: { limit?: number; offset?: number },
        ctx: GraphQLContext
      ) => {
        const actor = requireAuth(ctx);
        requireSelfOrAdmin(actor, parent.userId);
        return ctx.prisma.payout.findMany({
          where: { creatorId: parent.id },
          orderBy: { createdAt: 'desc' },
          take: clampLimit(args.limit),
          skip: clampOffset(args.offset),
        });
      },
    },

    Tip: {
      createdAt: (parent: { createdAt: Date | string }) => toIsoString(parent.createdAt),
      updatedAt: (parent: { updatedAt: Date | string }) => toIsoString(parent.updatedAt),
      fromUser: async (parent: { fromUserId: string }, _args: unknown, ctx: GraphQLContext) => {
        const actor = ctx.actor;
        if (!actor || (actor.id !== parent.fromUserId && !isAdmin(actor.role))) {
          return null;
        }
        return ctx.prisma.user.findUnique({ where: { id: parent.fromUserId } });
      },
      creator: async (parent: { creatorId: string }, _args: unknown, ctx: GraphQLContext) => {
        return ctx.prisma.creator.findUnique({ where: { id: parent.creatorId } });
      },
    },

    Payout: {
      createdAt: (parent: { createdAt: Date | string }) => toIsoString(parent.createdAt),
      updatedAt: (parent: { updatedAt: Date | string }) => toIsoString(parent.updatedAt),
      creator: async (parent: { creatorId: string }, _args: unknown, ctx: GraphQLContext) => {
        return ctx.prisma.creator.findUnique({ where: { id: parent.creatorId } });
      },
    },

    Wallet: {
      createdAt: (parent: { createdAt: Date | string }) => toIsoString(parent.createdAt),
      updatedAt: (parent: { updatedAt: Date | string }) => toIsoString(parent.updatedAt),
      user: async (parent: { userId: string }, _args: unknown, ctx: GraphQLContext) => {
        const actor = requireAuth(ctx);
        requireSelfOrAdmin(actor, parent.userId);
        return ctx.prisma.user.findUnique({ where: { id: parent.userId } });
      },
    },
  };
}

import type { FastifyInstance } from 'fastify';
import depthLimit from 'graphql-depth-limit';
import mercurius, { type PubSub, withFilter } from 'mercurius';
import { config } from '../config/env';

export const SUBSCRIPTION_TOPICS = {
  PAYMENT_CONFIRMED: 'PAYMENT_CONFIRMED',
  PAYOUT_COMPLETED: 'PAYOUT_COMPLETED',
  NEW_FOLLOWER: 'NEW_FOLLOWER',
} as const;

export interface PaymentConfirmedEvent {
  paymentId: string;
  creatorId: string;
  amount: number;
  currency: string;
  transactionHash?: string | null;
  confirmedAt: string;
}

export interface PayoutCompletedEvent {
  payoutId: string;
  creatorId: string;
  amount: number;
  currency: string;
  transactionHash?: string | null;
  completedAt: string;
}

export interface NewFollowerEvent {
  creatorId: string;
  followerId: string;
  followerUsername?: string | null;
  followedAt: string;
}

export const graphqlSchema = `
  type PaymentConfirmedEvent {
    paymentId: ID!
    creatorId: ID!
    amount: Float!
    currency: String!
    transactionHash: String
    confirmedAt: String!
  }

  type PayoutCompletedEvent {
    payoutId: ID!
    creatorId: ID!
    amount: Float!
    currency: String!
    transactionHash: String
    completedAt: String!
  }

  type NewFollowerEvent {
    creatorId: ID!
    followerId: ID!
    followerUsername: String
    followedAt: String!
  }

  type Query {
    health: String!
  }

  type Subscription {
    paymentConfirmed(creatorId: ID): PaymentConfirmedEvent!
    payoutCompleted(creatorId: ID): PayoutCompletedEvent!
    newFollower(creatorId: ID): NewFollowerEvent!
  }
`;

type SubscriptionArgs = { creatorId?: string | null };

function matchesCreatorFilter(eventCreatorId: string, args?: SubscriptionArgs): boolean {
  if (!args?.creatorId) return true;
  return eventCreatorId === args.creatorId;
}

export const graphqlResolvers = {
  Query: {
    health: () => 'ok',
  },
  Subscription: {
    paymentConfirmed: {
      subscribe: withFilter(
        (_root: unknown, _args: SubscriptionArgs, { pubsub }: { pubsub: PubSub }) =>
          pubsub.subscribe(SUBSCRIPTION_TOPICS.PAYMENT_CONFIRMED),
        (payload: { paymentConfirmed: PaymentConfirmedEvent }, args: SubscriptionArgs) =>
          matchesCreatorFilter(payload.paymentConfirmed.creatorId, args)
      ),
    },
    payoutCompleted: {
      subscribe: withFilter(
        (_root: unknown, _args: SubscriptionArgs, { pubsub }: { pubsub: PubSub }) =>
          pubsub.subscribe(SUBSCRIPTION_TOPICS.PAYOUT_COMPLETED),
        (payload: { payoutCompleted: PayoutCompletedEvent }, args: SubscriptionArgs) =>
          matchesCreatorFilter(payload.payoutCompleted.creatorId, args)
      ),
    },
    newFollower: {
      subscribe: withFilter(
        (_root: unknown, _args: SubscriptionArgs, { pubsub }: { pubsub: PubSub }) =>
          pubsub.subscribe(SUBSCRIPTION_TOPICS.NEW_FOLLOWER),
        (payload: { newFollower: NewFollowerEvent }, args: SubscriptionArgs) =>
          matchesCreatorFilter(payload.newFollower.creatorId, args)
      ),
    },
  },
};

function resolvePubSub(target: FastifyInstance | PubSub): PubSub {
  return 'graphql' in target ? target.graphql.pubsub : target;
}

export function publishPaymentConfirmed(
  target: FastifyInstance | PubSub,
  event: PaymentConfirmedEvent
): void {
  resolvePubSub(target).publish({
    topic: SUBSCRIPTION_TOPICS.PAYMENT_CONFIRMED,
    payload: { paymentConfirmed: event },
  });
}

export function publishPayoutCompleted(
  target: FastifyInstance | PubSub,
  event: PayoutCompletedEvent
): void {
  resolvePubSub(target).publish({
    topic: SUBSCRIPTION_TOPICS.PAYOUT_COMPLETED,
    payload: { payoutCompleted: event },
  });
}

export function publishNewFollower(
  target: FastifyInstance | PubSub,
  event: NewFollowerEvent
): void {
  resolvePubSub(target).publish({
    topic: SUBSCRIPTION_TOPICS.NEW_FOLLOWER,
    payload: { newFollower: event },
  });
}

export async function graphqlPlugin(app: FastifyInstance): Promise<void> {
  await app.register(mercurius, {
    schema: graphqlSchema,
    resolvers: graphqlResolvers,
    subscription: true,
    validationRules: [depthLimit(config.GRAPHQL_MAX_DEPTH)],
  });
}

// Allow `app.graphql` (including `app.graphql.pubsub`) to be visible on the parent Fastify instance.
(graphqlPlugin as unknown as Record<symbol, boolean>)[Symbol.for('skip-override')] = true;

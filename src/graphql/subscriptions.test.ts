import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  graphqlPlugin,
  publishNewFollower,
  publishPaymentConfirmed,
  publishPayoutCompleted,
} from './index';

interface GraphQLWsClient {
  ws: WebSocket;
  nextMessage: <T = any>(timeoutMs?: number) => Promise<T>;
  close: () => Promise<void>;
}

async function createSubscriptionClient(
  url: string,
  id: string,
  query: string,
  variables?: Record<string, unknown>
): Promise<GraphQLWsClient> {
  const ws = new WebSocket(url, 'graphql-ws');
  const queue: any[] = [];
  const waiters: Array<(msg: any) => void> = [];

  ws.addEventListener('message', (event) => {
    const parsed = JSON.parse(String(event.data));
    const waiter = waiters.shift();
    if (waiter) {
      waiter(parsed);
    } else {
      queue.push(parsed);
    }
  });

  const nextMessage = <T = any>(timeoutMs = 3000): Promise<T> => {
    if (queue.length > 0) {
      return Promise.resolve(queue.shift() as T);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for WS message (${id})`)), timeoutMs);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg as T);
      });
    });
  };

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', (err) => reject(err), { once: true });
  });

  ws.send(JSON.stringify({ type: 'connection_init', payload: {} }));
  const ack = await nextMessage();
  if (ack.type !== 'connection_ack') {
    throw new Error(`Expected connection_ack, got ${JSON.stringify(ack)}`);
  }

  ws.send(
    JSON.stringify({
      id,
      type: 'start',
      payload: { query, variables },
    })
  );

  // Allow Mercurius to register the subscription iterator before publishing.
  await new Promise((resolve) => setTimeout(resolve, 30));

  return {
    ws,
    nextMessage,
    close: async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    },
  };
}

describe('GraphQL subscriptions (issue #319)', () => {
  const apps: Array<ReturnType<typeof Fastify>> = [];
  const clients: GraphQLWsClient[] = [];

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });

  async function startServer() {
    const app = Fastify();
    apps.push(app);
    await app.register(graphqlPlugin);
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = address.replace(/^http/, 'ws') + '/graphql';
    return { app, wsUrl };
  }

  it('delivers paymentConfirmed, payoutCompleted, and newFollower events over WebSocket', async () => {
    const { app, wsUrl } = await startServer();

    const paymentClient = await createSubscriptionClient(
      wsUrl,
      'sub-payment',
      `subscription { paymentConfirmed { paymentId creatorId amount currency transactionHash confirmedAt } }`
    );
    const payoutClient = await createSubscriptionClient(
      wsUrl,
      'sub-payout',
      `subscription { payoutCompleted { payoutId creatorId amount currency transactionHash completedAt } }`
    );
    const followerClient = await createSubscriptionClient(
      wsUrl,
      'sub-follower',
      `subscription { newFollower { creatorId followerId followerUsername followedAt } }`
    );
    clients.push(paymentClient, payoutClient, followerClient);

    publishPaymentConfirmed(app, {
      paymentId: 'pay_1',
      creatorId: 'creator_1',
      amount: 25.5,
      currency: 'USDC',
      transactionHash: 'tx_abc',
      confirmedAt: '2026-12-18T10:00:00.000Z',
    });

    publishPayoutCompleted(app, {
      payoutId: 'payout_1',
      creatorId: 'creator_1',
      amount: 100,
      currency: 'USDC',
      transactionHash: 'tx_payout',
      completedAt: '2026-12-18T10:01:00.000Z',
    });

    publishNewFollower(app, {
      creatorId: 'creator_1',
      followerId: 'fan_1',
      followerUsername: 'alice',
      followedAt: '2026-12-18T10:02:00.000Z',
    });

    const [paymentMsg, payoutMsg, followerMsg] = await Promise.all([
      paymentClient.nextMessage(),
      payoutClient.nextMessage(),
      followerClient.nextMessage(),
    ]);

    expect(paymentMsg.type).toBe('data');
    expect(paymentMsg.payload.data.paymentConfirmed).toEqual({
      paymentId: 'pay_1',
      creatorId: 'creator_1',
      amount: 25.5,
      currency: 'USDC',
      transactionHash: 'tx_abc',
      confirmedAt: '2026-12-18T10:00:00.000Z',
    });

    expect(payoutMsg.type).toBe('data');
    expect(payoutMsg.payload.data.payoutCompleted).toEqual({
      payoutId: 'payout_1',
      creatorId: 'creator_1',
      amount: 100,
      currency: 'USDC',
      transactionHash: 'tx_payout',
      completedAt: '2026-12-18T10:01:00.000Z',
    });

    expect(followerMsg.type).toBe('data');
    expect(followerMsg.payload.data.newFollower).toEqual({
      creatorId: 'creator_1',
      followerId: 'fan_1',
      followerUsername: 'alice',
      followedAt: '2026-12-18T10:02:00.000Z',
    });
  });

  it('delivers updates to multiple concurrent subscribers simultaneously and respects creatorId filter', async () => {
    const { app, wsUrl } = await startServer();

    const subQuery = `
      subscription OnPayment($creatorId: ID) {
        paymentConfirmed(creatorId: $creatorId) {
          paymentId
          creatorId
          amount
        }
      }
    `;

    const subA1 = await createSubscriptionClient(wsUrl, 'a1', subQuery, { creatorId: 'creator_a' });
    const subA2 = await createSubscriptionClient(wsUrl, 'a2', subQuery, { creatorId: 'creator_a' });
    const subAll = await createSubscriptionClient(wsUrl, 'all', subQuery);
    const subB = await createSubscriptionClient(wsUrl, 'b1', subQuery, { creatorId: 'creator_b' });
    clients.push(subA1, subA2, subAll, subB);

    // Event for creator_a should reach subA1, subA2, and subAll, but NOT subB
    publishPaymentConfirmed(app, {
      paymentId: 'pay_a',
      creatorId: 'creator_a',
      amount: 15,
      currency: 'USDC',
      confirmedAt: '2026-12-18T10:05:00.000Z',
    });

    const [msgA1, msgA2, msgAll1] = await Promise.all([
      subA1.nextMessage(),
      subA2.nextMessage(),
      subAll.nextMessage(),
    ]);

    expect(msgA1.payload.data.paymentConfirmed.paymentId).toBe('pay_a');
    expect(msgA2.payload.data.paymentConfirmed.paymentId).toBe('pay_a');
    expect(msgAll1.payload.data.paymentConfirmed.paymentId).toBe('pay_a');

    // Event for creator_b should reach subB and subAll
    publishPaymentConfirmed(app, {
      paymentId: 'pay_b',
      creatorId: 'creator_b',
      amount: 42,
      currency: 'USDC',
      confirmedAt: '2026-12-18T10:06:00.000Z',
    });

    const [msgB, msgAll2] = await Promise.all([subB.nextMessage(), subAll.nextMessage()]);
    expect(msgB.payload.data.paymentConfirmed.paymentId).toBe('pay_b');
    expect(msgAll2.payload.data.paymentConfirmed.paymentId).toBe('pay_b');
  });
});

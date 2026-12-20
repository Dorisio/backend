import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { Socket } from 'node:net';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  graphqlPlugin,
  publishNewFollower,
  publishPaymentConfirmed,
  publishPayoutCompleted,
} from './index';

interface GraphQLWsClient {
  nextMessage: <T = any>(timeoutMs?: number) => Promise<T>;
  close: () => Promise<void>;
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function connectGraphQLWs(url: string): Promise<{
  sendJson: (data: unknown) => void;
  nextMessage: <T = any>(timeoutMs?: number) => Promise<T>;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const key = randomBytes(16).toString('base64');
    const req = http.request({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Protocol': 'graphql-ws',
      },
    });

    req.on('error', reject);
    req.on('upgrade', (_res, socket: Socket, head: Buffer) => {
      const queue: any[] = [];
      const waiters: Array<(msg: any) => void> = [];
      let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

      const processFrames = () => {
        while (buffer.length >= 2) {
          const opcode = buffer[0] & 0x0f;
          const isMasked = (buffer[1] & 0x80) !== 0;
          let payloadLen = buffer[1] & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (buffer.length < 4) return;
            payloadLen = buffer.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (buffer.length < 10) return;
            payloadLen = Number(buffer.readBigUInt64BE(2));
            offset = 10;
          }

          if (isMasked) offset += 4;
          if (buffer.length < offset + payloadLen) return;

          const payload = buffer.subarray(offset, offset + payloadLen);
          buffer = buffer.subarray(offset + payloadLen);

          if (opcode === 0x1) {
            const msg = JSON.parse(payload.toString('utf8'));
            const waiter = waiters.shift();
            if (waiter) waiter(msg);
            else queue.push(msg);
          } else if (opcode === 0x8) {
            socket.end();
          } else if (opcode === 0x9) {
            socket.write(encodeClientFrame(0xA, payload));
          }
        }
      };

      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        processFrames();
      });

      if (buffer.length > 0) processFrames();

      resolve({
        sendJson: (data: unknown) => {
          socket.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify(data), 'utf8')));
        },
        nextMessage: <T = any>(timeoutMs = 3000): Promise<T> => {
          if (queue.length > 0) {
            return Promise.resolve(queue.shift() as T);
          }
          return new Promise((resMsg, rejMsg) => {
            const timer = setTimeout(
              () => rejMsg(new Error('Timed out waiting for WS message')),
              timeoutMs
            );
            waiters.push((msg) => {
              clearTimeout(timer);
              resMsg(msg as T);
            });
          });
        },
        close: async () => {
          if (!socket.destroyed) {
            socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
            socket.destroy();
          }
        },
      });
    });

    req.end();
  });
}

async function createSubscriptionClient(
  url: string,
  id: string,
  query: string,
  variables?: Record<string, unknown>
): Promise<GraphQLWsClient> {
  const client = await connectGraphQLWs(url);

  client.sendJson({ type: 'connection_init', payload: {} });
  const ack = await client.nextMessage();
  if (ack.type !== 'connection_ack') {
    throw new Error(`Expected connection_ack, got ${JSON.stringify(ack)}`);
  }

  client.sendJson({
    id,
    type: 'start',
    payload: { query, variables },
  });

  // Allow Mercurius to register the subscription iterator before publishing.
  await new Promise((resolve) => setTimeout(resolve, 30));

  return {
    nextMessage: client.nextMessage,
    close: client.close,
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

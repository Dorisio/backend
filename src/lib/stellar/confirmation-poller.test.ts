import { NotFoundError } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { pollStellarConfirmations, TIP_CONFIRMED_EVENT } from './confirmation-poller';

type Row = Record<string, any>;

function setup() {
  const db = {
    tips: [
      {
        id: 'tip_1',
        status: 'processing',
        transactionHash: 'hash_ok',
        version: 1,
        fromUserId: 'fan_1',
        creatorId: 'creator_1',
        amount: 10,
        assetCode: 'USDC',
        assetIssuer: 'GISSUER',
      },
    ] as Row[],
    referrals: [{ id: 'ref_1', refereeId: 'fan_1', status: 'pending', convertedAt: null }] as Row[],
    webhooks: [
      { id: 'wh_1', creatorId: 'creator_1', active: true, events: [TIP_CONFIRMED_EVENT] },
      { id: 'wh_2', creatorId: 'creator_1', active: true, events: ['tip.created'] },
      { id: 'wh_3', creatorId: 'creator_1', active: false, events: [TIP_CONFIRMED_EVENT] },
    ] as Row[],
    webhookEvents: [] as Row[],
  };

  const prisma: any = {
    tip: {
      findMany: async ({ where }: any) =>
        db.tips.filter((t) => t.status === where.status && t.transactionHash !== null),
      updateMany: async ({ where, data }: any) => {
        const row = db.tips.find(
          (t) => t.id === where.id && t.status === where.status && t.version === where.version
        );
        if (!row) return { count: 0 };
        row.status = data.status;
        row.version += data.version.increment;
        return { count: 1 };
      },
    },
    referral: {
      updateMany: async ({ where, data }: any) => {
        const rows = db.referrals.filter(
          (r) => r.refereeId === where.refereeId && r.status === where.status
        );
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    webhook: {
      findMany: async ({ where }: any) =>
        db.webhooks.filter(
          (w) =>
            w.creatorId === where.creatorId &&
            w.active === where.active &&
            w.events.includes(where.events.has)
        ),
    },
    webhookEvent: {
      createMany: async ({ data }: any) => {
        db.webhookEvents.push(...data);
        return { count: data.length };
      },
    },
    $transaction: async (fn: any) => fn(prisma),
  };

  const ledger = new Map<string, Row | Error>([
    ['hash_ok', { successful: true, ledger_attr: 4242, result_xdr: 'AAAA' }],
  ]);
  const horizon: any = {
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async () => {
          const record = ledger.get(hash);
          if (!record) throw new NotFoundError('Not Found', {});
          if (record instanceof Error) throw record;
          return { hash, ...record };
        },
      }),
    }),
  };

  const deps = { prisma, horizon, now: () => new Date('2026-12-01T00:00:00Z') };
  return { db, ledger, deps };
}

describe('pollStellarConfirmations', () => {
  it('confirms the tip, converts the referral and queues tip.confirmed webhooks', async () => {
    const { db, deps } = setup();

    const summary = await pollStellarConfirmations(deps);

    expect(summary).toEqual({ confirmed: 1, failed: 0, pending: 0 });
    expect(db.tips[0]).toMatchObject({ status: 'confirmed', version: 2 });
    expect(db.referrals[0]).toMatchObject({
      status: 'converted',
      convertedAt: new Date('2026-12-01T00:00:00Z'),
    });
    expect(db.webhookEvents).toHaveLength(1);
    expect(db.webhookEvents[0]).toMatchObject({
      webhookId: 'wh_1',
      eventType: TIP_CONFIRMED_EVENT,
    });
    expect(JSON.parse(db.webhookEvents[0].payload)).toMatchObject({
      event: TIP_CONFIRMED_EVENT,
      tipId: 'tip_1',
      transactionHash: 'hash_ok',
      ledger: 4242,
    });
  });

  it('marks failed transactions failed without converting referrals or sending webhooks', async () => {
    const { db, ledger, deps } = setup();
    ledger.set('hash_ok', { successful: false, ledger_attr: 4243, result_xdr: 'AAAB' });

    const summary = await pollStellarConfirmations(deps);

    expect(summary).toEqual({ confirmed: 0, failed: 1, pending: 0 });
    expect(db.tips[0].status).toBe('failed');
    expect(db.referrals[0].status).toBe('pending');
    expect(db.webhookEvents).toHaveLength(0);
  });

  it('leaves tips Horizon has not seen yet for the next sweep', async () => {
    const { db, ledger, deps } = setup();
    ledger.delete('hash_ok');

    const summary = await pollStellarConfirmations(deps);

    expect(summary).toEqual({ confirmed: 0, failed: 0, pending: 1 });
    expect(db.tips[0]).toMatchObject({ status: 'processing', version: 1 });
  });

  it('does nothing when another worker already moved the tip', async () => {
    const { db, deps } = setup();
    const findMany = deps.prisma.tip.findMany;
    deps.prisma.tip.findMany = async (args: any) => {
      const rows = (await findMany(args)).map((r: Row) => ({ ...r }));
      db.tips[0].version = 5;
      return rows;
    };

    const summary = await pollStellarConfirmations(deps);

    expect(summary.confirmed).toBe(0);
    expect(db.referrals[0].status).toBe('pending');
    expect(db.webhookEvents).toHaveLength(0);
  });

  it('processes the rest of the batch, then throws on a Horizon outage so the job retries', async () => {
    const { db, ledger, deps } = setup();
    db.tips.unshift({ ...db.tips[0], id: 'tip_0', transactionHash: 'hash_down', version: 1 });
    ledger.set(
      'hash_down',
      Object.assign(new Error('socket hang up'), { response: { status: 503 } })
    );

    await expect(pollStellarConfirmations(deps)).rejects.toThrow('socket hang up');
    expect(db.tips.find((t) => t.id === 'tip_0')?.status).toBe('processing');
    expect(db.tips.find((t) => t.id === 'tip_1')?.status).toBe('confirmed');
  });
});

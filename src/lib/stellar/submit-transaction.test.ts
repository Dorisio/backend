import {
  Account,
  Asset,
  Keypair,
  Networks,
  NotFoundError,
  Transaction,
} from '@stellar/stellar-sdk';
import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { applyAssetFee, processStellarSubmission } from './submit-transaction';
import { stellarBackoffDelayMs } from '../stellar-submission-queue';
import { CircuitBreaker, CircuitOpenError } from '../circuit-breaker/circuit-breaker';
import { isHorizonOutage, withHorizonCircuitBreaker } from '../circuit-breaker/horizon';

type Row = Record<string, any>;

const signer = Keypair.random();
const creatorWallet = Keypair.random().publicKey();
const issuer = Keypair.random().publicKey();

function setup(tipOverrides: Row = {}, feeBps = 100) {
  const tip: Row = {
    id: 'tip_1',
    creatorId: 'creator_1',
    amount: 10,
    assetCode: 'USDC',
    assetIssuer: issuer,
    assetDecimals: 7,
    status: 'pending',
    transactionHash: null,
    version: 0,
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    ...tipOverrides,
  };

  const prisma: any = {
    tip: {
      findUnique: async () => ({
        ...tip,
        creator: { userId: 'user_creator_1' },
        asset: { feeBps },
      }),
      update: async ({ data }: any) => Object.assign(tip, data),
      updateMany: async ({ where, data }: any) => {
        if (where.status && tip.status !== where.status) return { count: 0 };
        const { version, ...rest } = data;
        Object.assign(tip, rest);
        if (version?.increment) tip.version += version.increment;
        return { count: 1 };
      },
    },
    wallet: {
      findFirst: async ({ where }: any) =>
        where.userId === 'user_creator_1' && where.verified ? { publicKey: creatorWallet } : null,
    },
  };

  const submitted: Transaction[] = [];
  const ledger = new Map<string, { successful: boolean }>();
  const horizon: any = {
    loadAccount: vi.fn(async (id: string) => new Account(id, '100')),
    fetchBaseFee: vi.fn(async () => 100),
    submitTransaction: vi.fn(async (tx: Transaction) => {
      submitted.push(tx);
      return { hash: tx.hash().toString('hex'), successful: true };
    }),
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async () => {
          const record = ledger.get(hash);
          if (!record) throw new NotFoundError('Not Found', {});
          return { hash, ...record };
        },
      }),
    }),
  };

  const deps = {
    prisma,
    horizon,
    signer,
    networkPassphrase: Networks.TESTNET,
    now: () => new Date('2026-12-01T00:10:00Z'),
  };
  const job = { tipId: 'tip_1' } as any;
  return { tip, deps, horizon, submitted, ledger, job };
}

function horizonError(status: number, transaction?: string) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: {
      status,
      data: transaction ? { extras: { result_codes: { transaction, operations: [] } } } : {},
    },
  });
}

const first = { attemptsMade: 0, maxAttempts: 5 };

describe('applyAssetFee', () => {
  it('deducts feeBps from the payment', () => {
    expect(applyAssetFee(10, 100, 7)).toEqual({ netAmount: '9.9000000', feeAmount: '0.1000000' });
    expect(applyAssetFee(10, 0, 7)).toEqual({ netAmount: '10.0000000', feeAmount: '0.0000000' });
    expect(applyAssetFee(1, 250, 2)).toEqual({ netAmount: '0.97', feeAmount: '0.03' });
  });

  it('rounds the fee up so the creator is never overpaid', () => {
    expect(applyAssetFee(0.0000003, 5000, 7)).toEqual({
      netAmount: '0.0000001',
      feeAmount: '0.0000002',
    });
  });
});

describe('stellarBackoffDelayMs', () => {
  it('doubles from 2s and caps at 32s', () => {
    expect([1, 2, 3, 4, 5, 6].map(stellarBackoffDelayMs)).toEqual([
      2_000, 4_000, 8_000, 16_000, 32_000, 32_000,
    ]);
  });
});

describe('processStellarSubmission', () => {
  it('builds, signs and submits the payment, then stores the hash on the tip', async () => {
    const { tip, deps, horizon, submitted, job } = setup();

    const result = await processStellarSubmission(job, first, deps);

    expect(horizon.loadAccount).toHaveBeenCalledWith(signer.publicKey());
    expect(submitted).toHaveLength(1);
    const tx = submitted[0];
    expect(tx.source).toBe(signer.publicKey());
    expect(tx.fee).toBe('100');
    expect(tx.networkPassphrase).toBe(Networks.TESTNET);
    expect(tx.operations).toHaveLength(1);
    const op = tx.operations[0] as any;
    expect(op.type).toBe('payment');
    expect(op.destination).toBe(creatorWallet);
    expect(op.amount).toBe('9.9000000');
    expect((op.asset as Asset).equals(new Asset('USDC', issuer))).toBe(true);
    expect(signer.verify(tx.hash(), tx.signatures[0].signature())).toBe(true);
    expect(Number(tx.timeBounds?.maxTime)).toBeGreaterThan(0);

    const hash = tx.hash().toString('hex');
    expect(result).toEqual({
      transactionHash: hash,
      netAmount: '9.9000000',
      feeAmount: '0.1000000',
    });
    expect(tip).toMatchObject({ status: 'processing', transactionHash: hash, version: 1 });
  });

  it('pays native XLM when the tip asset has no issuer', async () => {
    const { deps, submitted, job } = setup({ assetCode: 'XLM', assetIssuer: null }, 0);

    await processStellarSubmission(job, first, deps);

    expect(((submitted[0].operations[0] as any).asset as Asset).isNative()).toBe(true);
  });

  it('rethrows network errors for retry and keeps the tip pending', async () => {
    const { tip, deps, horizon, job } = setup();
    horizon.submitTransaction.mockRejectedValueOnce(horizonError(504));

    await expect(processStellarSubmission(job, first, deps)).rejects.not.toBeInstanceOf(
      UnrecoverableError
    );
    expect(tip.status).toBe('pending');
    expect(tip.transactionHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('treats a bad sequence number as retryable', async () => {
    const { tip, deps, horizon, job } = setup();
    horizon.submitTransaction.mockRejectedValueOnce(horizonError(400, 'tx_bad_seq'));

    await expect(processStellarSubmission(job, first, deps)).rejects.not.toBeInstanceOf(
      UnrecoverableError
    );
    expect(tip.status).toBe('pending');
  });

  it('fails the tip without retrying when Horizon rejects the transaction', async () => {
    const { tip, deps, horizon, job } = setup();
    horizon.submitTransaction.mockRejectedValueOnce(horizonError(400, 'tx_failed'));

    await expect(processStellarSubmission(job, first, deps)).rejects.toBeInstanceOf(
      UnrecoverableError
    );
    expect(tip.status).toBe('failed');
  });

  it('marks the tip failed after the last attempt', async () => {
    const { tip, deps, horizon, job } = setup();
    horizon.submitTransaction.mockRejectedValueOnce(horizonError(503));

    await expect(
      processStellarSubmission(job, { attemptsMade: 4, maxAttempts: 5 }, deps)
    ).rejects.toThrow();
    expect(tip.status).toBe('failed');
  });

  it('fails permanently when the creator has no verified wallet', async () => {
    const { tip, deps, horizon, job } = setup();
    deps.prisma.wallet.findFirst = async () => null;

    await expect(processStellarSubmission(job, first, deps)).rejects.toBeInstanceOf(
      UnrecoverableError
    );
    expect(horizon.submitTransaction).not.toHaveBeenCalled();
    expect(tip.status).toBe('failed');
  });

  it('does not pay twice when a previous attempt already landed', async () => {
    const { tip, deps, horizon, ledger, job } = setup({ transactionHash: 'a'.repeat(64) });
    ledger.set('a'.repeat(64), { successful: true });

    const result = await processStellarSubmission(job, { attemptsMade: 1, maxAttempts: 5 }, deps);

    expect(result).toEqual({ transactionHash: 'a'.repeat(64) });
    expect(horizon.submitTransaction).not.toHaveBeenCalled();
    expect(tip.status).toBe('processing');
  });

  it('waits for an unseen previous transaction to expire before rebuilding', async () => {
    const { deps, horizon, job } = setup({
      transactionHash: 'b'.repeat(64),
      updatedAt: new Date('2026-12-01T00:09:50Z'),
    });

    await expect(
      processStellarSubmission(job, { attemptsMade: 1, maxAttempts: 5 }, deps)
    ).rejects.toThrow(/may still land/);
    expect(horizon.submitTransaction).not.toHaveBeenCalled();
  });

  it('rebuilds once an unseen previous transaction has expired', async () => {
    const { tip, deps, submitted, job } = setup({ transactionHash: 'c'.repeat(64) });

    await processStellarSubmission(job, { attemptsMade: 1, maxAttempts: 5 }, deps);

    expect(submitted).toHaveLength(1);
    expect(tip.transactionHash).toBe(submitted[0].hash().toString('hex'));
    expect(tip.status).toBe('processing');
  });

  it('skips tips that are no longer pending', async () => {
    const { deps, horizon, job } = setup({ status: 'processing', transactionHash: 'd'.repeat(64) });

    expect(await processStellarSubmission(job, first, deps)).toEqual({
      transactionHash: 'd'.repeat(64),
    });
    expect(horizon.submitTransaction).not.toHaveBeenCalled();
  });

  it('defers without failing the tip while the Horizon circuit is open', async () => {
    const { tip, deps, horizon, submitted, job } = setup();
    const breaker = new CircuitBreaker({
      name: 'stellar-submit-test',
      failureThreshold: 0.5,
      successThreshold: 2,
      resetTimeoutMs: 30_000,
      timeoutMs: 0,
      rollingWindowMs: 60_000,
      volumeThreshold: 1,
      isFailure: isHorizonOutage,
    });
    horizon.loadAccount.mockRejectedValueOnce(horizonError(503));
    const protectedDeps = { ...deps, horizon: withHorizonCircuitBreaker(horizon, breaker) };

    await expect(processStellarSubmission(job, first, protectedDeps)).rejects.toThrow('503');
    expect(breaker.currentState).toBe('OPEN');

    const calls = horizon.loadAccount.mock.calls.length;
    await expect(processStellarSubmission(job, { attemptsMade: 1, maxAttempts: 5 }, protectedDeps)).rejects.toBeInstanceOf(CircuitOpenError);
    await expect(processStellarSubmission(job, { attemptsMade: 1, maxAttempts: 5 }, protectedDeps)).rejects.not.toBeInstanceOf(UnrecoverableError);
    expect(horizon.loadAccount.mock.calls.length).toBe(calls);
    expect(submitted).toHaveLength(0);
    expect(tip.status).toBe('pending');
  });
});

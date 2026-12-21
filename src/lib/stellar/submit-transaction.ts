import type { PrismaClient } from '@prisma/client';
import { Asset, Horizon, Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';
import { getConfig } from '../../config/loader';
import { logger } from '../../utils/logger';
import { CircuitBreaker } from '../circuit-breaker';
import {
  STELLAR_SUBMISSION_QUEUE,
  stellarBackoffDelayMs,
  type StellarSubmissionJobData,
} from '../stellar-submission-queue';
import { horizonErrorInfo, isHorizonNotFound, isPermanentSubmissionError } from './horizon-errors';

/** Signed transactions expire after this many seconds if they never reach a ledger. */
export const STELLAR_TX_TIMEOUT_SECONDS = 20;
/** Extra wait past expiry before a lost transaction is rebuilt. */
const RESUBMIT_GRACE_MS = 5_000;
/** Stellar amounts carry at most 7 decimal places. */
const STELLAR_MAX_DECIMALS = 7;

export type SubmissionPrisma = Pick<PrismaClient, 'tip' | 'wallet'>;
export type SubmissionHorizon = Pick<
  Horizon.Server,
  'loadAccount' | 'fetchBaseFee' | 'submitTransaction' | 'transactions'
>;

export interface StellarSubmissionDeps {
  prisma: SubmissionPrisma;
  horizon: SubmissionHorizon;
  signer: Keypair;
  networkPassphrase: string;
  now?: () => Date;
  circuitBreaker?: CircuitBreaker;
}

export interface SubmissionAttempt {
  /** Attempts that already failed before this one. */
  attemptsMade: number;
  maxAttempts: number;
}

export interface SubmissionResult {
  transactionHash: string;
  /** Amount paid to the creator after the asset fee. */
  netAmount: string;
  feeAmount: string;
}

interface TipForSubmission {
  id: string;
  amount: number;
  assetCode: string;
  assetIssuer: string | null;
  assetDecimals: number;
  status: string;
  transactionHash: string | null;
  updatedAt: Date;
  creator: { userId: string };
  asset: { feeBps: number } | null;
}

/** Splits a tip into the creator's payment and the asset fee (feeBps of the amount). */
export function applyAssetFee(
  amount: number,
  feeBps: number,
  decimals: number
): { netAmount: string; feeAmount: string } {
  const places = Math.min(Math.max(decimals, 0), STELLAR_MAX_DECIMALS);
  const scale = 10 ** places;
  const grossUnits = Math.round(amount * scale);
  const feeUnits = Math.ceil(Number(((grossUnits * feeBps) / 10_000).toFixed(6)));
  const netUnits = grossUnits - feeUnits;
  return {
    netAmount: (netUnits / scale).toFixed(places),
    feeAmount: (feeUnits / scale).toFixed(places),
  };
}

function paymentAsset(tip: TipForSubmission): Asset {
  if (!tip.assetIssuer) {
    if (tip.assetCode.toUpperCase() === 'XLM') return Asset.native();
    throw new UnrecoverableError(`Asset ${tip.assetCode} has no issuer`);
  }

  return new Asset(tip.assetCode, tip.assetIssuer);
}

function executeHorizonCall<T>(
  deps: StellarSubmissionDeps,
  operation: () => Promise<T>
): Promise<T> {
  return deps.circuitBreaker ? deps.circuitBreaker.execute(operation) : operation();
}

async function buildSignedPayment(tip: TipForSubmission, deps: StellarSubmissionDeps) {
  const wallet = await deps.prisma.wallet.findFirst({
    where: { userId: tip.creator.userId, verified: true },
    select: { publicKey: true },
  });
  if (!wallet) throw new UnrecoverableError(`Creator of tip ${tip.id} has no verified wallet`);

  const { netAmount, feeAmount } = applyAssetFee(
    tip.amount,
    tip.asset?.feeBps ?? 0,
    tip.assetDecimals
  );
  if (Number(netAmount) <= 0) {
    throw new UnrecoverableError(`Tip ${tip.id} amount does not cover the asset fee`);
  }

  const source = await executeHorizonCall(deps, () =>
    deps.horizon.loadAccount(deps.signer.publicKey())
  );
  const baseFee = await executeHorizonCall(deps, () => deps.horizon.fetchBaseFee());

  const transaction = new TransactionBuilder(source, {
    fee: String(baseFee),
    networkPassphrase: deps.networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: wallet.publicKey,
        asset: paymentAsset(tip),
        amount: netAmount,
      })
    )
    .setTimeout(STELLAR_TX_TIMEOUT_SECONDS)
    .build();
  transaction.sign(deps.signer);

  return { transaction, hash: transaction.hash().toString('hex'), netAmount, feeAmount };
}

async function markSubmitted(prisma: SubmissionPrisma, tipId: string, transactionHash: string) {
  await prisma.tip.updateMany({
    where: { id: tipId, status: 'pending' },
    data: { status: 'processing', transactionHash, version: { increment: 1 } },
  });
}

async function findTransaction(deps: StellarSubmissionDeps, hash: string) {
  try {
    return await executeHorizonCall(deps, () =>
      deps.horizon.transactions().transaction(hash).call()
    );
  } catch (error) {
    if (isHorizonNotFound(error)) return null;
    throw error;
  }
}

/**
 * Builds, signs and submits the Stellar payment for a pending tip.
 *
 * The signed transaction's hash is stored on the tip before it is sent. If an
 * attempt dies after Horizon accepted the transaction (timeout, crash), the
 * retry finds that hash on the ledger instead of paying the creator twice, and
 * only rebuilds once the old transaction's time bound has passed.
 */
export async function processStellarSubmission(
  data: StellarSubmissionJobData,
  attempt: SubmissionAttempt,
  deps: StellarSubmissionDeps
): Promise<SubmissionResult | { transactionHash: string }> {
  const now = deps.now ?? (() => new Date());
  const tip = (await deps.prisma.tip.findUnique({
    where: { id: data.tipId },
    include: { creator: { select: { userId: true } }, asset: { select: { feeBps: true } } },
  })) as TipForSubmission | null;
  if (!tip) throw new UnrecoverableError(`Tip ${data.tipId} not found`);

  if (tip.status !== 'pending') {
    if (tip.status === 'processing' && tip.transactionHash) {
      return { transactionHash: tip.transactionHash };
    }
    throw new UnrecoverableError(`Tip ${tip.id} is ${tip.status}, not pending`);
  }

  try {
    if (tip.transactionHash) {
      const previous = await findTransaction(deps, tip.transactionHash);
      if (previous?.successful) {
        await markSubmitted(deps.prisma, tip.id, tip.transactionHash);
        return { transactionHash: tip.transactionHash };
      }
      if (previous) {
        throw new UnrecoverableError(`Transaction ${tip.transactionHash} failed on the ledger`);
      }
      const expiresAt =
        tip.updatedAt.getTime() + STELLAR_TX_TIMEOUT_SECONDS * 1_000 + RESUBMIT_GRACE_MS;
      if (now().getTime() < expiresAt) {
        throw new Error(`Transaction ${tip.transactionHash} may still land; retrying later`);
      }
    }

    const { transaction, hash, netAmount, feeAmount } = await buildSignedPayment(tip, deps);
    await deps.prisma.tip.update({ where: { id: tip.id }, data: { transactionHash: hash } });
    await executeHorizonCall(deps, () => deps.horizon.submitTransaction(transaction));
    await markSubmitted(deps.prisma, tip.id, hash);

    logger.info(
      { tipId: tip.id, requestId: data.requestId, transactionHash: hash, netAmount, feeAmount },
      'Tip submitted to Stellar'
    );
    return { transactionHash: hash, netAmount, feeAmount };
  } catch (error) {
    const permanent = error instanceof UnrecoverableError || isPermanentSubmissionError(error);
    const lastAttempt = attempt.attemptsMade + 1 >= attempt.maxAttempts;
    logger.error(
      {
        tipId: tip.id,
        requestId: data.requestId,
        attempt: attempt.attemptsMade + 1,
        permanent,
        ...horizonErrorInfo(error),
      },
      'Stellar submission failed'
    );
    if (permanent || lastAttempt) {
      await deps.prisma.tip.updateMany({
        where: { id: tip.id, status: 'pending' },
        data: { status: 'failed', version: { increment: 1 } },
      });
    }
    if (permanent && !(error instanceof UnrecoverableError)) {
      throw new UnrecoverableError(error instanceof Error ? error.message : String(error));
    }
    throw error;
  }
}

export function createStellarSubmissionWorker(
  deps: StellarSubmissionDeps,
  connection: ConnectionOptions
): Worker<StellarSubmissionJobData> {
  const cfg = getConfig();
  const workerDeps: StellarSubmissionDeps = {
    ...deps,
    circuitBreaker:
      deps.circuitBreaker ??
      (cfg.STELLAR_CIRCUIT_BREAKER_ENABLED
        ? new CircuitBreaker('stellar-horizon', {
            failureThreshold: cfg.CIRCUIT_BREAKER_VOLUME_THRESHOLD,
            resetTimeoutMs: cfg.CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
            successThreshold: cfg.CIRCUIT_BREAKER_SUCCESS_THRESHOLD,
            timeoutMs: cfg.CIRCUIT_BREAKER_TIMEOUT_MS,
          })
        : undefined),
  };
  return new Worker<StellarSubmissionJobData>(
    STELLAR_SUBMISSION_QUEUE,
    (job) =>
      processStellarSubmission(
        job.data,
        { attemptsMade: job.attemptsMade, maxAttempts: job.opts.attempts ?? 1 },
        workerDeps
      ),
    { connection, settings: { backoffStrategy: stellarBackoffDelayMs } }
  );
}

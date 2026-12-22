import type { Horizon } from '@stellar/stellar-sdk';

export const STELLAR_XLM_STROOPS = 10_000_000;

export function calculateStellarTransactionFee(
  baseFeeStroops: number,
  operationCount = 1
): number {
  if (!Number.isInteger(baseFeeStroops) || baseFeeStroops <= 0) {
    throw new Error('base fee must be a positive integer');
  }
  if (!Number.isInteger(operationCount) || operationCount <= 0) {
    throw new Error('operation count must be a positive integer');
  }
  return (baseFeeStroops * operationCount) / STELLAR_XLM_STROOPS;
}

export async function estimateStellarTransactionFee(
  horizon: Pick<Horizon.Server, 'fetchBaseFee'>,
  operationCount = 1
): Promise<number> {
  const baseFee = await horizon.fetchBaseFee();
  return calculateStellarTransactionFee(baseFee, operationCount);
}

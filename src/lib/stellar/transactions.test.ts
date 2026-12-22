import { describe, expect, it } from 'vitest';
import {
  calculateStellarTransactionFee,
  estimateStellarTransactionFee,
} from './transactions';

describe('Stellar transaction fee', () => {
  it('converts base fee stroops for the operation count', () => {
    expect(calculateStellarTransactionFee(100, 1)).toBe(0.00001);
    expect(calculateStellarTransactionFee(100, 2)).toBe(0.00002);
  });

  it('uses the current Horizon base fee', async () => {
    await expect(
      estimateStellarTransactionFee({ fetchBaseFee: async () => 250 })
    ).resolves.toBe(0.000025);
  });
});

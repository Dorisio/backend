import { describe, expect, it } from 'vitest';
import { applyFeeBps, calculateAssetFee } from './assets';

describe('asset fee helpers', () => {
  it('calculates fee in basis points', () => {
    expect(calculateAssetFee(100, 250)).toBe(2.5);
  });

  it('applies fee to the submitted amount', () => {
    expect(applyFeeBps(100, 250)).toBe(97.5);
  });

  it('rejects invalid values', () => {
    expect(() => applyFeeBps(-1, 100)).toThrow();
    expect(() => applyFeeBps(100, -1)).toThrow();
  });
});

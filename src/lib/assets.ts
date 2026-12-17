export function applyFeeBps(amount: number, feeBps: number): number {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('amount must be a non-negative number');
  }
  if (!Number.isInteger(feeBps) || feeBps < 0) {
    throw new Error('feeBps must be a non-negative integer');
  }
  return amount - (amount * feeBps) / 10_000;
}

export function calculateAssetFee(amount: number, feeBps: number): number {
  if (!Number.isFinite(amount) || amount < 0) throw new Error('invalid amount');
  if (!Number.isInteger(feeBps) || feeBps < 0) throw new Error('invalid feeBps');
  return (amount * feeBps) / 10_000;
}

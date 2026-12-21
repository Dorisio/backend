export type BulkOperationAction = 'freeze-creators' | 'flag-wallets' | 'verify-creators' | 'unfreeze';

export interface BulkOperationInput {
  action: BulkOperationAction;
  targetIds: string[];
  reason?: string;
}

/** Split an admin request into bounded batches before queueing work. */
export function chunkBulkOperation(
  operation: BulkOperationInput,
  batchSize = 1_000,
): BulkOperationInput[] {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError('batchSize must be a positive integer');
  }
  const chunks: BulkOperationInput[] = [];
  for (let offset = 0; offset < operation.targetIds.length; offset += batchSize) {
    chunks.push({ ...operation, targetIds: operation.targetIds.slice(offset, offset + batchSize) });
  }
  return chunks;
}

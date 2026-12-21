/** Split identifiers into bounded batches for Prisma `findMany` calls. */
export function batchIds(ids: readonly string[], batchSize = 500): string[][] {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError('batchSize must be a positive integer');
  }
  const batches: string[][] = [];
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    batches.push([...ids.slice(offset, offset + batchSize)]);
  }
  return batches;
}

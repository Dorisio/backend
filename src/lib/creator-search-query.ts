export interface CreatorSearchQuery {
  term: string;
  limit: number;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/** Normalize user input before it reaches a full-text creator search. */
export function parseCreatorSearchQuery(input: Record<string, unknown>): CreatorSearchQuery | null {
  if (typeof input.q !== 'string' || input.q.trim().length === 0) return null;
  const rawLimit = input.limit === undefined ? DEFAULT_LIMIT : Number(input.limit);
  if (!Number.isInteger(rawLimit) || rawLimit < 1) return null;
  return { term: input.q.trim().slice(0, 120), limit: Math.min(rawLimit, MAX_LIMIT) };
}

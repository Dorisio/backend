import { timingSafeEqual } from 'node:crypto';

/** Validate an X-Internal-Key value against INTERNAL_SERVICE_API_KEYS. */
export function isInternalServiceKey(value: unknown, configured = process.env.INTERNAL_SERVICE_API_KEYS): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  const candidates = (configured ?? '').split(',').map((key) => key.trim()).filter(Boolean);
  const incoming = Buffer.from(value);
  return candidates.some((candidate) => {
    const expected = Buffer.from(candidate);
    return expected.length === incoming.length && timingSafeEqual(expected, incoming);
  });
}

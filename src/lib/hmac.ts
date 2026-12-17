import { createHmac, timingSafeEqual } from 'node:crypto';

export function computeHmacSha256(secret: string, payload: string | Buffer): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyHmacSha256(
  secret: string,
  payload: string | Buffer,
  signature: string | undefined,
): boolean {
  if (!signature) return false;
  const normalized = signature.replace(/^sha256=/i, '').trim();
  if (!/^[a-f0-9]{64}$/i.test(normalized)) return false;

  const expected = Buffer.from(computeHmacSha256(secret, payload), 'hex');
  const received = Buffer.from(normalized, 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

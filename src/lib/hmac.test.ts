import { describe, expect, it } from 'vitest';
import { computeHmacSha256, verifyHmacSha256 } from './hmac';

describe('HMAC-SHA256 verification', () => {
  it('accepts the correct signature', () => {
    const payload = '{"type":"tip.created"}';
    const signature = computeHmacSha256('secret', payload);
    expect(verifyHmacSha256('secret', payload, `sha256=${signature}`)).toBe(true);
  });

  it('rejects missing or modified signatures', () => {
    expect(verifyHmacSha256('secret', '{}', undefined)).toBe(false);
    expect(verifyHmacSha256('secret', '{}', '0'.repeat(64))).toBe(false);
  });
});

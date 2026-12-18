import { describe, expect, it } from 'vitest';
import { paymentCursorCodec } from './payment-cursor';

describe('payment cursor signing', () => {
  const secret = 'local-test-secret-for-pagination';
  const creator = paymentCursorCodec(secret, 'creator:abc');

  it('round trips a cursor using the same key and listing', () => {
    const token = creator.encode('tip_123');
    expect(paymentCursorCodec(secret, 'creator:abc').decode(token)).toBe('tip_123');
  });

  it('rejects invalid inputs as bad requests', () => {
    for (const value of ['', 'not-a-cursor', 'x'.repeat(513)]) {
      expect(() => creator.decode(value)).toThrow(
        expect.objectContaining({ statusCode: 400 })
      );
    }
  });

  it('rejects tokens signed by a different key or issued for a different listing', () => {
    const token = creator.encode('tip_123');
    const otherOwner = paymentCursorCodec(secret, 'creator:def');
    const otherKey = paymentCursorCodec('another-local-test-secret', 'creator:abc');
    expect(() => otherOwner.decode(token)).toThrow('Invalid pagination cursor');
    expect(() => otherKey.decode(token)).toThrow('Invalid pagination cursor');
  });
});

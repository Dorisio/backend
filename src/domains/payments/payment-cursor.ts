import { createHmac, timingSafeEqual } from 'node:crypto';
import { ValidationError } from '../../utils/errors';

const tokenPattern = /^v1\.([A-Za-z0-9_-]{1,342})\.([A-Za-z0-9_-]{43})$/;
const idPattern = /^[A-Za-z0-9_-]{1,256}$/;

/** Issue cursors for one listing and owner, independently of other signed tokens. */
export function paymentCursorCodec(secret: string, scope: string) {
  const key = createHmac('sha256', secret).update('dorisio/payment-cursors/v1').digest();
  const sign = (encoded: string) =>
    createHmac('sha256', key).update(JSON.stringify([scope, encoded])).digest();

  return {
    encode(id: string): string {
      const encoded = Buffer.from(id, 'utf8').toString('base64url');
      return `v1.${encoded}.${sign(encoded).toString('base64url')}`;
    },

    decode(token: string): string {
      const invalid = () => new ValidationError('Invalid pagination cursor');
      if (typeof token !== 'string' || token.length > 390) throw invalid();
      const match = tokenPattern.exec(token);
      if (!match || match[0] !== token) throw invalid();

      const [, encoded, signature] = match;
      const bytes = Buffer.from(encoded, 'base64url');
      const supplied = Buffer.from(signature, 'base64url');
      const expected = sign(encoded);

      if (
        bytes.toString('base64url') !== encoded ||
        supplied.toString('base64url') !== signature ||
        supplied.length !== expected.length ||
        !timingSafeEqual(supplied, expected)
      ) throw invalid();

      const id = bytes.toString('utf8');
      if (!idPattern.test(id) || Buffer.from(id, 'utf8').toString('base64url') !== encoded) {
        throw invalid();
      }
      return id;
    },
  };
}

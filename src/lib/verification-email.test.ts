import { describe, expect, it, vi } from 'vitest';
import { createVerificationEmailSender } from './verification-email';
import { EnvSchemaObject } from '../config/schema';

describe('verification email configuration', () => {
  it.each(['0', '-1', '1.5', '60seconds', '604801'])('rejects invalid lifetime %s', (value) => {
    expect(EnvSchemaObject.safeParse({ EMAIL_VERIFICATION_TTL_SECONDS: value }).success).toBe(
      false
    );
  });

  it.each(['not-a-url', 'javascript:alert(1)', 'ftp://example.com'])(
    'rejects non-HTTP verification base %s',
    (value) => {
      expect(EnvSchemaObject.safeParse({ EMAIL_VERIFICATION_BASE_URL: value }).success).toBe(false);
    }
  );

  it('defaults to 24 hours', () => {
    expect(EnvSchemaObject.parse({}).EMAIL_VERIFICATION_TTL_SECONDS).toBe(86400);
  });

  it.each([{ EMAIL_FROM: undefined }, { SENDGRID_API_KEY: undefined }])(
    'requires provider credentials and sender before sending',
    async (missing) => {
      const fetcher = vi.fn();
      const send = createVerificationEmailSender(
        {
          SENDGRID_API_KEY: 'test-key',
          EMAIL_FROM: 'hello@dorisio.example',
          EMAIL_VERIFICATION_BASE_URL: 'https://api.dorisio.example',
          ...missing,
        },
        fetcher
      );
      await expect(
        send({ email: 'user@example.com', token: 'a'.repeat(64), expiresAt: new Date() })
      ).rejects.toThrow('not configured');
      expect(fetcher).not.toHaveBeenCalled();
    }
  );
});

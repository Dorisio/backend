import type { EnvConfig } from '../config/schema';

export interface VerificationEmail {
  email: string;
  token: string;
  expiresAt: Date;
}

export type VerificationEmailSender = (message: VerificationEmail) => Promise<void>;

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]
  );
}

/** The raw token only leaves the service in the email, never in API responses or logs. */
export function createVerificationEmailSender(
  config: Pick<EnvConfig, 'SENDGRID_API_KEY' | 'EMAIL_FROM' | 'EMAIL_VERIFICATION_BASE_URL'>,
  send: typeof fetch = fetch
): VerificationEmailSender {
  return async ({ email, token, expiresAt }) => {
    if (!config.SENDGRID_API_KEY || !config.EMAIL_FROM) {
      throw new Error('Verification email delivery is not configured');
    }

    const link = new URL(
      `/api/v1/auth/verify-email/${encodeURIComponent(token)}`,
      config.EMAIL_VERIFICATION_BASE_URL
    ).toString();
    const expiry = expiresAt.toISOString();
    const response = await send('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.SENDGRID_API_KEY}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({
        personalizations: [{ to: [{ email }] }],
        from: { email: config.EMAIL_FROM, name: 'Dorisio' },
        subject: 'Verify your Dorisio email address',
        content: [
          {
            type: 'text/plain',
            value: `Welcome to Dorisio!\n\nVerify your email: ${link}\n\nThis single-use link expires at ${expiry}. If you did not request this email, you can ignore it.`,
          },
          {
            type: 'text/html',
            value: `<h1>Dorisio</h1><p>Welcome to Dorisio!</p><p><a href="${escapeHtml(link)}">Verify your email address</a></p><p>This single-use link expires at ${expiry}.</p><p>If you did not request this email, you can ignore it.</p>`,
          },
        ],
        tracking_settings: { click_tracking: { enable: false, enable_text: false } },
      }),
    });
    if (response.status !== 202) {
      // Provider response bodies can contain recipient data; do not propagate them.
      throw new Error('Verification email provider rejected the message');
    }
  };
}

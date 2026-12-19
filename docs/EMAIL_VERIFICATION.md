# Signup email verification

`POST /api/v1/auth/register` accepts `email`, `password` (8 characters minimum,
72 UTF-8 bytes maximum), and optional `name`. It normalizes the email, hashes the
password, and creates an unverified user and a verification token in one
transaction. The response contains only public user fields, `verificationRequired`,
and `verificationEmailSent`; it does not issue a login session.

Configure the existing `SENDGRID_API_KEY` and `EMAIL_FROM` (a SendGrid-verified
sender) plus `EMAIL_VERIFICATION_BASE_URL`, the public **backend origin**, for
example `https://api.example.com`. Delivery uses the
[SendGrid Mail Send API](https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send)
and a Dorisio-branded plain-text/HTML message. A 202 from SendGrid means the
provider accepted the message, not that inbox delivery has been confirmed.

The link calls `GET /api/v1/auth/verify-email/:token`. Tokens expire after 24 hours
by default; `EMAIL_VERIFICATION_TTL_SECONDS` configures this from 1 to 604800
seconds. Only a SHA-256 digest is stored in `VerificationToken.token`. Verification
checks the token's user and current email, atomically marks the token used and
the user verified, and writes an `email.verified` AuditLog entry. Invalid, expired,
used, or obsolete-email tokens receive 400. HEAD requests do not consume tokens.
Responses disable caching; the route's request logger redacts the token URL.
Configure reverse-proxy/access logs to redact this URL too.

Signup commits before contacting SendGrid. Missing credentials, provider errors,
or a five-second timeout leave the account unverified and return
`verificationEmailSent: false` in the 201 response. The client should offer
`POST /api/v1/auth/resend-verification` with `{ "email": "user@example.com" }`.
Resend returns the same 202 response for unknown, verified, and unverified users.
Existing links remain valid until expiry, but once the user is verified no other
link can verify them again. Signup, resend and verification share a limit of 10
requests per IP per 15 minutes in each server process.

Audit events record `email.verification.requested`, `email.verification.sent`,
`email.verification.delivery_failed`, and `email.verified`, without tokens or
passwords. Delivery-outcome audit failures are logged without changing the
provider result; the verification audit write is part of the database transaction.

`FEATURE_EMAIL_VERIFICATION=false` disables issuing and emailing signup/resend
tokens. It does not claim that a user's email is verified, and links already
issued can still be redeemed. No login restrictions are introduced by this change.
Email configuration and token lifetime changes require a server restart.

## Tests

`pnpm test:run src/routes/email-verification.test.ts` exercises the HTTP signup,
captured SendGrid payload/link, and verification flow. It uses an in-memory
transaction fixture and a fake provider; it does not send real email or replace
a PostgreSQL concurrency/deployment check. It also covers expiry, replay,
changed addresses, lost claims, rollback, resend, delivery failures, validation,
rate limiting, and token redaction.

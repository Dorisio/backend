# Runbook: payment processing down

## Symptoms

- `DorisioPaymentProcessingDown` — more than 20% of tip submissions failing
  for ten minutes (critical)
- `DorisioPaymentSubmissionsAbsent` — no submissions recorded for thirty
  minutes while the backend was up (warning; confirm traffic first)
- Diagnostics report: `paymentFailures` counter above zero, or payment error
  codes (`PAYMENT_DECLINED`, `PAYMENT_NOT_FOUND`, `INSUFFICIENT_FUNDS`)
  dominating recent logs

## Automated first pass

Run `pnpm diagnostics`. It reports the payment failure/success counters
(`dorisio_payment_submissions_total`), the 5xx count, wallet-flag blocks
context, and the top error codes from recent logs, each mapped to this
runbook when payment-related.

## Immediate actions

1. Identify the failure class from the report's error codes:
   - `INSUFFICIENT_FUNDS` — user-side or wallet balance issue, not an outage.
   - `PAYMENT_DECLINED` — upstream Stellar path; check Horizon/RPC status
     next, then recent configuration changes to fees or asset issuers.
   - `DUPLICATE_PAYMENT` — idempotency replay behaving as designed; verify
     retries use the same `X-Idempotency-Key`.
2. Check Stellar Horizon/RPC availability and the wallet-flag queue
   (`GET /api/v1/moderation/wallet-flags` as an admin). Unresolved
   high/critical flags legitimately block payments — resolve the flag, not the
   code, when the block is justified.
3. If failures began with a deployment, roll back first and investigate
   afterwards.
4. Pause the payment worker or feature-flag the affected flow when losses are
   possible; resume only after verification below.

## Escalation

Payment unavailability is SEV-1 (see the severity table in
[../INCIDENT_RESPONSE.md](../INCIDENT_RESPONSE.md)). Page immediately; add the
service owner at +15 min and the security contact whenever credentials or
wallet keys may be involved (ladder step 4 in [./index.md](./index.md)).

## Verification and recovery

- Submit one safe end-to-end tip in the affected environment and confirm it
  reaches `completed`.
- `dorisio_payment_submissions_total{result="success"}` increases and the
  failure ratio alert clears; `pnpm diagnostics` shows no payment findings.
- Confirm queued webhook retries and settlement state drained before closing.

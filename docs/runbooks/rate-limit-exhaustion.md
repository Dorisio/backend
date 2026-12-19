# Runbook: rate limit exhaustion

## Symptoms

- `DorisioRateLimitExhaustion` — more than one 429 response per second,
  sustained for ten minutes
- Diagnostics report: `requests429` counter above zero or
  `RATE_LIMIT_EXCEEDED` among the top log error codes

## Automated first pass

Run `pnpm diagnostics`. The report separates 429 volume from 5xx volume, so
you can confirm this is throttling rather than server failure, and shows the
top error codes confirming client-side saturation.

## Immediate actions

1. Identify who is exhausting the limit: per-IP dimensions in the request
   logs, and whether a single integration lost its backoff (look for one
   caller dominating `/api/v1/tips` or discovery traffic).
2. Confirm probes are unaffected: `/health`, `/readiness`, and `/metrics` are
   rate-limit exempt by design (see `docs/RATE_LIMITING.md`); if they return
   429, the exemption regressed — roll back and fix the limiter config.
3. Tune limits only against the documented baselines and constraints in
   `docs/RATE_LIMITING.md`; do not raise limits to silence a noisy client.
4. For abusive callers, apply the documented blocking/mitigation steps rather
   than permanent limit increases, and record the decision in the incident.

## Escalation

Usually SEV-3 unless legitimate traffic is being throttled at scale — then
treat as SEV-2 and follow ladder steps 1–2 in [./index.md](./index.md).
Involve the security contact when the pattern looks like scraping or abuse
rather than a misconfigured client.

## Verification and recovery

- 429 rate falls below the alert threshold and `requests429` stops climbing in
  the next diagnostics report.
- Legitimate clients confirm retries succeed with the documented backoff and
  `Retry-After` handling.
- If limits were tuned, record the before/after baselines in the incident
  record for the post-incident review.

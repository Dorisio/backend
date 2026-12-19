import { Counter, Histogram } from 'prom-client';

/**
 * Shared application metrics. Anything declared here is collected by the
 * default prom-client registry, which `GET /metrics` already exposes, so route
 * modules do not need their own registries. These series back the alert rules
 * in `infra/monitoring/alerts.yml`:
 *
 * - `dorisio_request_duration_seconds` (labels: method, status) drives the
 *   5xx-rate, latency, and rate-limit-exhaustion alerts.
 * - `dorisio_payment_submissions_total` (labels: result) drives the payment
 *   processing alerts; the observed payment path is POST /api/v1/tips.
 * - `dorisio_rate_limited_requests_total` counts 429 responses regardless of
 *   which limiter produced them.
 */

const TIP_SUBMISSION_PATH = '/api/v1/tips';

export const requestDuration = new Histogram({
  name: 'dorisio_request_duration_seconds',
  help: 'Application request duration in seconds',
  labelNames: ['method', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
});

export const paymentSubmissions = new Counter({
  name: 'dorisio_payment_submissions_total',
  help: 'Payment submissions on the tip path, labelled by outcome',
  labelNames: ['result'],
});

export const rateLimitedRequests = new Counter({
  name: 'dorisio_rate_limited_requests_total',
  help: 'Requests rejected with HTTP 429 by any rate limiter',
});

export interface RequestOutcome {
  method: string;
  url: string;
  statusCode: number;
  durationMs: number;
}

/**
 * Records one finished request. Called from the onResponse profiling hook so
 * every route (present and future) is instrumented without per-route edits.
 */
export function recordRequestOutcome(outcome: RequestOutcome): void {
  const status = String(outcome.statusCode);
  const durationSeconds = Number.isFinite(outcome.durationMs) && outcome.durationMs > 0
    ? outcome.durationMs / 1000
    : 0;
  requestDuration.labels(outcome.method, status).observe(durationSeconds);

  if (outcome.statusCode === 429) {
    rateLimitedRequests.inc();
  }

  if (outcome.method === 'POST' && outcome.url.split('?')[0] === TIP_SUBMISSION_PATH) {
    paymentSubmissions.labels(outcome.statusCode < 400 ? 'success' : 'failure').inc();
  }
}

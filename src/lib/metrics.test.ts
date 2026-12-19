import { describe, expect, it } from 'vitest';
import { register } from 'prom-client';
import { recordRequestOutcome } from './metrics';

describe('shared application metrics', () => {
  it('records request durations, rate-limit rejections, and payment outcomes', async () => {
    recordRequestOutcome({ method: 'POST', url: '/api/v1/tips?idempotencyKey=1', statusCode: 201, durationMs: 120 });
    recordRequestOutcome({ method: 'POST', url: '/api/v1/tips', statusCode: 422, durationMs: 30 });
    recordRequestOutcome({ method: 'GET', url: '/api/v1/creators/discover', statusCode: 200, durationMs: 12 });
    recordRequestOutcome({ method: 'GET', url: '/api/v1/assets', statusCode: 429, durationMs: 2 });

    const exposition = await register.metrics();
    expect(exposition).toMatch(/dorisio_request_duration_seconds_bucket\{[^}]*le="0\.25"[^}]*method="POST"[^}]*status="201"[^}]*\}/);
    expect(exposition).toContain('dorisio_request_duration_seconds_count{method="GET",status="429"} 1');
    expect(exposition).toContain('dorisio_payment_submissions_total{result="success"} 1');
    expect(exposition).toContain('dorisio_payment_submissions_total{result="failure"} 1');
    expect(exposition).toContain('dorisio_rate_limited_requests_total 1');
    // Query strings must not fork payment-path detection.
    expect(exposition.match(/dorisio_payment_submissions_total\{result="success"\} \d+/g)?.length).toBe(1);
  });
});

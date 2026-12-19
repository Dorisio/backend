import { describe, expect, it } from 'vitest';
import {
  RUNBOOKS,
  analyzeLogs,
  parseMetricsExposition,
  runbookForAlert,
  runDiagnostics,
  sumStatusCount,
  sampleTotal,
} from './incident-diagnostics';

describe('runbook registry', () => {
  it('maps every alert that carries a runbook_url annotation', () => {
    expect(runbookForAlert('DorisioPaymentProcessingDown')?.slug).toBe('payment-processing');
    expect(runbookForAlert('DorisioRateLimitExhaustion')?.slug).toBe('rate-limit-exhaustion');
    expect(runbookForAlert('DorisioDatabasePoolWaiting')?.slug).toBe('database-slow');
    expect(runbookForAlert('DorisioBackendTargetMissing')?.slug).toBe('backend-down');
    expect(runbookForAlert('DorisioPostgresExporterMissing')?.slug).toBe('database');
    expect(runbookForAlert('UnknownAlert')).toBeNull();
  });
});

describe('metrics exposition parsing', () => {
  const exposition = [
    '# HELP dorisio_request_duration_seconds request duration',
    'dorisio_request_duration_seconds_count{method="POST",status="429"} 3',
    'dorisio_request_duration_seconds_count{method="POST",status="500"} 2',
    'dorisio_request_duration_seconds_count{method="GET",status="200"} 40',
    'dorisio_payment_submissions_total{result="failure"} 4',
    'dorisio_payment_submissions_total{result="success"} 7',
    'dorisio_rate_limited_requests_total 3',
    'dorisio_db_pool_waiting_clients 2',
    'dorisio_cache_hits_total 1',
    'dorisio_cache_misses_total 9',
  ].join('\n');

  it('parses labelled samples and sums by status', () => {
    const samples = parseMetricsExposition(exposition);
    expect(sumStatusCount(samples, 'dorisio_request_duration_seconds_count', /^5\d\d$/)).toBe(2);
    expect(sumStatusCount(samples, 'dorisio_request_duration_seconds_count', /^429$/)).toBe(3);
    expect(sampleTotal(samples, 'dorisio_payment_submissions_total', 'result', 'failure')).toBe(4);
    expect(sampleTotal(samples, 'dorisio_payment_submissions_total', 'result', 'success')).toBe(7);
    expect(sampleTotal(samples, 'dorisio_db_pool_waiting_clients')).toBe(2);
  });
});

describe('log analysis', () => {
  it('counts levels, timestamps, and recurring error codes', () => {
    const logs = [
      '{"level":30,"time":"2026-12-19T09:00:01.000Z","code":"RATE_LIMIT_EXCEEDED"}',
      '{"level":50,"time":"2026-12-19T09:00:02.000Z","code":"DATABASE_UNAVAILABLE"}',
      '{"level":50,"time":"2026-12-19T09:00:03.000Z","code":"DATABASE_UNAVAILABLE"}',
      '{"level":60,"time":"2026-12-19T09:00:04.000Z","code":"PAYMENT_DECLINED"}',
    ].join('\n');
    const analysis = analyzeLogs(logs);
    expect(analysis.totalLines).toBe(4);
    expect(analysis.errorLines).toBe(3);
    expect(analysis.fatalLines).toBe(1);
    expect(analysis.lastTimestamp).toBe('2026-12-19T09:00:04.000Z');
    expect(analysis.topErrorCodes[0]).toEqual({ code: 'DATABASE_UNAVAILABLE', count: 2 });
  });
});

describe('runDiagnostics', () => {
  const metricsText = [
    'dorisio_request_duration_seconds_count{method="POST",status="429"} 3',
    'dorisio_request_duration_seconds_count{method="POST",status="500"} 1',
    'dorisio_payment_submissions_total{result="failure"} 4',
    'dorisio_payment_submissions_total{result="success"} 6',
    'dorisio_db_pool_waiting_clients 2',
    'dorisio_cache_hits_total 1',
    'dorisio_cache_misses_total 9',
  ].join('\n');

  const healthyLogs = [
    '{"level":50,"time":"2026-12-19T09:00:01.000Z","code":"RATE_LIMIT_EXCEEDED"}',
    '{"level":50,"time":"2026-12-19T09:00:02.000Z","code":"DATABASE_UNAVAILABLE"}',
    '{"level":60,"time":"2026-12-19T09:00:03.000Z"}',
  ].join('\n');

  function makeFetch(statusOverrides: Record<string, number> = {}, metricsBody = metricsText) {
    return (async (url: string) => {
      if (url.endsWith('/metrics')) {
        return { ok: statusOverrides.metrics !== 500, status: statusOverrides.metrics ?? 200, text: async () => metricsBody } as never;
      }
      const status = url.endsWith('/health') ? statusOverrides.health ?? 200 : statusOverrides.readiness ?? 200;
      return { ok: status < 400, status, text: async () => '' } as never;
    }) as unknown as typeof fetch;
  }

  it('derives findings with runbook links from probes, metrics, and logs', async () => {
    const report = await runDiagnostics({
      baseUrl: 'http://backend.test/',
      fetchImpl: makeFetch(),
      logText: healthyLogs,
      now: () => new Date('2026-12-19T09:05:00.000Z'),
    });

    expect(report.baseUrl).toBe('http://backend.test');
    expect(report.generatedAt).toBe('2026-12-19T09:05:00.000Z');
    expect(report.metrics).toMatchObject({ requests429: 3, requests5xx: 1, paymentFailures: 4, paymentSuccesses: 6, dbPoolWaitingClients: 2 });
    expect(report.metrics.cacheHitRatio).toBeCloseTo(0.1);

    const slugs = report.findings.map((finding) => finding.runbook.slug);
    expect(slugs).toContain('payment-processing');
    expect(slugs).toContain('rate-limit-exhaustion');
    expect(slugs).toContain('database-slow');
    expect(slugs).toContain('backend-down'); // fatal log line
    for (const finding of report.findings) {
      expect(finding.runbook.url).toContain('docs/runbooks/');
    }
    expect(report.ok).toBe(false);
  });

  it('reports probe failures as a critical backend-down finding', async () => {
    const report = await runDiagnostics({
      baseUrl: 'http://backend.test',
      fetchImpl: makeFetch({ health: 503, readiness: 503, metrics: 500 }),
      now: () => new Date('2026-12-19T09:06:00.000Z'),
    });
    expect(report.checks.map((check) => check.ok)).toEqual([false, false, false]);
    const backend = report.findings.find((finding) => finding.runbook.slug === 'backend-down');
    expect(backend?.severity).toBe('critical');
    expect(report.ok).toBe(false);
  });

  it('passes when probes and signals are healthy', async () => {
    const cleanMetrics = [
      'dorisio_request_duration_seconds_count{method="GET",status="200"} 10',
      'dorisio_payment_submissions_total{result="success"} 5',
      'dorisio_cache_hits_total 9',
      'dorisio_cache_misses_total 1',
    ].join('\n');
    const report = await runDiagnostics({
      baseUrl: 'http://backend.test',
      fetchImpl: makeFetch({}, cleanMetrics),
      logText: '{"level":30,"time":"2026-12-19T09:00:00.000Z"}',
      now: () => new Date('2026-12-19T09:07:00.000Z'),
    });
    expect(report.findings).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.metrics.paymentFailures).toBe(0);
    expect(report.metrics.requests429).toBe(0);
  });

  it('links payment log codes to the payment runbook even without counter failures', async () => {
    const cleanMetrics = 'dorisio_payment_submissions_total{result="success"} 5';
    const report = await runDiagnostics({
      baseUrl: 'http://backend.test',
      fetchImpl: makeFetch({}, cleanMetrics),
      logText: '{"level":50,"code":"PAYMENT_DECLINED","time":"2026-12-19T09:00:00.000Z"}',
      now: () => new Date('2026-12-19T09:08:00.000Z'),
    });
    expect(report.findings.some((finding) => finding.runbook.slug === 'payment-processing')).toBe(true);
  });

  it('exposes the shared registry for route/alert integration', () => {
    expect(RUNBOOKS.paymentProcessing.url.endsWith('/payment-processing.md')).toBe(true);
  });
});

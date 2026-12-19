import { readFile } from 'node:fs/promises';

/**
 * Automated initial incident diagnostics (docs/runbooks/index.md).
 *
 * Given a base URL (plus optional recent log text), this module runs the first
 * five minutes of every runbook automatically: health/readiness probes, a
 * metrics snapshot parsed for 5xx/429/payment-failure/pool-waiting signals,
 * and a structured log scan for fatal lines and recurring error codes. Every
 * finding carries the runbook link the on-call engineer should open next.
 */

export const RUNBOOK_BASE_URL = 'https://github.com/Dorisio/backend/blob/main/docs/runbooks';

export interface RunbookRef {
  slug: string;
  title: string;
  path: string;
  url: string;
}

function runbook(slug: string, title: string): RunbookRef {
  return { slug, title, path: `docs/runbooks/${slug}.md`, url: `${RUNBOOK_BASE_URL}/${slug}.md` };
}

export const RUNBOOKS = {
  backendDown: runbook('backend-down', 'Backend unavailable'),
  paymentProcessing: runbook('payment-processing', 'Payment processing down'),
  databaseSlow: runbook('database-slow', 'Database slow or saturated'),
  rateLimitExhaustion: runbook('rate-limit-exhaustion', 'Rate limit exhaustion'),
  database: runbook('database', 'Database outage and migration failures'),
  redis: runbook('redis', 'Redis cache/queue degradation'),
  index: runbook('index', 'Runbook index and escalation'),
} as const;

/** Maps a Prometheus alert name to the runbook its annotation links to. */
export const ALERT_RUNBOOKS: Record<string, RunbookRef> = {
  DorisioBackendTargetMissing: RUNBOOKS.backendDown,
  DorisioHighHttpErrorRate: RUNBOOKS.backendDown,
  DorisioHighRequestLatency: RUNBOOKS.databaseSlow,
  DorisioDatabasePoolWaiting: RUNBOOKS.databaseSlow,
  DorisioPaymentProcessingDown: RUNBOOKS.paymentProcessing,
  DorisioPaymentSubmissionsAbsent: RUNBOOKS.paymentProcessing,
  DorisioRateLimitExhaustion: RUNBOOKS.rateLimitExhaustion,
  DorisioPostgresExporterMissing: RUNBOOKS.database,
};

export function runbookForAlert(alertName: string): RunbookRef | null {
  return ALERT_RUNBOOKS[alertName] ?? null;
}

export interface MetricSample {
  labels: Record<string, string>;
  value: number;
}

/** Parses a /metrics exposition into sample lists keyed by sample name. */
export function parseMetricsExposition(text: string): Record<string, MetricSample[]> {
  const samples: Record<string, MetricSample[]> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([0-9]+\.?[0-9]*(?:[eE][+-]?[0-9]+)?|NaN)/.exec(trimmed);
    if (!match) continue;
    const [, name, labelBlock, rawValue] = match;
    const labels: Record<string, string> = {};
    if (labelBlock) {
      for (const label of labelBlock.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="([^"]*)"/g)) {
        labels[label[1]] = label[2];
      }
    }
    const value = rawValue === 'NaN' ? NaN : Number(rawValue);
    (samples[name] ??= []).push({ labels, value });
  }
  return samples;
}

/** Sums counter/histogram samples whose `status` label matches a pattern. */
export function sumStatusCount(samples: Record<string, MetricSample[]>, sampleName: string, statusPattern: RegExp): number {
  return (samples[sampleName] ?? [])
    .filter((sample) => statusPattern.test(sample.labels.status ?? ''))
    .reduce((sum, sample) => sum + (Number.isFinite(sample.value) ? sample.value : 0), 0);
}

export function sampleTotal(samples: Record<string, MetricSample[]>, sampleName: string, labelName?: string, labelValue?: string): number {
  return (samples[sampleName] ?? [])
    .filter((sample) => !labelName || sample.labels[labelName] === labelValue)
    .reduce((sum, sample) => sum + (Number.isFinite(sample.value) ? sample.value : 0), 0);
}

export interface LogAnalysis {
  totalLines: number;
  errorLines: number;
  fatalLines: number;
  topErrorCodes: Array<{ code: string; count: number }>;
  lastTimestamp: string | null;
}

/** Scans recent pino JSON log lines for levels and recurring error codes. */
export function analyzeLogs(logText: string): LogAnalysis {
  const lines = logText.split('\n').filter((line) => line.trim().length > 0);
  const codeCounts = new Map<string, number>();
  let errorLines = 0;
  let fatalLines = 0;
  let lastTimestamp: string | null = null;

  for (const line of lines) {
    const level = /"level":\s*(\d+)/.exec(line);
    const numericLevel = level ? Number(level[1]) : null;
    if (numericLevel === 50) errorLines += 1;
    if (numericLevel === 60) {
      fatalLines += 1;
      errorLines += 1;
    }
    for (const code of line.matchAll(/"code":\s*"([A-Z][A-Z0-9_]+)"/g)) {
      codeCounts.set(code[1], (codeCounts.get(code[1]) ?? 0) + 1);
    }
    const timestamp = /"time":\s*"([^"]+)"/.exec(line);
    if (timestamp) lastTimestamp = timestamp[1];
  }

  const topErrorCodes = [...codeCounts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  return { totalLines: lines.length, errorLines, fatalLines, topErrorCodes, lastTimestamp };
}

export interface DiagnosticCheck {
  name: string;
  ok: boolean;
  detail: string;
  latencyMs?: number;
}

export type FindingSeverity = 'critical' | 'warning' | 'info';

export interface DiagnosticFinding {
  severity: FindingSeverity;
  summary: string;
  runbook: RunbookRef;
}

export interface DiagnosticsReport {
  generatedAt: string;
  baseUrl: string;
  ok: boolean;
  checks: DiagnosticCheck[];
  metrics: {
    requests5xx: number;
    requests429: number;
    paymentFailures: number;
    paymentSuccesses: number;
    dbPoolWaitingClients: number;
    cacheHitRatio: number | null;
  };
  logAnalysis: LogAnalysis | null;
  findings: DiagnosticFinding[];
}

export interface DiagnosticsDependencies {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  logText?: string;
  logFilePath?: string;
  now?: () => Date;
  timeoutMs?: number;
}

async function fetchWithTimeout(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function probe(
  name: string,
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  startedAt: () => number
): Promise<DiagnosticCheck> {
  const response = await fetchWithTimeout(url, fetchImpl, timeoutMs);
  const latencyMs = Math.round(startedAt() >= 0 ? Date.now() - startedAt() : 0);
  if (!response) {
    return { name, ok: false, detail: `${url} unreachable within ${timeoutMs}ms`, latencyMs };
  }
  const ok = response.ok;
  let detail = `${url} responded ${response.status}`;
  if (!ok) detail += ` (expected 2xx)`;
  return { name, ok, detail, latencyMs };
}

/**
 * Runs the automated first-pass diagnostics every runbook starts with and
 * returns a report whose findings each link the relevant runbook.
 */
export async function runDiagnostics(deps: DiagnosticsDependencies): Promise<DiagnosticsReport> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const baseUrl = deps.baseUrl.replace(/\/$/, '');

  const checks: DiagnosticCheck[] = [];
  const health = await probe('health', `${baseUrl}/health`, fetchImpl, timeoutMs, () => Date.now());
  checks.push(health);
  const readiness = await probe('readiness', `${baseUrl}/readiness`, fetchImpl, timeoutMs, () => Date.now());
  checks.push(readiness);

  const metricsResponse = await fetchWithTimeout(`${baseUrl}/metrics`, fetchImpl, timeoutMs);
  let metricsText = '';
  let metricsCheck: DiagnosticCheck = { name: 'metrics', ok: false, detail: `${baseUrl}/metrics unreachable` };
  if (metricsResponse && metricsResponse.ok) {
    metricsText = await metricsResponse.text();
    metricsCheck = { name: 'metrics', ok: metricsText.includes('dorisio_'), detail: `${baseUrl}/metrics exposed ${metricsText.length} bytes` };
  }
  checks.push(metricsCheck);

  const samples = parseMetricsExposition(metricsText);
  const requests5xx = sumStatusCount(samples, 'dorisio_request_duration_seconds_count', /^5\d\d$/);
  const requests429 = sumStatusCount(samples, 'dorisio_request_duration_seconds_count', /^429$/);
  const paymentFailures = sampleTotal(samples, 'dorisio_payment_submissions_total', 'result', 'failure');
  const paymentSuccesses = sampleTotal(samples, 'dorisio_payment_submissions_total', 'result', 'success');
  const dbPoolWaitingClients = sampleTotal(samples, 'dorisio_db_pool_waiting_clients');
  const cacheHits = sampleTotal(samples, 'dorisio_cache_hits_total');
  const cacheMisses = sampleTotal(samples, 'dorisio_cache_misses_total');
  const cacheHitRatio = cacheHits + cacheMisses > 0 ? cacheHits / (cacheHits + cacheMisses) : null;

  let logAnalysis: LogAnalysis | null = null;
  let logText = deps.logText;
  if (logText === undefined && deps.logFilePath) {
    try {
      logText = await readFile(deps.logFilePath, 'utf8');
    } catch {
      logText = undefined;
    }
  }
  if (logText !== undefined) logAnalysis = analyzeLogs(logText);

  const findings: DiagnosticFinding[] = [];
  if (!health.ok || !readiness.ok) {
    findings.push({ severity: 'critical', summary: 'Health or readiness probe failed; treat the backend as down', runbook: RUNBOOKS.backendDown });
  }
  if (!metricsCheck.ok) {
    findings.push({ severity: 'warning', summary: 'Prometheus metrics endpoint is not exposing application series', runbook: RUNBOOKS.backendDown });
  }
  if (paymentFailures > 0) {
    findings.push({ severity: 'critical', summary: `${paymentFailures} failed payment submissions recorded since process start`, runbook: RUNBOOKS.paymentProcessing });
  } else if (requests5xx > 0) {
    findings.push({ severity: 'warning', summary: `${requests5xx} requests ended in 5xx since process start`, runbook: RUNBOOKS.backendDown });
  }
  if (requests429 > 0 || (logAnalysis?.topErrorCodes ?? []).some((entry) => entry.code === 'RATE_LIMIT_EXCEEDED')) {
    findings.push({ severity: 'warning', summary: `${requests429} rate-limited responses recorded; clients are exhausting limits`, runbook: RUNBOOKS.rateLimitExhaustion });
  }
  if (dbPoolWaitingClients > 0) {
    findings.push({ severity: 'warning', summary: `${dbPoolWaitingClients} clients waiting for a database connection`, runbook: RUNBOOKS.databaseSlow });
  }
  if (cacheHitRatio !== null && cacheHitRatio < 0.5) {
    findings.push({ severity: 'info', summary: `Cache hit ratio is ${Math.round(cacheHitRatio * 100)}%; database load is likely elevated`, runbook: RUNBOOKS.databaseSlow });
  }
  if (logAnalysis) {
    if (logAnalysis.fatalLines > 0) {
      findings.push({ severity: 'critical', summary: `${logAnalysis.fatalLines} fatal log lines in the recent window`, runbook: RUNBOOKS.backendDown });
    }
    const dbCodes = logAnalysis.topErrorCodes.filter((entry) => entry.code.startsWith('DATABASE_'));
    if (dbCodes.length > 0) {
      findings.push({ severity: 'warning', summary: `Database error codes dominate recent logs (${dbCodes.map((entry) => `${entry.code}×${entry.count}`).join(', ')})`, runbook: RUNBOOKS.databaseSlow });
    }
    const paymentCodes = logAnalysis.topErrorCodes.filter((entry) => entry.code.startsWith('PAYMENT_') || entry.code === 'INSUFFICIENT_FUNDS');
    if (paymentCodes.length > 0 && paymentFailures === 0) {
      findings.push({ severity: 'warning', summary: `Payment error codes in recent logs (${paymentCodes.map((entry) => entry.code).join(', ')})`, runbook: RUNBOOKS.paymentProcessing });
    }
  }

  const ok = findings.every((finding) => finding.severity === 'info');
  return {
    generatedAt: (deps.now ?? (() => new Date()))().toISOString(),
    baseUrl,
    ok,
    checks,
    metrics: { requests5xx, requests429, paymentFailures, paymentSuccesses, dbPoolWaitingClients, cacheHitRatio },
    logAnalysis,
    findings,
  };
}

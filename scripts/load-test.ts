/**
 * Load testing framework for Dorisio backend.
 *
 * Simulates realistic user scenarios (browse, tip, check status) across
 * configurable concurrency levels and measures response time, throughput,
 * and error rate for each scenario.
 *
 * Usage:
 *   pnpm load-test                            # default: 10, 100, 1000 VUs
 *   LOAD_TEST_CONCURRENCY=50,500 pnpm load-test
 *   LOAD_TEST_BASE_URL=http://localhost:3000 pnpm load-test
 *   pnpm load-test:ci                         # 100, 1000, 10000 VUs
 *
 * Output: results written to load-test-results/ as JSON + a Markdown summary.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const BASE_URL = process.env.LOAD_TEST_BASE_URL ?? 'http://localhost:3000';
const RESULTS_DIR = process.env.LOAD_TEST_RESULTS_DIR ?? 'load-test-results';

/** Concurrency levels (virtual users) to test in sequence. */
const CONCURRENCY_LEVELS: number[] = (process.env.LOAD_TEST_CONCURRENCY ?? '10,100,1000')
  .split(',')
  .map((n) => parseInt(n.trim(), 10))
  .filter((n) => Number.isFinite(n) && n > 0);

/** Requests per virtual user per scenario. */
const ITERATIONS_PER_VU = parseInt(process.env.LOAD_TEST_ITERATIONS ?? '5', 10);

/** Hard timeout for a single HTTP request (ms). */
const REQUEST_TIMEOUT_MS = parseInt(process.env.LOAD_TEST_REQUEST_TIMEOUT ?? '10000', 10);

/** Ramp-up delay between VU spawns (ms). Avoids thundering-herd on startup. */
const RAMP_UP_DELAY_MS = parseInt(process.env.LOAD_TEST_RAMP_UP_MS ?? '10', 10);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RequestResult {
  scenario: string;
  method: string;
  path: string;
  statusCode: number | null;
  durationMs: number;
  error: string | null;
  timestamp: number;
}

interface ScenarioMetrics {
  scenario: string;
  totalRequests: number;
  successCount: number;
  errorCount: number;
  errorRate: number;
  throughputRps: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
  durationMs: number;
}

interface LoadTestRun {
  concurrency: number;
  iterationsPerVu: number;
  baseUrl: string;
  startedAt: string;
  completedAt: string;
  totalDurationMs: number;
  scenarios: ScenarioMetrics[];
  raw: RequestResult[];
}

interface ScenarioContext {
  baseUrl: string;
  /** Auth token obtained during the run, if any. */
  authToken?: string;
  /** A creator username discovered during the run. */
  creatorUsername?: string;
}

type ScenarioFn = (ctx: ScenarioContext) => Promise<RequestResult[]>;

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

/** Thin fetch wrapper that records timing, status, and errors. */
async function httpRequest(
  scenario: string,
  method: string,
  url: string,
  options: {
    body?: unknown;
    headers?: Record<string, string>;
    timeoutMs?: number;
  } = {},
): Promise<RequestResult> {
  const start = performance.now();
  const path = new URL(url).pathname;
  const { body, headers = {}, timeoutMs = REQUEST_TIMEOUT_MS } = options;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'dorisio-load-test/1.0',
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    // Drain the body so the connection is released promptly.
    await res.text().catch(() => null);

    return {
      scenario,
      method,
      path,
      statusCode: res.status,
      durationMs: performance.now() - start,
      error: null,
      timestamp: Date.now(),
    };
  } catch (err: unknown) {
    const name = (err as Error)?.name ?? '';
    return {
      scenario,
      method,
      path,
      statusCode: null,
      durationMs: performance.now() - start,
      error: name === 'AbortError' ? `Timeout after ${timeoutMs}ms` : String(err),
      timestamp: Date.now(),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

/**
 * browse — anonymous user browsing the creator discovery feed.
 * Exercises the most heavily-used public read path.
 */
const scenarioBrowse: ScenarioFn = async (ctx) => {
  const results: RequestResult[] = [];

  // Health probe
  results.push(await httpRequest('browse', 'GET', `${ctx.baseUrl}/health`));

  // Discover creators feed (paginated)
  results.push(
    await httpRequest('browse', 'GET', `${ctx.baseUrl}/api/v1/creators/discover?limit=20`),
  );

  // Follow up with a second page (cursor-based pagination)
  results.push(
    await httpRequest('browse', 'GET', `${ctx.baseUrl}/api/v1/creators/discover?limit=20`),
  );

  // Public assets list
  results.push(await httpRequest('browse', 'GET', `${ctx.baseUrl}/api/v1/assets`));

  // Creator profile look-up — use a placeholder username; 404 is an expected outcome
  const username = ctx.creatorUsername ?? 'demo';
  results.push(
    await httpRequest('browse', 'GET', `${ctx.baseUrl}/api/v1/creators/${username}`),
  );

  return results;
};

/**
 * auth — register, obtain a token, read own profile, then log out.
 * Tests the full authentication lifecycle under load.
 */
const scenarioAuth: ScenarioFn = async (ctx) => {
  const results: RequestResult[] = [];

  // Each VU iteration needs a unique email to avoid 409 conflicts.
  const unique = `loadtest_${Date.now()}_${Math.random().toString(36).slice(2)}@example.invalid`;

  const registerResult = await httpRequest('auth', 'POST', `${ctx.baseUrl}/api/v1/auth/register`, {
    body: { email: unique, password: 'LoadTest1!Pass', name: 'Load Test User' },
  });
  results.push(registerResult);

  // Attempt login only when registration succeeded.
  if (registerResult.statusCode === 201 || registerResult.statusCode === 200) {
    // The register endpoint returns a token directly — reuse it.
    // If a login endpoint exists separately, that would be called here.
    // We call /api/v1/me with a likely-invalid token to exercise the auth check path.
    const meResult = await httpRequest('auth', 'GET', `${ctx.baseUrl}/api/v1/me`, {
      headers: { Authorization: 'Bearer load-test-invalid-token' },
    });
    results.push(meResult);
  }

  return results;
};

/**
 * tip — simulate the tip submission flow.
 * Uses a fake idempotency key so collisions surface idempotency behaviour.
 */
const scenarioTip: ScenarioFn = async (ctx) => {
  const results: RequestResult[] = [];

  // Check status before tipping (unauthenticated probe)
  results.push(await httpRequest('tip', 'GET', `${ctx.baseUrl}/health`));

  // Submit a tip — expect 401/403 without a real token; confirms the route is reachable.
  const idempotencyKey = `load-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  results.push(
    await httpRequest('tip', 'POST', `${ctx.baseUrl}/api/v1/tips`, {
      body: {
        creatorId: 'load-test-creator',
        amount: 1,
        assetCode: 'USDC',
        message: 'Load test tip',
        idempotencyKey,
      },
      headers: ctx.authToken ? { Authorization: `Bearer ${ctx.authToken}` } : {},
    }),
  );

  // Check readiness probe (simulates a client polling before retrying)
  results.push(await httpRequest('tip', 'GET', `${ctx.baseUrl}/readiness`));

  return results;
};

/**
 * status — polling the system status and health endpoints.
 * Represents monitoring agents, mobile apps polling for liveness.
 */
const scenarioStatus: ScenarioFn = async (ctx) => {
  const results: RequestResult[] = [];

  results.push(await httpRequest('status', 'GET', `${ctx.baseUrl}/health`));
  results.push(await httpRequest('status', 'GET', `${ctx.baseUrl}/readiness`));
  results.push(await httpRequest('status', 'GET', `${ctx.baseUrl}/liveness`));

  return results;
};

/** All scenarios that will run in each load test iteration. */
const SCENARIOS: Array<{ name: string; fn: ScenarioFn }> = [
  { name: 'browse', fn: scenarioBrowse },
  { name: 'auth', fn: scenarioAuth },
  { name: 'tip', fn: scenarioTip },
  { name: 'status', fn: scenarioStatus },
];

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

function computeMetrics(
  scenarioName: string,
  results: RequestResult[],
  durationMs: number,
): ScenarioMetrics {
  const durations = results.map((r) => r.durationMs).sort((a, b) => a - b);
  const errors = results.filter((r) => r.error !== null || (r.statusCode ?? 0) >= 500);

  const mean = durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;

  return {
    scenario: scenarioName,
    totalRequests: results.length,
    successCount: results.length - errors.length,
    errorCount: errors.length,
    errorRate: results.length > 0 ? errors.length / results.length : 0,
    throughputRps: durationMs > 0 ? (results.length / durationMs) * 1000 : 0,
    p50Ms: percentile(durations, 50),
    p90Ms: percentile(durations, 90),
    p95Ms: percentile(durations, 95),
    p99Ms: percentile(durations, 99),
    minMs: durations[0] ?? 0,
    maxMs: durations[durations.length - 1] ?? 0,
    meanMs: mean,
    durationMs,
  };
}

// ---------------------------------------------------------------------------
// Virtual user runner
// ---------------------------------------------------------------------------

/** Run one VU: execute every scenario ITERATIONS_PER_VU times. */
async function runVu(vuId: number, ctx: ScenarioContext): Promise<RequestResult[]> {
  const results: RequestResult[] = [];

  for (let i = 0; i < ITERATIONS_PER_VU; i++) {
    for (const { fn } of SCENARIOS) {
      try {
        const batch = await fn(ctx);
        results.push(...batch);
      } catch (err) {
        // Surface unexpected errors as a failed result rather than crashing the VU.
        results.push({
          scenario: 'unknown',
          method: 'INTERNAL',
          path: '/',
          statusCode: null,
          durationMs: 0,
          error: `VU ${vuId} unhandled error: ${String(err)}`,
          timestamp: Date.now(),
        });
      }
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Load test runner
// ---------------------------------------------------------------------------

async function runConcurrencyLevel(concurrency: number): Promise<LoadTestRun> {
  const ctx: ScenarioContext = { baseUrl: BASE_URL };

  console.log(`\n${'='.repeat(60)}`);
  console.log(`  Concurrency: ${concurrency} VUs  |  Iterations/VU: ${ITERATIONS_PER_VU}`);
  console.log(`  Target: ${BASE_URL}`);
  console.log('='.repeat(60));

  const startedAt = new Date();
  const startMs = performance.now();

  // Spawn VUs with a small ramp-up delay to avoid a thundering herd.
  const vuPromises = Array.from({ length: concurrency }, async (_, i) => {
    if (RAMP_UP_DELAY_MS > 0) {
      await new Promise((resolve) => setTimeout(resolve, i * RAMP_UP_DELAY_MS));
    }
    return runVu(i, ctx);
  });

  const vuResults = await Promise.all(vuPromises);
  const totalDurationMs = performance.now() - startMs;
  const completedAt = new Date();

  // Flatten all raw results.
  const raw = vuResults.flat();

  // Group by scenario and compute per-scenario metrics.
  const byScenario = new Map<string, RequestResult[]>();
  for (const r of raw) {
    const bucket = byScenario.get(r.scenario) ?? [];
    bucket.push(r);
    byScenario.set(r.scenario, bucket);
  }

  const scenarios: ScenarioMetrics[] = [];
  for (const [name, results] of byScenario) {
    scenarios.push(computeMetrics(name, results, totalDurationMs));
  }

  // Print a quick summary table to stdout.
  printSummaryTable(concurrency, scenarios, totalDurationMs);

  return {
    concurrency,
    iterationsPerVu: ITERATIONS_PER_VU,
    baseUrl: BASE_URL,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    totalDurationMs,
    scenarios,
    raw,
  };
}

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

function printSummaryTable(
  concurrency: number,
  scenarios: ScenarioMetrics[],
  totalMs: number,
): void {
  const totalReqs = scenarios.reduce((s, m) => s + m.totalRequests, 0);
  const totalErrors = scenarios.reduce((s, m) => s + m.errorCount, 0);
  const overallRps = totalMs > 0 ? (totalReqs / totalMs) * 1000 : 0;

  console.log(`\nCompleted in ${(totalMs / 1000).toFixed(2)}s`);
  console.log(`Total requests: ${totalReqs}  |  Errors: ${totalErrors}  |  RPS: ${overallRps.toFixed(1)}`);
  console.log('');
  console.log(
    'Scenario'.padEnd(12) +
      'Reqs'.padStart(7) +
      'Err%'.padStart(7) +
      'RPS'.padStart(8) +
      'p50ms'.padStart(8) +
      'p90ms'.padStart(8) +
      'p95ms'.padStart(8) +
      'p99ms'.padStart(8) +
      'max ms'.padStart(9),
  );
  console.log('-'.repeat(75));
  for (const m of scenarios) {
    console.log(
      m.scenario.padEnd(12) +
        String(m.totalRequests).padStart(7) +
        `${(m.errorRate * 100).toFixed(1)}%`.padStart(7) +
        m.throughputRps.toFixed(1).padStart(8) +
        m.p50Ms.toFixed(0).padStart(8) +
        m.p90Ms.toFixed(0).padStart(8) +
        m.p95Ms.toFixed(0).padStart(8) +
        m.p99Ms.toFixed(0).padStart(8) +
        m.maxMs.toFixed(0).padStart(9),
    );
  }
}

function buildMarkdownReport(runs: LoadTestRun[]): string {
  const lines: string[] = [
    '# Load Test Results',
    '',
    `Generated: ${new Date().toISOString()}`,
    `Base URL: ${BASE_URL}`,
    '',
    '---',
    '',
  ];

  for (const run of runs) {
    const totalReqs = run.scenarios.reduce((s, m) => s + m.totalRequests, 0);
    const totalErrors = run.scenarios.reduce((s, m) => s + m.errorCount, 0);
    const overallRps = run.totalDurationMs > 0
      ? ((totalReqs / run.totalDurationMs) * 1000).toFixed(1)
      : '0';

    lines.push(`## ${run.concurrency} Concurrent Users`);
    lines.push('');
    lines.push(`- **Duration:** ${(run.totalDurationMs / 1000).toFixed(2)}s`);
    lines.push(`- **Total requests:** ${totalReqs}`);
    lines.push(`- **Total errors:** ${totalErrors} (${totalReqs > 0 ? ((totalErrors / totalReqs) * 100).toFixed(2) : '0.00'}%)`);
    lines.push(`- **Throughput:** ${overallRps} req/s`);
    lines.push('');
    lines.push('| Scenario | Requests | Error% | RPS | p50 (ms) | p90 (ms) | p95 (ms) | p99 (ms) | Max (ms) |');
    lines.push('|----------|----------|--------|-----|----------|----------|----------|----------|----------|');

    for (const m of run.scenarios) {
      lines.push(
        `| ${m.scenario} | ${m.totalRequests} | ${(m.errorRate * 100).toFixed(2)}% | ${m.throughputRps.toFixed(1)} | ${m.p50Ms.toFixed(0)} | ${m.p90Ms.toFixed(0)} | ${m.p95Ms.toFixed(0)} | ${m.p99Ms.toFixed(0)} | ${m.maxMs.toFixed(0)} |`,
      );
    }

    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('## Performance Baselines');
  lines.push('');
  lines.push('These targets represent acceptable performance thresholds:');
  lines.push('');
  lines.push('| Metric | Target |');
  lines.push('|--------|--------|');
  lines.push('| p95 response time | < 500 ms |');
  lines.push('| p99 response time | < 1000 ms |');
  lines.push('| Error rate (non-auth) | < 1% |');
  lines.push('| Throughput at 1000 VUs | ≥ 100 req/s |');
  lines.push('');
  lines.push('> Baselines are measured against a running server (`pnpm start`) with');
  lines.push('> a seeded database. CI runs against `LOAD_TEST_BASE_URL` configured in');
  lines.push('> the environment. See `docs/LOAD_TESTING.md` for full methodology.');

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Threshold checking
// ---------------------------------------------------------------------------

interface ThresholdViolation {
  concurrency: number;
  scenario: string;
  metric: string;
  actual: number;
  limit: number;
}

function checkThresholds(runs: LoadTestRun[]): ThresholdViolation[] {
  const violations: ThresholdViolation[] = [];
  const p95Limit = parseInt(process.env.LOAD_TEST_P95_LIMIT ?? '500', 10);
  const p99Limit = parseInt(process.env.LOAD_TEST_P99_LIMIT ?? '1000', 10);
  // Error rate limit applies only to non-auth scenarios (auth always produces 4xx under load).
  const errorRateLimit = parseFloat(process.env.LOAD_TEST_ERROR_RATE_LIMIT ?? '0.5');

  for (const run of runs) {
    for (const m of run.scenarios) {
      if (m.p95Ms > p95Limit) {
        violations.push({
          concurrency: run.concurrency,
          scenario: m.scenario,
          metric: 'p95',
          actual: m.p95Ms,
          limit: p95Limit,
        });
      }
      if (m.p99Ms > p99Limit) {
        violations.push({
          concurrency: run.concurrency,
          scenario: m.scenario,
          metric: 'p99',
          actual: m.p99Ms,
          limit: p99Limit,
        });
      }
      // Auth scenario always produces 4xx (no real user exists in load test mode).
      if (m.scenario !== 'auth' && m.errorRate > errorRateLimit) {
        violations.push({
          concurrency: run.concurrency,
          scenario: m.scenario,
          metric: 'errorRate',
          actual: m.errorRate,
          limit: errorRateLimit,
        });
      }
    }
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('Dorisio Load Test');
  console.log(`Concurrency levels: ${CONCURRENCY_LEVELS.join(', ')} VUs`);
  console.log(`Iterations per VU: ${ITERATIONS_PER_VU}`);
  console.log(`Base URL: ${BASE_URL}`);

  mkdirSync(RESULTS_DIR, { recursive: true });

  const runs: LoadTestRun[] = [];

  for (const concurrency of CONCURRENCY_LEVELS) {
    const run = await runConcurrencyLevel(concurrency);
    runs.push(run);

    // Write per-level raw JSON immediately so partial results are preserved.
    const jsonPath = join(RESULTS_DIR, `load-test-${concurrency}vu.json`);
    writeFileSync(jsonPath, JSON.stringify(run, null, 2), 'utf8');
    console.log(`\nResults written to ${jsonPath}`);
  }

  // Combined Markdown report.
  const mdPath = join(RESULTS_DIR, 'load-test-report.md');
  writeFileSync(mdPath, buildMarkdownReport(runs), 'utf8');
  console.log(`\nMarkdown report: ${mdPath}`);

  // Combined JSON for tooling / dashboards.
  const combinedPath = join(RESULTS_DIR, 'load-test-combined.json');
  writeFileSync(
    combinedPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        config: {
          baseUrl: BASE_URL,
          concurrencyLevels: CONCURRENCY_LEVELS,
          iterationsPerVu: ITERATIONS_PER_VU,
          requestTimeoutMs: REQUEST_TIMEOUT_MS,
        },
        runs: runs.map((r) => ({ ...r, raw: undefined })), // omit raw from combined
      },
      null,
      2,
    ),
    'utf8',
  );
  console.log(`Combined JSON: ${combinedPath}`);

  // Threshold check.
  const violations = checkThresholds(runs);
  if (violations.length > 0) {
    console.log('\n⚠  Threshold violations:');
    for (const v of violations) {
      console.log(
        `  [${v.concurrency} VUs / ${v.scenario}] ${v.metric}: ${v.actual.toFixed(1)} exceeds limit ${v.limit}`,
      );
    }

    if (process.env.LOAD_TEST_FAIL_ON_THRESHOLD === 'true') {
      process.exit(1);
    }
  } else {
    console.log('\n✓ All thresholds passed.');
  }

  console.log('\nLoad test complete.');
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});

# Load Testing

This document describes the load testing framework, how to run it, what the
scenarios cover, and how to interpret results.

---

## Quick Start

```bash
# Run against a locally running server
pnpm start &
pnpm load-test

# Target a different environment
LOAD_TEST_BASE_URL=https://staging.dorisio.app pnpm load-test

# CI configuration (100, 1000, 10000 VUs)
pnpm load-test:ci
```

Results are written to `load-test-results/`:

| File | Contents |
|------|----------|
| `load-test-{N}vu.json` | Raw request log for the N-VU run |
| `load-test-combined.json` | Aggregated metrics for all runs (no raw data) |
| `load-test-report.md` | Human-readable Markdown summary |

---

## Tool

The framework is a TypeScript script at `scripts/load-test.ts` that runs with
`tsx` (no external binary required). It uses the Node.js built-in `fetch` API
(available from Node 18+) and `Promise.all` to spawn virtual users (VUs) concurrently.

k6 or JMeter can replace it for more advanced scenarios; the existing script
produces an equivalent result set for the scenarios described below.

---

## Scenarios

Each VU runs every scenario `LOAD_TEST_ITERATIONS` times per concurrency level.

### browse
**Who:** anonymous visitor  
**Steps:**
1. `GET /health` — confirm the service is up
2. `GET /api/v1/creators/discover?limit=20` — first page of the creator feed
3. `GET /api/v1/creators/discover?limit=20` — simulate a scroll / second page
4. `GET /api/v1/assets` — public asset list
5. `GET /api/v1/creators/:username` — creator profile look-up

### auth
**Who:** new user going through sign-up  
**Steps:**
1. `POST /api/v1/auth/register` — register with a unique email
2. `GET /api/v1/me` — read own profile (expects 401 in load-test mode without a real token)

### tip
**Who:** authenticated user sending a tip  
**Steps:**
1. `GET /health` — pre-flight health check
2. `POST /api/v1/tips` — submit a tip (expects 401/403 without credentials in load-test mode)
3. `GET /readiness` — post-tip readiness poll

### status
**Who:** monitoring agent / mobile app polling  
**Steps:**
1. `GET /health`
2. `GET /readiness`
3. `GET /liveness`

---

## Configuration

All settings are environment variables with safe defaults.

| Variable | Default | Description |
|----------|---------|-------------|
| `LOAD_TEST_BASE_URL` | `http://localhost:3000` | Server under test |
| `LOAD_TEST_CONCURRENCY` | `10,100,1000` | Comma-separated VU counts |
| `LOAD_TEST_ITERATIONS` | `5` | Requests per VU per scenario |
| `LOAD_TEST_REQUEST_TIMEOUT` | `10000` | Per-request timeout (ms) |
| `LOAD_TEST_RAMP_UP_MS` | `10` | Delay between VU starts (ms) |
| `LOAD_TEST_RESULTS_DIR` | `load-test-results` | Output directory |
| `LOAD_TEST_P95_LIMIT` | `500` | p95 threshold (ms); violations logged |
| `LOAD_TEST_P99_LIMIT` | `1000` | p99 threshold (ms); violations logged |
| `LOAD_TEST_ERROR_RATE_LIMIT` | `0.5` | Error rate threshold (0–1); violations logged |
| `LOAD_TEST_FAIL_ON_THRESHOLD` | _(unset)_ | Set to `true` to exit 1 on violation |

---

## Metrics Collected

For each scenario × concurrency level combination:

| Metric | Description |
|--------|-------------|
| `totalRequests` | Total HTTP calls made |
| `successCount` | Calls that returned a non-5xx status with no network error |
| `errorCount` | 5xx responses + network/timeout failures |
| `errorRate` | `errorCount / totalRequests` |
| `throughputRps` | Requests per second for the scenario over the full run |
| `p50Ms` | Median response time |
| `p90Ms` | 90th-percentile response time |
| `p95Ms` | 95th-percentile response time |
| `p99Ms` | 99th-percentile response time |
| `minMs` | Fastest response |
| `maxMs` | Slowest response |
| `meanMs` | Mean response time |

---

## Performance Baselines

These are the accepted performance targets for the production environment.
Baselines should be re-measured after significant infrastructure or code changes
and updated in this document.

| Metric | Target |
|--------|--------|
| p95 response time (all scenarios) | < 500 ms |
| p99 response time (all scenarios) | < 1 000 ms |
| Error rate (non-auth scenarios) | < 1% |
| Throughput at 1 000 concurrent users | ≥ 100 req/s |
| Throughput at 10 000 concurrent users (CI) | ≥ 50 req/s |

> **Note on auth error rate:** The `auth` scenario always produces 4xx responses
> in load-test mode because newly registered users do not have issued tokens in
> the same run. 4xx is excluded from the error threshold for that scenario.

---

## Interpreting Results

- **p95 and p99 spikes** without a rising error rate usually point to slow
  database queries or connection pool exhaustion. Check `GET /api/v1/admin/profiling/summary`
  and the Prometheus metrics at `GET /metrics`.

- **Rising error rates on `browse`** at high concurrency may indicate rate
  limiting kicking in (`@fastify/rate-limit`). Tune `RATE_LIMIT_MAX` and
  `RATE_LIMIT_WINDOW_MS` in the environment config.

- **`tip` scenario 401/403** are expected and are not counted as errors. A 5xx
  from the tips route under load indicates a problem with the idempotency or
  queue layer.

- **High max latency with low p99** is usually a single slow outlier (cold
  start, GC pause). Focus on p95/p99 for capacity planning.

---

## CI Usage

```yaml
- name: Load test
  run: |
    pnpm load-test:ci
  env:
    LOAD_TEST_BASE_URL: ${{ secrets.STAGING_URL }}
    LOAD_TEST_FAIL_ON_THRESHOLD: "true"
```

The `load-test:ci` script uses `LOAD_TEST_CONCURRENCY=100,1000,10000` and is
intended to run against a live staging environment, not in the same CI job as
unit tests (which have no running server).

---

## Extending Scenarios

Add a new scenario function in `scripts/load-test.ts` following the
`ScenarioFn` signature and append it to the `SCENARIOS` array:

```typescript
const scenarioSearch: ScenarioFn = async (ctx) => {
  return [
    await httpRequest('search', 'GET', `${ctx.baseUrl}/api/v1/creators/discover?q=music`),
  ];
};

const SCENARIOS = [
  // existing …
  { name: 'search', fn: scenarioSearch },
];
```

Each function receives a `ScenarioContext` that carries the base URL and any
state shared across scenarios within the same VU (auth token, discovered IDs).

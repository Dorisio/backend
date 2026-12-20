import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { register } from 'prom-client';
import {
  SlowQueryRateTracker,
  affectedRows,
  compactSql,
  dbQueryCount,
  dbQueryLatency,
  dbSlowQueries,
  dbSlowQueryRateAlerts,
  dbSlowQueryRatio,
  extractIndexNames,
  hasSequentialScan,
  installQueryMonitor,
  installSqlLogging,
  type QueryMonitorOptions,
} from './prisma-performance';
import { logger } from '../utils/logger';

type Params = { model?: string; action: string; args?: unknown };
type Middleware = (params: Params, next: (p: Params) => Promise<unknown>) => Promise<unknown>;

/** Minimal stand-in for a Prisma client: runs `$use` middleware around a handler. */
function fakeClient(handler: (params: Params) => Promise<unknown>) {
  const middleware: Middleware[] = [];
  const dispatch = (index: number, params: Params): Promise<unknown> =>
    index < middleware.length
      ? middleware[index](params, (next) => dispatch(index + 1, next))
      : handler(params);
  return {
    $use: (fn: Middleware) => middleware.push(fn),
    run: (params: Params) => dispatch(0, params),
  };
}

async function counterValue(
  metric: { get: () => Promise<{ values: Array<{ labels: Record<string, unknown>; value: number }> }> },
  labels: Record<string, string> = {}
): Promise<number> {
  const { values } = await metric.get();
  return values
    .filter((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val))
    .reduce((sum, v) => sum + v.value, 0);
}

const baseOptions: QueryMonitorOptions = {
  slowQueryThresholdMs: 50,
  logQueries: false,
  alertRatio: 0.05,
  alertWindowMs: 60_000,
  alertMinSamples: 20,
};

describe('query monitor (Prisma middleware)', () => {
  beforeEach(() => {
    dbQueryCount.reset();
    dbQueryLatency.reset();
    dbSlowQueries.reset();
    dbSlowQueryRatio.reset();
    dbSlowQueryRateAlerts.reset();
  });
  afterEach(() => vi.restoreAllMocks());

  it('records count and latency for every query and exposes them at /metrics', async () => {
    const client = fakeClient(async (params) =>
      params.action === 'findMany' ? [{ id: 'a' }, { id: 'b' }] : { count: 3 }
    );
    installQueryMonitor(client, baseOptions);

    await expect(client.run({ model: 'Tip', action: 'findMany' })).resolves.toHaveLength(2);
    await client.run({ model: 'Tip', action: 'updateMany' });

    expect(await counterValue(dbQueryCount, { model: 'Tip', operation: 'findMany', status: 'success' })).toBe(1);
    expect(await counterValue(dbQueryCount, { model: 'Tip', operation: 'updateMany' })).toBe(1);

    const exposition = await register.metrics();
    expect(exposition).toContain('dorisio_db_query_count_total{model="Tip",operation="findMany",status="success"} 1');
    expect(exposition).toMatch(/dorisio_db_query_latency_seconds_count\{model="Tip",operation="findMany"\} 1/);
    expect(exposition).toContain('dorisio_db_slow_query_total');
  });

  it('counts failed queries as errors and rethrows', async () => {
    const client = fakeClient(async () => {
      throw new Error('connection reset');
    });
    installQueryMonitor(client, baseOptions);

    await expect(client.run({ model: 'Payout', action: 'create' })).rejects.toThrow('connection reset');
    expect(await counterValue(dbQueryCount, { model: 'Payout', status: 'error' })).toBe(1);
  });

  it('logs slow queries with duration and affected rows', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    const client = fakeClient(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return [{ id: 1 }, { id: 2 }, { id: 3 }];
    });
    installQueryMonitor(client, { ...baseOptions, slowQueryThresholdMs: 5 });

    await client.run({ model: 'Creator', action: 'findMany' });

    expect(await counterValue(dbSlowQueries, { model: 'Creator', operation: 'findMany' })).toBe(1);
    const call = warn.mock.calls.find(([, msg]) => msg === 'Slow database query');
    expect(call?.[0]).toMatchObject({ model: 'Creator', operation: 'findMany', rows: 3, thresholdMs: 5 });
    expect((call?.[0] as { durationMs: number }).durationMs).toBeGreaterThanOrEqual(5);
  });

  it('raises one alert when the slow-query rate crosses the threshold', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    let slow = false;
    let clock = 1_000_000;
    const client = fakeClient(async () => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 12));
      return null;
    });
    const monitor = installQueryMonitor(client, {
      ...baseOptions,
      slowQueryThresholdMs: 10,
      alertMinSamples: 20,
      now: () => clock,
    });

    for (let i = 0; i < 19; i += 1) await client.run({ model: 'Tip', action: 'findFirst' });
    expect(await counterValue(dbSlowQueryRateAlerts)).toBe(0);

    slow = true;
    await client.run({ model: 'Tip', action: 'findFirst' }); // 1/20 = 5%: not above 5%
    expect(await counterValue(dbSlowQueryRateAlerts)).toBe(0);
    await client.run({ model: 'Tip', action: 'findFirst' }); // 2/21 > 5%
    await client.run({ model: 'Tip', action: 'findFirst' }); // still alerting: no second alert
    expect(await counterValue(dbSlowQueryRateAlerts)).toBe(1);
    expect(monitor.tracker.isAlerting).toBe(true);
    expect((await dbSlowQueryRatio.get()).values[0].value).toBeCloseTo(3 / 22, 5);
    expect(warn.mock.calls.some(([, msg]) => msg === 'Slow-query rate exceeded the alert threshold')).toBe(true);

    // Outside the window the old samples no longer count.
    clock += 120_000;
    slow = false;
    await client.run({ model: 'Tip', action: 'findFirst' });
    expect(monitor.tracker.snapshot(clock).total).toBe(1);
    expect(monitor.tracker.isAlerting).toBe(false);
  });
});

describe('SlowQueryRateTracker', () => {
  it('needs the minimum sample size before alerting', () => {
    const tracker = new SlowQueryRateTracker(60_000, 0.05, 10);
    for (let i = 0; i < 9; i += 1) expect(tracker.record(true, 1_000).alertStarted).toBe(false);
    expect(tracker.record(true, 1_000).alertStarted).toBe(true);
  });
});

describe('helpers', () => {
  it('derives affected rows from Prisma results', () => {
    expect(affectedRows([1, 2])).toBe(2);
    expect(affectedRows({ count: 7 })).toBe(7);
    expect(affectedRows(4)).toBe(4);
    expect(affectedRows(null)).toBe(0);
    expect(affectedRows({ id: 'x' })).toBe(1);
  });

  it('extracts index names and sequential scans from an EXPLAIN plan', () => {
    const plan = [
      {
        Plan: {
          'Node Type': 'Nested Loop',
          Plans: [
            { 'Node Type': 'Index Scan', 'Index Name': 'idx_tip_creator_createdAt', 'Relation Name': 'Tip' },
            { 'Node Type': 'Seq Scan', 'Relation Name': 'Creator' },
          ],
        },
      },
    ];
    expect(extractIndexNames(plan)).toEqual(['idx_tip_creator_createdAt']);
    expect(hasSequentialScan(plan)).toBe(true);
    expect(hasSequentialScan([{ Plan: { 'Node Type': 'Index Only Scan' } }])).toBe(false);
  });

  it('compacts and truncates SQL', () => {
    expect(compactSql('SELECT  *\n FROM "Tip"')).toBe('SELECT * FROM "Tip"');
    expect(compactSql('x'.repeat(600), 10)).toBe(`${'x'.repeat(10)}…`);
  });
});

describe('SQL logging', () => {
  afterEach(() => vi.restoreAllMocks());

  function eventHost(plan: unknown) {
    let listener: ((event: any) => void) | undefined;
    const queryRawUnsafe = vi.fn(async () => [{ 'QUERY PLAN': plan }]);
    return {
      host: {
        $on: (_event: 'query', fn: (event: any) => void) => {
          listener = fn;
        },
        $queryRawUnsafe: queryRawUnsafe as any,
      },
      emit: (event: { query: string; params: string; duration: number }) => listener?.(event as any),
      queryRawUnsafe,
    };
  }

  it('EXPLAINs slow SELECTs and logs the indexes used', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    const { host, emit, queryRawUnsafe } = eventHost([
      { Plan: { 'Node Type': 'Index Scan', 'Index Name': 'idx_tip_status_createdAt' } },
    ]);
    installSqlLogging(host, { slowQueryThresholdMs: 100, logQueries: false, explainSlowQueries: true });

    emit({ query: 'SELECT * FROM "Tip" WHERE "status" = $1', params: '["pending"]', duration: 250 });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());

    expect(queryRawUnsafe).toHaveBeenCalledWith(
      'EXPLAIN (FORMAT JSON) SELECT * FROM "Tip" WHERE "status" = $1',
      'pending'
    );
    expect(warn.mock.calls[0][0]).toMatchObject({
      durationMs: 250,
      indexes: ['idx_tip_status_createdAt'],
      sequentialScan: false,
    });
  });

  it('never EXPLAINs writes and ignores fast statements', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    const { host, emit, queryRawUnsafe } = eventHost([]);
    installSqlLogging(host, { slowQueryThresholdMs: 100, logQueries: false, explainSlowQueries: true });

    emit({ query: 'UPDATE "Tip" SET "status" = $1', params: '["confirmed"]', duration: 300 });
    emit({ query: 'SELECT 1', params: '[]', duration: 2 });

    expect(queryRawUnsafe).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toBe('Slow SQL statement');
  });
});

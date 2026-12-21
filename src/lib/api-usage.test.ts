import { describe, expect, it } from 'vitest';
import {
  MAX_USAGE_RANGE_DAYS,
  buildUsageReport,
  usageDay,
  usageDayEnd,
  usageDayStart,
  usageReportToCsv,
} from './api-usage';

const at = (day: string, hour = 0) => new Date(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`);

const keys = [
  { id: 'key_a', name: 'Billing, "prod" key', keyPrefix: 'dk_ab' },
  { id: 'key_b', name: 'Secondary integration', keyPrefix: 'dk_cd' },
];

const events = [
  { apiKeyId: 'key_a', success: true, statusCode: 200, latencyMs: 100, createdAt: at('2026-12-19') },
  { apiKeyId: 'key_a', success: false, statusCode: 404, latencyMs: 40, createdAt: at('2026-12-19', 5) },
  { apiKeyId: 'key_b', success: false, statusCode: 500, latencyMs: 250, createdAt: at('2026-12-19', 8) },
  { apiKeyId: 'key_a', success: true, statusCode: 200, latencyMs: 200, createdAt: at('2026-12-20', 1) },
];

describe('usage day helpers', () => {
  it('buckets timestamps into UTC calendar days', () => {
    expect(usageDay(at('2026-12-19', 23))).toBe('2026-12-19');
    expect(usageDay('2026-03-01T00:00:00.000Z')).toBe('2026-03-01');
  });

  it('exposes inclusive day boundaries', () => {
    expect(usageDayStart('2026-12-19').toISOString()).toBe('2026-12-19T00:00:00.000Z');
    expect(usageDayEnd('2026-12-19').toISOString()).toBe('2026-12-19T23:59:59.999Z');
  });

  it('bounds the reportable window', () => {
    expect(MAX_USAGE_RANGE_DAYS).toBe(366);
  });
});

describe('buildUsageReport', () => {
  const report = buildUsageReport(events, keys, { from: '2026-12-18', to: '2026-12-20' });

  it('zero-fills every day of the requested range', () => {
    expect(report.series.map((point) => point.date)).toEqual([
      '2026-12-18',
      '2026-12-19',
      '2026-12-20',
    ]);
    expect(report.series[0]).toMatchObject({
      calls: 0,
      errors: 0,
      errors4xx: 0,
      errors5xx: 0,
      avgLatencyMs: 0,
      p95LatencyMs: 0,
    });
  });

  it('splits calls, errors, 4xx and 5xx per day', () => {
    expect(report.series[1]).toMatchObject({
      calls: 3,
      errors: 2,
      errors4xx: 1,
      errors5xx: 1,
    });
    expect(report.series[2]).toMatchObject({ calls: 1, errors: 0 });
  });

  it('aggregates latency as averages and nearest-rank p95', () => {
    expect(report.series[1]).toMatchObject({ avgLatencyMs: 130, p95LatencyMs: 250 });
    expect(report.totals).toEqual({
      calls: 4,
      errors: 2,
      errors4xx: 1,
      errors5xx: 1,
      avgLatencyMs: 147.5,
      p95LatencyMs: 250,
    });
  });

  it('keeps a per-key breakdown with its own daily series', () => {
    expect(report.perKey).toHaveLength(2);
    const keyA = report.perKey.find((entry) => entry.apiKeyId === 'key_a')!;
    expect(keyA.totals).toMatchObject({
      calls: 3,
      errors: 1,
      errors4xx: 1,
      errors5xx: 0,
      avgLatencyMs: 113.33,
      p95LatencyMs: 200,
    });
    expect(keyA.series[1]).toMatchObject({ calls: 2, errors: 1, avgLatencyMs: 70, p95LatencyMs: 100 });
    expect(keyA.series[2]).toMatchObject({ calls: 1, avgLatencyMs: 200 });
    const keyB = report.perKey.find((entry) => entry.apiKeyId === 'key_b')!;
    expect(keyB.totals).toMatchObject({ calls: 1, errors5xx: 1, avgLatencyMs: 250 });
  });

  it('ignores events outside the window', () => {
    const outside = [
      { apiKeyId: 'key_a', success: true, statusCode: 200, latencyMs: 9, createdAt: at('2026-12-17') },
      { apiKeyId: 'key_a', success: true, statusCode: 200, latencyMs: 9, createdAt: at('2026-12-21') },
    ];
    const filtered = buildUsageReport([...events, ...outside], keys, {
      from: '2026-12-18',
      to: '2026-12-20',
    });
    expect(filtered.totals.calls).toBe(4);
  });

  it('keeps keys without traffic in the breakdown', () => {
    const empty = buildUsageReport([], [{ id: 'key_z', name: 'Idle', keyPrefix: 'dk_zz' }], {
      from: '2026-12-18',
      to: '2026-12-19',
    });
    expect(empty.perKey[0]!.totals.calls).toBe(0);
    expect(empty.perKey[0]!.series).toHaveLength(2);
  });
});

describe('usageReportToCsv', () => {
  const report = buildUsageReport(events, keys, { from: '2026-12-18', to: '2026-12-20' });
  const csv = usageReportToCsv(report);

  it('writes a header and one row per key per day plus totals', () => {
    const lines = csv.trimEnd().split('\n');
    expect(lines[0]).toBe(
      'apiKeyId,keyName,date,calls,errors,errors4xx,errors5xx,avgLatencyMs,p95LatencyMs'
    );
    // 1 header + 2 keys * (3 days + 1 TOTAL row) + 1 grand TOTAL row.
    expect(lines).toHaveLength(1 + 2 * (3 + 1) + 1);
    expect(lines.at(-1)).toMatch(/^,ALL_KEYS,TOTAL,4,2,1,1,/);
  });

  it('escapes commas and quotes in key names', () => {
    expect(csv).toContain('"Billing, ""prod"" key"');
  });

  it('emits per-key daily metrics as plain rows', () => {
    expect(csv).toContain('key_a,');
    expect(csv).toContain('2026-12-19,2,1,1,0,70,100');
    expect(csv).toContain('2026-12-20,1,0,0,0,200,200');
  });
});

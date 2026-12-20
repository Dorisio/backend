import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { Session } from 'node:inspector/promises';
import path from 'node:path';
import { monitorEventLoopDelay, performance, type IntervalHistogram } from 'node:perf_hooks';

export interface EndpointStats {
  endpoint: string;
  count: number;
  errorCount: number;
  minMs: number;
  maxMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  totalMs: number;
  lastSampledAt: string;
}

export interface HotPathEntry extends EndpointStats {
  shareOfTotalTimePct: number;
  exceedsP95Threshold: boolean;
}

export interface ProfilingSummary {
  collectedAt: string;
  uptimeSeconds: number;
  eventLoop: {
    minMs: number;
    maxMs: number;
    meanMs: number;
    p95Ms: number;
    p99Ms: number;
  };
  memory: {
    rssBytes: number;
    heapTotalBytes: number;
    heapUsedBytes: number;
    externalBytes: number;
  };
  endpoints: EndpointStats[];
  hotPaths: HotPathEntry[];
}

export interface ProfilingSnapshot {
  id: string;
  label: string;
  createdAt: string;
  isBaseline: boolean;
  summary: ProfilingSummary;
}

export interface EndpointTrendDelta {
  endpoint: string;
  baselineAvgMs: number;
  currentAvgMs: number;
  avgDeltaMs: number;
  avgDeltaPct: number;
  baselineP95Ms: number;
  currentP95Ms: number;
  p95DeltaMs: number;
  p95DeltaPct: number;
  improved: boolean;
}

interface EndpointBucket {
  count: number;
  errorCount: number;
  minMs: number;
  maxMs: number;
  totalMs: number;
  samples: number[];
  lastSampledAt: string;
}

const MAX_SAMPLES_PER_ENDPOINT = 1000;
const DEFAULT_P95_THRESHOLD_MS = 100;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export class EndpointProfiler {
  private readonly buckets = new Map<string, EndpointBucket>();
  private readonly loopMonitor: IntervalHistogram;

  constructor() {
    this.loopMonitor = monitorEventLoopDelay({ resolution: 20 });
    this.loopMonitor.enable();
  }

  record(endpoint: string, durationMs: number, statusCode: number): void {
    const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    const nowIso = new Date().toISOString();
    let bucket = this.buckets.get(endpoint);
    if (!bucket) {
      bucket = {
        count: 0,
        errorCount: 0,
        minMs: safeDuration,
        maxMs: safeDuration,
        totalMs: 0,
        samples: [],
        lastSampledAt: nowIso,
      };
      this.buckets.set(endpoint, bucket);
    }

    bucket.count += 1;
    if (statusCode >= 500) bucket.errorCount += 1;
    if (safeDuration < bucket.minMs) bucket.minMs = safeDuration;
    if (safeDuration > bucket.maxMs) bucket.maxMs = safeDuration;
    bucket.totalMs += safeDuration;
    bucket.lastSampledAt = nowIso;

    bucket.samples.push(safeDuration);
    if (bucket.samples.length > MAX_SAMPLES_PER_ENDPOINT) {
      bucket.samples.shift();
    }
  }

  getEndpointStats(): EndpointStats[] {
    const stats: EndpointStats[] = [];
    for (const [endpoint, bucket] of this.buckets.entries()) {
      const sorted = [...bucket.samples].sort((a, b) => a - b);
      stats.push({
        endpoint,
        count: bucket.count,
        errorCount: bucket.errorCount,
        minMs: round2(bucket.minMs),
        maxMs: round2(bucket.maxMs),
        avgMs: round2(bucket.totalMs / bucket.count),
        p50Ms: round2(percentile(sorted, 50)),
        p95Ms: round2(percentile(sorted, 95)),
        p99Ms: round2(percentile(sorted, 99)),
        totalMs: round2(bucket.totalMs),
        lastSampledAt: bucket.lastSampledAt,
      });
    }
    return stats.sort((a, b) => b.totalMs - a.totalMs);
  }

  getHotPaths(options: { limit?: number; p95ThresholdMs?: number } = {}): HotPathEntry[] {
    const limit = options.limit ?? 10;
    const threshold = options.p95ThresholdMs ?? DEFAULT_P95_THRESHOLD_MS;
    const endpoints = this.getEndpointStats();
    const grandTotalMs = endpoints.reduce((sum, e) => sum + e.totalMs, 0);

    return endpoints.slice(0, limit).map((entry) => ({
      ...entry,
      shareOfTotalTimePct: grandTotalMs > 0 ? round2((entry.totalMs / grandTotalMs) * 100) : 0,
      exceedsP95Threshold: entry.p95Ms >= threshold,
    }));
  }

  getSummary(options: { hotPathLimit?: number; p95ThresholdMs?: number } = {}): ProfilingSummary {
    const mem = process.memoryUsage();
    const nsToMs = (ns: number) => (Number.isFinite(ns) && ns > 0 ? round2(ns / 1e6) : 0);

    return {
      collectedAt: new Date().toISOString(),
      uptimeSeconds: round2(process.uptime()),
      eventLoop: {
        minMs: nsToMs(this.loopMonitor.min),
        maxMs: nsToMs(this.loopMonitor.max),
        meanMs: nsToMs(this.loopMonitor.mean),
        p95Ms: nsToMs(this.loopMonitor.percentile(95)),
        p99Ms: nsToMs(this.loopMonitor.percentile(99)),
      },
      memory: {
        rssBytes: mem.rss,
        heapTotalBytes: mem.heapTotal,
        heapUsedBytes: mem.heapUsed,
        externalBytes: mem.external,
      },
      endpoints: this.getEndpointStats(),
      hotPaths: this.getHotPaths({
        limit: options.hotPathLimit,
        p95ThresholdMs: options.p95ThresholdMs,
      }),
    };
  }

  reset(): void {
    this.buckets.clear();
    this.loopMonitor.reset();
  }
}

export const defaultProfiler = new EndpointProfiler();

export function getProfilingDataDir(overrideDir?: string): string {
  return overrideDir ?? process.env.PROFILING_DATA_DIR ?? path.resolve(process.cwd(), 'profiling-data');
}

export function compareWithBaseline(
  baseline: ProfilingSummary,
  current: ProfilingSummary
): EndpointTrendDelta[] {
  const baselineMap = new Map(baseline.endpoints.map((e) => [e.endpoint, e]));
  const deltas: EndpointTrendDelta[] = [];

  for (const cur of current.endpoints) {
    const base = baselineMap.get(cur.endpoint);
    if (!base) continue;

    const avgDeltaMs = round2(cur.avgMs - base.avgMs);
    const avgDeltaPct = base.avgMs > 0 ? round2((avgDeltaMs / base.avgMs) * 100) : 0;
    const p95DeltaMs = round2(cur.p95Ms - base.p95Ms);
    const p95DeltaPct = base.p95Ms > 0 ? round2((p95DeltaMs / base.p95Ms) * 100) : 0;

    deltas.push({
      endpoint: cur.endpoint,
      baselineAvgMs: base.avgMs,
      currentAvgMs: cur.avgMs,
      avgDeltaMs,
      avgDeltaPct,
      baselineP95Ms: base.p95Ms,
      currentP95Ms: cur.p95Ms,
      p95DeltaMs,
      p95DeltaPct,
      improved: avgDeltaMs <= 0 && p95DeltaMs <= 0,
    });
  }

  return deltas;
}

export async function saveProfilingSnapshot(
  summary: ProfilingSummary,
  options: { dir?: string; label?: string; isBaseline?: boolean } = {}
): Promise<{ snapshot: ProfilingSnapshot; filePath: string; baselinePath: string | null }> {
  const dir = getProfilingDataDir(options.dir);
  await mkdir(dir, { recursive: true });

  const id = `snapshot-${Date.now()}`;
  const snapshot: ProfilingSnapshot = {
    id,
    label: options.label ?? (options.isBaseline ? 'baseline' : 'manual'),
    createdAt: new Date().toISOString(),
    isBaseline: Boolean(options.isBaseline),
    summary,
  };

  const filePath = path.join(dir, `${id}.json`);
  await writeFile(filePath, JSON.stringify(snapshot, null, 2), 'utf8');

  let baselinePath: string | null = null;
  if (options.isBaseline) {
    baselinePath = path.join(dir, 'baseline.json');
    await writeFile(baselinePath, JSON.stringify(snapshot, null, 2), 'utf8');
  }

  return { snapshot, filePath, baselinePath };
}

export async function loadProfilingTrends(dirOverride?: string): Promise<{
  baseline: ProfilingSnapshot | null;
  snapshots: ProfilingSnapshot[];
  deltasFromBaseline: EndpointTrendDelta[];
}> {
  const dir = getProfilingDataDir(dirOverride);
  let files: string[] = [];
  try {
    files = await readdir(dir);
  } catch {
    return { baseline: null, snapshots: [], deltasFromBaseline: [] };
  }

  let baseline: ProfilingSnapshot | null = null;
  if (files.includes('baseline.json')) {
    const raw = await readFile(path.join(dir, 'baseline.json'), 'utf8');
    baseline = JSON.parse(raw) as ProfilingSnapshot;
  }

  const snapshotFiles = files.filter((f) => f.startsWith('snapshot-') && f.endsWith('.json')).sort();
  const snapshots: ProfilingSnapshot[] = [];
  for (const file of snapshotFiles) {
    const raw = await readFile(path.join(dir, file), 'utf8');
    snapshots.push(JSON.parse(raw) as ProfilingSnapshot);
  }

  const latest = snapshots[snapshots.length - 1];
  const deltasFromBaseline =
    baseline && latest ? compareWithBaseline(baseline.summary, latest.summary) : [];

  return { baseline, snapshots, deltasFromBaseline };
}

// ── V8 CPU Profiler (node:inspector/promises) ────────────────────────────────

let activeCpuSession: Session | null = null;

export async function startCpuProfile(): Promise<{ startedAt: string }> {
  if (activeCpuSession) {
    throw new Error('A CPU profiling session is already running');
  }
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.start');
  activeCpuSession = session;
  return { startedAt: new Date().toISOString() };
}

export interface CpuHotFunction {
  functionName: string;
  url: string;
  lineNumber: number;
  hitCount: number;
}

export async function stopCpuProfile(dirOverride?: string): Promise<{
  filePath: string;
  totalHits: number;
  hotFunctions: CpuHotFunction[];
}> {
  if (!activeCpuSession) {
    throw new Error('No active CPU profiling session');
  }
  const session = activeCpuSession;
  activeCpuSession = null;

  try {
    const { profile } = await session.post('Profiler.stop');
    const dir = getProfilingDataDir(dirOverride);
    await mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `cpu-${Date.now()}.cpuprofile`);
    await writeFile(filePath, JSON.stringify(profile), 'utf8');

    const nodes = (profile as { nodes?: Array<any> }).nodes ?? [];
    let totalHits = 0;
    const hotFunctions: CpuHotFunction[] = [];

    for (const node of nodes) {
      const hits = typeof node.hitCount === 'number' ? node.hitCount : 0;
      totalHits += hits;
      if (hits > 0 && node.callFrame) {
        hotFunctions.push({
          functionName: node.callFrame.functionName || '(anonymous)',
          url: node.callFrame.url || '(native)',
          lineNumber: node.callFrame.lineNumber ?? 0,
          hitCount: hits,
        });
      }
    }

    hotFunctions.sort((a, b) => b.hitCount - a.hitCount);
    return {
      filePath,
      totalHits,
      hotFunctions: hotFunctions.slice(0, 15),
    };
  } finally {
    session.disconnect();
  }
}

export { performance };

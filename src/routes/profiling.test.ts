import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compareWithBaseline,
  EndpointProfiler,
  loadProfilingTrends,
  saveProfilingSnapshot,
  startCpuProfile,
  stopCpuProfile,
} from '../lib/profiling';
import { profilingOnRequestHook, profilingOnResponseHook, profilingRoutes } from './profiling';

describe('Performance profiling tools (#262)', () => {
  const tempDirs: string[] = [];
  const originalProfilingDir = process.env.PROFILING_DATA_DIR;

  afterEach(async () => {
    if (originalProfilingDir === undefined) {
      delete process.env.PROFILING_DATA_DIR;
    } else {
      process.env.PROFILING_DATA_DIR = originalProfilingDir;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dorisio-prof-'));
    tempDirs.push(dir);
    return dir;
  }

  it('collects profiling data for endpoints and identifies hot paths', async () => {
    const profiler = new EndpointProfiler();
    const app = Fastify();
    app.addHook('onRequest', profilingOnRequestHook());
    app.addHook('onResponse', profilingOnResponseHook(profiler));

    app.get('/fast', async () => ({ ok: true }));
    app.get('/slow', async () => {
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true };
    });
    await app.ready();

    await app.inject({ method: 'GET', url: '/fast' });
    await app.inject({ method: 'GET', url: '/fast' });
    await app.inject({ method: 'GET', url: '/slow' });

    const summary = profiler.getSummary({ hotPathLimit: 5, p95ThresholdMs: 20 });
    expect(summary.endpoints).toHaveLength(2);
    expect(summary.hotPaths[0].endpoint).toBe('GET /slow');
    expect(summary.hotPaths[0].exceedsP95Threshold).toBe(true);
    expect(summary.hotPaths[0].shareOfTotalTimePct).toBeGreaterThan(50);
  });

  it('stores baseline and trend snapshots and measures performance improvements', async () => {
    const dir = await makeTempDir();

    const baselineProfiler = new EndpointProfiler();
    baselineProfiler.record('GET /api/v1/creators/discover', 80, 200);
    baselineProfiler.record('GET /api/v1/creators/discover', 100, 200);
    const baselineSummary = baselineProfiler.getSummary();

    await saveProfilingSnapshot(baselineSummary, { dir, label: 'baseline', isBaseline: true });

    const improvedProfiler = new EndpointProfiler();
    improvedProfiler.record('GET /api/v1/creators/discover', 20, 200);
    improvedProfiler.record('GET /api/v1/creators/discover', 25, 200);
    const improvedSummary = improvedProfiler.getSummary();

    await saveProfilingSnapshot(improvedSummary, { dir, label: 'after-cache' });

    const trends = await loadProfilingTrends(dir);
    expect(trends.baseline?.isBaseline).toBe(true);
    expect(trends.snapshots).toHaveLength(2);
    expect(trends.deltasFromBaseline).toHaveLength(1);
    expect(trends.deltasFromBaseline[0]).toMatchObject({
      endpoint: 'GET /api/v1/creators/discover',
      improved: true,
    });
    expect(trends.deltasFromBaseline[0].avgDeltaMs).toBeLessThan(0);

    const directDelta = compareWithBaseline(baselineSummary, improvedSummary);
    expect(directDelta[0].avgDeltaPct).toBeLessThan(-50);
  });

  it('exposes admin-protected profiling summary, snapshot, and trends endpoints', async () => {
    const dir = await makeTempDir();
    process.env.PROFILING_DATA_DIR = dir;

    const prisma = {
      auditLog: { create: vi.fn().mockResolvedValue({}) },
      user: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where.id === 'admin_1') return { id: 'admin_1', role: 'admin' };
          if (where.id === 'user_1') return { id: 'user_1', role: 'user' };
          return null;
        }),
      },
    };

    const profiler = new EndpointProfiler();
    const app = Fastify();
    app.addHook('onRequest', profilingOnRequestHook());
    app.addHook('onResponse', profilingOnResponseHook(profiler));
    app.register(profilingRoutes(prisma as any, profiler));
    app.get('/ping', async () => ({ pong: true }));

    await app.inject({ method: 'GET', url: '/ping' });

    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/profiling/summary',
      headers: { 'x-user-id': 'user_1' },
    });
    expect(forbidden.statusCode).toBe(403);

    const summaryRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/profiling/summary',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.json().data.endpoints.some((e: any) => e.endpoint === 'GET /ping')).toBe(
      true
    );

    const snapRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/profiling/snapshot',
      headers: { 'x-user-id': 'admin_1' },
      payload: { label: 'initial-baseline', isBaseline: true },
    });
    expect(snapRes.statusCode).toBe(201);
    expect(snapRes.json().data.baselinePath).toBeTruthy();
    expect(prisma.auditLog.create).toHaveBeenCalledOnce();
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'admin_1',
        action: 'profiling.snapshot',
        resource: 'profiling',
        changes: { isBaseline: true },
        ipAddress: '127.0.0.1',
      }),
    });

    const trendsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/profiling/trends',
      headers: { 'x-user-id': 'admin_1' },
    });
    expect(trendsRes.statusCode).toBe(200);
    expect(trendsRes.json().data.baseline.label).toBe('initial-baseline');
    const cpuRequest = { method: 'POST' as const, headers: { 'x-user-id': 'admin_1' } };
    expect(
      (await app.inject({ ...cpuRequest, url: '/api/v1/admin/profiling/cpu/start' })).statusCode
    ).toBe(200);
    expect(
      (await app.inject({ ...cpuRequest, url: '/api/v1/admin/profiling/cpu/start' })).statusCode
    ).toBe(409);
    expect(
      (await app.inject({ ...cpuRequest, url: '/api/v1/admin/profiling/cpu/stop' })).statusCode
    ).toBe(200);
    expect(prisma.auditLog.create.mock.calls.map(([args]) => args.data.action)).toEqual([
      'profiling.snapshot',
      'profiling.cpu.start',
      'profiling.cpu.stop',
    ]);
    await app.close();
  });

  it('captures a V8 CPU profile via node:inspector/promises', async () => {
    const dir = await makeTempDir();
    await startCpuProfile();

    // Do a small amount of synchronous work while profiling
    let acc = 0;
    for (let i = 0; i < 50_000; i++) acc += i;
    expect(acc).toBeGreaterThan(0);

    const result = await stopCpuProfile(dir);
    expect(result.filePath.endsWith('.cpuprofile')).toBe(true);
    expect(Array.isArray(result.hotFunctions)).toBe(true);
  });
});

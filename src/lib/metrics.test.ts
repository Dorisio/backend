import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { platformRoutes } from '../routes/platform';
import { logger } from '../utils/logger';
import { DatabasePoolMonitor, defaultDbPoolMonitor, instrumentPrismaClient } from './metrics';

describe('Database Connection Pool Monitoring & Metrics (#376)', () => {
  it('collects pool stats and triggers alerts on pool exhaustion', () => {
    const onPoolExhaustion = vi.fn();
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => logger);

    const monitor = new DatabasePoolMonitor({
      poolExhaustionQueueThreshold: 3,
      onPoolExhaustion,
    });

    const healthy = monitor.collectPoolStats({
      poolSize: 10,
      idleCount: 6,
      waitingCount: 0,
    });
    expect(healthy).toEqual({
      poolSize: 10,
      activeConnections: 4,
      idleConnections: 6,
      waitingQueries: 0,
      exhausted: false,
    });
    expect(onPoolExhaustion).not.toHaveBeenCalled();

    const saturated = monitor.collectPoolStats({
      poolSize: 20,
      idleCount: 0,
      waitingCount: 8,
    });
    expect(saturated.activeConnections).toBe(20);
    expect(saturated.waitingQueries).toBe(8);
    expect(saturated.exhausted).toBe(true);
    expect(onPoolExhaustion).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it('tracks query latency histogram and logs slow queries above threshold', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);

    const monitor = new DatabasePoolMonitor({
      slowQueryThresholdMs: 20,
    });

    const fastResult = await monitor.trackQuery(
      { model: 'User', operation: 'findUnique' },
      async () => 'ok'
    );
    expect(fastResult).toBe('ok');

    const wasSlow = monitor.recordQueryDuration(250, {
      model: 'Tip',
      operation: 'findMany',
      query: 'SELECT * FROM "Tip"',
    });
    expect(wasSlow).toBe(true);
    expect(warnSpy).toHaveBeenCalled();

    warnSpy.mockRestore();
  });

  it('instruments Prisma middleware and exposes connection pool metrics on GET /metrics', async () => {
    const middlewares: Array<(params: any, next: (p: any) => Promise<any>) => Promise<any>> = [];
    const fakePrisma = {
      $use: (fn: any) => middlewares.push(fn),
      user: { findUnique: vi.fn() },
      walletFlag: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
      moderationAction: { create: vi.fn() },
    };

    instrumentPrismaClient(fakePrisma, defaultDbPoolMonitor);
    expect(middlewares).toHaveLength(1);

    defaultDbPoolMonitor.collectPoolStats({
      poolSize: 12,
      idleCount: 7,
      waitingCount: 1,
    });

    await middlewares[0]({ model: 'Creator', action: 'findMany' }, async () => []);

    const app = Fastify();
    await app.register(platformRoutes(fakePrisma as any));
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    const body = res.body;

    expect(body).toContain('dorisio_db_pool_active_connections 5');
    expect(body).toContain('dorisio_db_pool_idle_connections 7');
    expect(body).toContain('dorisio_db_pool_waiting_queries 1');
    expect(body).toContain('dorisio_db_query_duration_seconds_count');
    expect(body).toContain('dorisio_db_slow_queries_total');

    await app.close();
  });
});

import { describe, expect, it, vi } from 'vitest';
import { register as promRegister } from 'prom-client';
import {
  getPoolHealthStatus,
  readPoolMetrics,
  updatePoolPrometheusMetrics,
  type PoolLike,
} from './connection';
import { logger } from '../utils/logger';

describe('database connection pool metrics (#315)', () => {
  it('computes active, idle, waiting, total, and max counts from pool state', () => {
    const mockPool: PoolLike = {
      totalCount: 12,
      idleCount: 7,
      waitingCount: 0,
      options: { max: 20 },
    };

    const metrics = readPoolMetrics(mockPool, 5);
    expect(metrics).toEqual({
      active: 5,
      idle: 7,
      waiting: 0,
      total: 12,
      max: 20,
    });
  });

  it('reports ok health status when waiting connections are within threshold', () => {
    const mockPool: PoolLike = {
      totalCount: 10,
      idleCount: 4,
      waitingCount: 2,
      options: { max: 20 },
    };

    const health = getPoolHealthStatus(mockPool, 5);
    expect(health.status).toBe('ok');
    expect(health.pool).toEqual({
      active: 6,
      idle: 4,
      waiting: 2,
      total: 10,
      max: 20,
    });
    expect(health.alert).toBeUndefined();
  });

  it('reports degraded health status and logs alert when waiting exceeds threshold', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const mockPool: PoolLike = {
      totalCount: 20,
      idleCount: 0,
      waitingCount: 8,
      options: { max: 20 },
    };

    const health = getPoolHealthStatus(mockPool, 5);
    expect(health.status).toBe('degraded');
    expect(health.alert).toContain('8');
    expect(health.alert).toContain('5');
    expect(warnSpy).toHaveBeenCalledTimes(1);

    warnSpy.mockRestore();
  });

  it('exports pool metrics to Prometheus registry', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const mockPool: PoolLike = {
      totalCount: 15,
      idleCount: 3,
      waitingCount: 6,
      options: { max: 20 },
    };

    updatePoolPrometheusMetrics(mockPool, 5);

    const metricsText = await promRegister.metrics();
    expect(metricsText).toContain('dorisio_db_pool_active_connections');
    expect(metricsText).toContain('dorisio_db_pool_idle_connections');
    expect(metricsText).toContain('dorisio_db_pool_waiting_clients');
    expect(metricsText).toContain('dorisio_db_pool_total_connections');
    expect(metricsText).toContain('dorisio_db_pool_max_connections');
    expect(metricsText).toContain('dorisio_db_pool_exhaustion_alerts_total');

    warnSpy.mockRestore();
  });
});

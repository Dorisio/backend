import { describe, it, expect, afterEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { healthRoutes, HealthRouteOptions } from './health';
import type { DependencyChecks } from '../lib/health';

const up = () => Promise.resolve();
const down = () => Promise.reject(new Error('connection refused at 10.0.0.5'));
const allUp: DependencyChecks = { db: up, redis: up, stellar: up };

const poolStatus = (status: 'ok' | 'degraded') => () => ({
  status,
  pool: { active: 0, idle: 0, waiting: 0, total: 0, max: 10 },
  waitingThreshold: 5,
});

describe('health routes', () => {
  let app: FastifyInstance;

  const build = async (options: HealthRouteOptions) => {
    app = Fastify();
    await app.register(healthRoutes({ poolStatus: poolStatus('ok'), ...options }));
    return (url: string) => app.inject({ method: 'GET', url });
  };

  afterEach(async () => {
    await app.close();
  });

  it('reports every dependency when all are healthy', async () => {
    const get = await build({ checks: allUp });
    const health = await get('/health');
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ status: 'ok', deps: { db: 'ok', redis: 'ok', stellar: 'ok' } });
    const readiness = await get('/readiness');
    expect(readiness.statusCode).toBe(200);
    expect(readiness.json().status).toBe('ready');
  });

  it.each(['db', 'redis', 'stellar'] as const)('returns 503 when %s is down', async (name) => {
    const get = await build({ checks: { ...allUp, [name]: down } });
    for (const url of ['/health', '/readiness']) {
      const response = await get(url);
      expect(response.statusCode).toBe(503);
      expect(response.json().deps[name]).toBe('error');
      expect(response.body).not.toContain('10.0.0.5');
    }
  });

  it('gives up on a dependency that hangs', async () => {
    const get = await build({ checks: { ...allUp, redis: () => new Promise(() => {}) }, timeoutMs: 20 });
    const response = await get('/readiness');
    expect(response.statusCode).toBe(503);
    expect(response.json().deps).toEqual({ db: 'ok', redis: 'error', stellar: 'ok' });
  });

  it('keeps a busy pool at 200 but marks it degraded', async () => {
    const get = await build({ checks: allUp, poolStatus: poolStatus('degraded') });
    const response = await get('/health');
    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe('degraded');
  });

  it('stays live while dependencies are down', async () => {
    const get = await build({ checks: { db: down, redis: down, stellar: down } });
    const response = await get('/liveness');
    expect(response.statusCode).toBe(200);
    expect(response.json().memory.rss).toBeGreaterThan(0);
  });
});

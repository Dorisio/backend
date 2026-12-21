import type { FastifyInstance } from 'fastify';
import { getPoolHealthStatus } from '../db/connection';
import { checkDependencies, DependencyChecks, DEPENDENCY_TIMEOUT_MS } from '../lib/health';

export interface HealthRouteOptions {
  checks?: DependencyChecks;
  timeoutMs?: number;
  poolStatus?: typeof getPoolHealthStatus;
}

/** `/health`, `/readiness` and `/liveness` probes. */
export function healthRoutes(options: HealthRouteOptions = {}) {
  const { checks, timeoutMs = DEPENDENCY_TIMEOUT_MS, poolStatus = getPoolHealthStatus } = options;

  return async function register(app: FastifyInstance): Promise<void> {
    app.get('/health', async (_request, reply) => {
      const deps = await checkDependencies(checks, timeoutMs);
      const db = poolStatus();
      const healthy = Object.values(deps).every((status) => status === 'ok');
      return reply.status(healthy ? 200 : 503).send({
        // A busy connection pool is reported as degraded but is not an outage.
        status: healthy ? db.status : 'unavailable',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        deps,
        db,
      });
    });

    app.get('/readiness', async (_request, reply) => {
      const deps = await checkDependencies(checks, timeoutMs);
      const ready = Object.values(deps).every((status) => status === 'ok');
      return reply.status(ready ? 200 : 503).send({
        status: ready ? 'ready' : 'not_ready',
        timestamp: new Date().toISOString(),
        deps,
      });
    });

    // Deliberately checks no dependencies: an outage elsewhere must not get the
    // process restarted. A hung event loop simply fails to answer.
    app.get('/liveness', async () => ({
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      memory: process.memoryUsage(),
    }));
  };
}

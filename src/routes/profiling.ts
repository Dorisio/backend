import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requireAdmin } from '../utils/actor';
import {
  compareWithBaseline,
  defaultProfiler,
  EndpointProfiler,
  loadProfilingTrends,
  performance,
  saveProfilingSnapshot,
  startCpuProfile,
  stopCpuProfile,
} from '../lib/profiling';
import { recordRequestOutcome } from '../lib/metrics';

const requestStartTimes = new WeakMap<FastifyRequest, number>();

export function profilingOnRequestHook() {
  return async (request: FastifyRequest) => {
    requestStartTimes.set(request, performance.now());
  };
}

export function profilingOnResponseHook(profiler: EndpointProfiler = defaultProfiler) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const start = requestStartTimes.get(request);
    if (start === undefined) return;
    const durationMs = performance.now() - start;
    const routePath =
      (request.routeOptions as { url?: string } | undefined)?.url ?? request.url.split('?')[0];
    profiler.record(`${request.method} ${routePath}`, durationMs, reply.statusCode);
    // Shared Prometheus series backing the alert rules in infra/monitoring.
    recordRequestOutcome({
      method: request.method,
      url: request.url,
      statusCode: reply.statusCode,
      durationMs,
    });
  };
}

type ProfilingPrisma = Pick<PrismaClient, 'user'>;

export function profilingRoutes(
  prisma: ProfilingPrisma,
  profiler: EndpointProfiler = defaultProfiler
) {
  return async (app: FastifyInstance) => {
    app.get('/api/v1/admin/profiling/summary', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;

      const query = (request.query ?? {}) as Record<string, unknown>;
      const limit = Number(query.limit ?? 10);
      const threshold = Number(query.p95ThresholdMs ?? 100);

      const summary = profiler.getSummary({
        hotPathLimit: Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 10,
        p95ThresholdMs: Number.isFinite(threshold) && threshold > 0 ? threshold : 100,
      });
      return reply.status(200).send(formatSuccess(summary));
    });

    app.post('/api/v1/admin/profiling/snapshot', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;

      const body = (request.body ?? {}) as Record<string, unknown>;
      const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : undefined;
      const isBaseline = body.isBaseline === true;

      const summary = profiler.getSummary();
      const saved = await saveProfilingSnapshot(summary, { label, isBaseline });
      const trends = await loadProfilingTrends();
      const deltas = trends.baseline
        ? compareWithBaseline(trends.baseline.summary, summary)
        : [];

      return reply.status(201).send(
        formatSuccess({
          snapshot: saved.snapshot,
          filePath: saved.filePath,
          baselinePath: saved.baselinePath,
          deltasFromBaseline: deltas,
        })
      );
    });

    app.get('/api/v1/admin/profiling/trends', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;

      const trends = await loadProfilingTrends();
      return reply.status(200).send(formatSuccess(trends));
    });

    app.post('/api/v1/admin/profiling/cpu/start', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;

      try {
        const result = await startCpuProfile();
        return reply.status(200).send(formatSuccess(result));
      } catch (err) {
        return reply
          .status(409)
          .send(formatError((err as Error).message, ErrorCodes.CONFLICT));
      }
    });

    app.post('/api/v1/admin/profiling/cpu/stop', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;

      try {
        const result = await stopCpuProfile();
        return reply.status(200).send(formatSuccess(result));
      } catch (err) {
        return reply
          .status(409)
          .send(formatError((err as Error).message, ErrorCodes.CONFLICT));
      }
    });
  };
}

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requireAdmin } from '../utils/actor';
import { logger } from '../utils/logger';
import { runDiagnostics } from '../lib/incident-diagnostics';

/**
 * Automated incident diagnostics endpoint (docs/runbooks/index.md).
 *
 * POST /api/v1/admin/incidents/diagnose runs the same first-pass checks as
 * `pnpm diagnostics` against this process and returns a report whose findings
 * each link the relevant runbook. Two authentication paths are accepted:
 * an admin user, or the `X-Diagnostics-Token` header matching
 * INCIDENT_DIAGNOSTICS_TOKEN — the latter lets the Alertmanager
 * `incident-diagnostics` webhook receiver trigger initial diagnostics
 * automatically the moment a critical alert fires.
 */

const DIAGNOSTICS_TOKEN_HEADER = 'x-diagnostics-token';

type DiagnosticsPrisma = Pick<PrismaClient, 'user'>;

function diagnosticsTokenFrom(request: FastifyRequest): string | undefined {
  const header = request.headers[DIAGNOSTICS_TOKEN_HEADER];
  return typeof header === 'string' && header.length > 0 ? header : undefined;
}

function baseUrlForSelf(): string {
  return process.env.DIAGNOSTICS_BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? '3000'}`;
}

export function incidentDiagnosticsRoutes(prisma: DiagnosticsPrisma) {
  return async (app: FastifyInstance) => {
    app.post('/api/v1/admin/incidents/diagnose', async (request: FastifyRequest, reply: FastifyReply) => {
      const expectedToken = process.env.INCIDENT_DIAGNOSTICS_TOKEN;
      const providedToken = diagnosticsTokenFrom(request);
      const tokenAuthorized = Boolean(expectedToken) && providedToken === expectedToken;

      if (!tokenAuthorized) {
        if (providedToken !== undefined) {
          logger.warn({ event: 'incident_diagnostics_token_rejected' }, 'Rejected diagnostics request with a bad token');
          return reply.status(401).send(formatError('Authentication is required', ErrorCodes.UNAUTHORIZED));
        }
        const actor = await requireAdmin(prisma, request, reply);
        if (!actor) return reply;
      }

      const report = await runDiagnostics({ baseUrl: baseUrlForSelf(), logFilePath: process.env.DIAGNOSTICS_LOG_FILE });
      logger.info({ ok: report.ok, findings: report.findings.length }, 'Incident diagnostics executed');
      return reply.status(200).send(formatSuccess(report));
    });
  };
}

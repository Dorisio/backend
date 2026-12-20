/**
 * Personal data export endpoints (issue #400).
 *
 * GET /api/v1/export/data?format=json|csv
 *   Authenticated. Starts generating an export in the background (or returns
 *   the caller's export already in progress) and answers 202 with a status URL.
 *
 * GET /api/v1/export/data/:exportId
 *   Authenticated, owner only. Status; once ready, a signed `downloadUrl`
 *   valid until `expiresAt` (7 days by default).
 *
 * GET /api/v1/export/data/:exportId/download?expires=…&signature=…
 *   The signed link itself streams the ZIP archive, so it also works from an
 *   email or a browser without an API session. Expired links return 410.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveActor } from '../utils/actor';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import {
  DataExportService,
  EXPORT_FORMATS,
  dataExportOptionsFromConfig,
  type ExportManifest,
  type ExportPrisma,
} from '../lib/data-export';

const QuerySchema = z.object({
  format: z.enum(EXPORT_FORMATS as [string, ...string[]]).default('json'),
});

function publicManifest(service: DataExportService, manifest: ExportManifest) {
  const expired = service.isExpired(manifest);
  return {
    exportId: manifest.id,
    status: expired ? 'expired' : manifest.status,
    format: manifest.format,
    requestedAt: manifest.requestedAt,
    completedAt: manifest.completedAt ?? null,
    expiresAt: manifest.expiresAt ?? null,
    sizeBytes: manifest.sizeBytes ?? null,
    sha256: manifest.sha256 ?? null,
    truncated: manifest.truncated ?? [],
    statusUrl: `/api/v1/export/data/${manifest.id}`,
    downloadUrl: expired ? null : service.downloadPath(manifest),
  };
}

export function dataExportRoutes(
  prisma: ExportPrisma,
  service: DataExportService = new DataExportService(prisma, dataExportOptionsFromConfig())
) {
  return async (app: FastifyInstance) => {
    app.get('/api/v1/export/data', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const parsed = QuerySchema.safeParse(request.query ?? {});
      if (!parsed.success) {
        return reply.status(400).send(
          formatError('format must be json or csv', ErrorCodes.VALIDATION_ERROR, {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
            })),
          })
        );
      }

      const manifest = await service.request(actor.id, parsed.data.format as 'json' | 'csv');
      return reply
        .status(202)
        .header('location', `/api/v1/export/data/${manifest.id}`)
        .send(formatSuccess(publicManifest(service, manifest)));
    });

    app.get('/api/v1/export/data/:exportId', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;

      const { exportId } = request.params as { exportId: string };
      const manifest = await service.getManifest(exportId);
      // Someone else's export is reported as missing, not forbidden.
      if (!manifest || manifest.userId !== actor.id) {
        return reply.status(404).send(formatError('Export not found', ErrorCodes.NOT_FOUND));
      }
      return reply.send(formatSuccess(publicManifest(service, manifest)));
    });

    app.get('/api/v1/export/data/:exportId/download', async (request, reply) => {
      const { exportId } = request.params as { exportId: string };
      const { expires, signature } = (request.query ?? {}) as { expires?: string; signature?: string };

      const manifest = await service.getManifest(exportId);
      if (!manifest || manifest.status !== 'ready' || !service.verifyDownload(manifest, expires, signature)) {
        return reply.status(404).send(formatError('Export not found', ErrorCodes.NOT_FOUND));
      }
      if (service.isExpired(manifest)) {
        return reply
          .status(410)
          .send(formatError('This download link has expired; request a new export', 'EXPORT_EXPIRED'));
      }

      return reply
        .header('content-type', 'application/zip')
        .header('content-disposition', `attachment; filename="${manifest.fileName}"`)
        .header('cache-control', 'private, no-store')
        .header('x-content-sha256', manifest.sha256 ?? '')
        .send(service.openArchive(manifest.id));
    });
  };
}

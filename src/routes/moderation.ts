import type { FastifyInstance } from 'fastify';
import type { Prisma, PrismaClient, ReportAppealStatus, ReportStatus } from '@prisma/client';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../utils/pagination';
import { requireAdmin, resolveActor } from '../utils/actor';
import { validateIdParams } from '../middleware/validation';
import { logger } from '../utils/logger';
import {
  REPORT_APPEAL_STATUS_VALUES,
  ReportAppealStatusSchema,
  validateStatusEnum,
} from '../lib/status-enums';

/**
 * Report and appeal moderation workflow (#351).
 *
 * Report lifecycle (`Report.status` / `Report.decision`):
 *
 *   reported ──review──▶ investigating ──resolve(approve)──▶ resolved  / approved
 *       │                     │          ──resolve(reject)───▶ dismissed / denied
 *       └──────────resolve────┘
 *
 *   An accepted appeal re-opens the report: resolved|dismissed ──▶ investigating / none.
 *
 * Appeal lifecycle (`ReportAppeal.status`): pending ──▶ accepted | rejected.
 *
 * Every transition is written to the append-only `ModerationAction` trail.
 */

export const REPORT_STATUS = {
  REPORTED: 'reported',
  INVESTIGATING: 'investigating',
  RESOLVED: 'resolved',
  DISMISSED: 'dismissed',
} as const;

export const OPEN_REPORT_STATUSES: ReportStatus[] = [
  REPORT_STATUS.REPORTED,
  REPORT_STATUS.INVESTIGATING,
];
export const CLOSED_REPORT_STATUSES: ReportStatus[] = [
  REPORT_STATUS.RESOLVED,
  REPORT_STATUS.DISMISSED,
];

export const APPEAL_STATUS = {
  PENDING: 'pending',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
} as const;

/** `Report.priorityRank` mirrors `Report.priority`; higher is more urgent. */
export const PRIORITY_RANK: Record<string, number> = { low: 1, normal: 2, high: 3, urgent: 4 };

export const MAX_RESOLUTION_LENGTH = 2000;
export const MAX_APPEAL_MESSAGE_LENGTH = 2000;

type ModerationPrisma = Pick<
  PrismaClient,
  'report' | 'reportAppeal' | 'moderationAction' | 'user' | '$transaction'
>;

type Tx = Prisma.TransactionClient;

/** Thrown inside a transaction when a conditional status update matched nothing. */
class StateConflict extends Error {}

function parsePaging(query: Record<string, unknown>): { page: number; pageSize: number } | null {
  const page = query.page === undefined ? 1 : Number(query.page);
  const pageSize = query.pageSize === undefined ? DEFAULT_PAGE_SIZE : Number(query.pageSize);
  if (!Number.isInteger(page) || page < 1) return null;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) return null;
  return { page, pageSize };
}

function optionalText(value: unknown, max: number): { ok: true; value: string | undefined } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'string' || value.trim().length > max) return { ok: false };
  const trimmed = value.trim();
  return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

async function recordAction(
  tx: Tx,
  data: {
    reportId: string;
    action: string;
    targetType: string;
    targetId: string;
    actorId: string;
    reason?: string;
    metadata?: Prisma.InputJsonValue;
  },
): Promise<void> {
  await tx.moderationAction.create({
    data: { ...data, metadata: data.metadata ?? {} },
  });
}

export function moderationRoutes(prisma: ModerationPrisma) {
  return async (app: FastifyInstance) => {
    app.addHook('preHandler', validateIdParams);
    /**
     * Moderation queue: open reports, most urgent first, then oldest first.
     * Query: status=reported|investigating (default: both), page, pageSize.
     */
    app.get('/api/v1/moderation/reports', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;

      const query = request.query as Record<string, unknown>;
      const paging = parsePaging(query);
      if (!paging) {
        return reply
          .status(400)
          .send(formatError(`page must be >= 1 and pageSize between 1 and ${MAX_PAGE_SIZE}`, ErrorCodes.VALIDATION_ERROR));
      }

      let statuses: ReportStatus[] = OPEN_REPORT_STATUSES;
      if (query.status !== undefined) {
        if (
          typeof query.status !== 'string' ||
          !OPEN_REPORT_STATUSES.includes(query.status as ReportStatus)
        ) {
          return reply
            .status(400)
            .send(formatError(`status must be one of: ${OPEN_REPORT_STATUSES.join(', ')}`, ErrorCodes.VALIDATION_ERROR));
        }
        statuses = [query.status as ReportStatus];
      }

      const where = { status: { in: statuses } };
      const [total, reports] = await Promise.all([
        prisma.report.count({ where }),
        prisma.report.findMany({
          where,
          orderBy: [{ priorityRank: 'desc' }, { createdAt: 'asc' }],
          skip: (paging.page - 1) * paging.pageSize,
          take: paging.pageSize,
          include: { _count: { select: { appeals: true } } },
        }),
      ]);

      return reply.send(
        formatSuccess({
          reports,
          pagination: {
            total,
            page: paging.page,
            pageSize: paging.pageSize,
            totalPages: Math.ceil(total / paging.pageSize),
          },
        }),
      );
    });

    /** Claim a report for review: reported → investigating, assigned to the caller. */
    app.post('/api/v1/moderation/reports/:id/review', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;
      const { id } = request.params as { id: string };

      const report = await prisma.report.findUnique({ where: { id } });
      if (!report) return reply.status(404).send(formatError('Report not found', ErrorCodes.NOT_FOUND));

      try {
        const updated = await prisma.$transaction(async (tx) => {
          const result = await tx.report.updateMany({
            where: { id, status: REPORT_STATUS.REPORTED },
            data: { status: REPORT_STATUS.INVESTIGATING, assignedTo: actor.id },
          });
          if (result.count === 0) throw new StateConflict();
          await recordAction(tx, {
            reportId: id,
            action: 'report.claimed',
            targetType: report.targetType,
            targetId: report.targetId,
            actorId: actor.id,
          });
          return tx.report.findUnique({ where: { id } });
        });
        return reply.send(formatSuccess(updated));
      } catch (error) {
        if (error instanceof StateConflict) {
          return reply
            .status(409)
            .send(formatError(`Only a "${REPORT_STATUS.REPORTED}" report can be claimed for review`, ErrorCodes.CONFLICT, { status: report.status }));
        }
        throw error;
      }
    });

    /**
     * Resolve a report. Body: { decision: "approve" | "reject", resolution?: string }.
     * approve → status resolved, decision approved; reject → status dismissed, decision denied.
     */
    app.post('/api/v1/moderation/reports/:id/resolve', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { decision?: unknown; resolution?: unknown };

      if (body.decision !== 'approve' && body.decision !== 'reject') {
        return reply
          .status(400)
          .send(formatError('decision must be "approve" or "reject"', ErrorCodes.VALIDATION_ERROR));
      }
      const resolution = optionalText(body.resolution, MAX_RESOLUTION_LENGTH);
      if (!resolution.ok) {
        return reply
          .status(400)
          .send(formatError(`resolution must be a string of at most ${MAX_RESOLUTION_LENGTH} characters`, ErrorCodes.VALIDATION_ERROR));
      }

      const report = await prisma.report.findUnique({ where: { id } });
      if (!report) return reply.status(404).send(formatError('Report not found', ErrorCodes.NOT_FOUND));

      const approved = body.decision === 'approve';
      const status = approved ? REPORT_STATUS.RESOLVED : REPORT_STATUS.DISMISSED;

      try {
        const updated = await prisma.$transaction(async (tx) => {
          const result = await tx.report.updateMany({
            where: { id, status: { in: OPEN_REPORT_STATUSES } },
            data: {
              status,
              decision: approved ? 'approved' : 'denied',
              resolution: resolution.value ?? null,
              resolvedBy: actor.id,
              resolvedAt: new Date(),
              assignedTo: report.assignedTo ?? actor.id,
            },
          });
          if (result.count === 0) throw new StateConflict();
          await recordAction(tx, {
            reportId: id,
            action: approved ? 'report.resolved' : 'report.dismissed',
            targetType: report.targetType,
            targetId: report.targetId,
            actorId: actor.id,
            reason: resolution.value,
            metadata: { previousStatus: report.status },
          });
          return tx.report.findUnique({ where: { id } });
        });
        logger.info({ reportId: id, status, actorId: actor.id }, 'Report resolved');
        return reply.send(formatSuccess(updated));
      } catch (error) {
        if (error instanceof StateConflict) {
          return reply
            .status(409)
            .send(formatError('Report is already closed', ErrorCodes.CONFLICT, { status: report.status }));
        }
        throw error;
      }
    });

    /**
     * Appeal a closed report's decision. Only the reporter may appeal, once per report.
     * Body: { message: string }.
     */
    app.post('/api/v1/reports/:id/appeals', async (request, reply) => {
      const actor = await resolveActor(prisma, request, reply);
      if (!actor) return reply;
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { message?: unknown };

      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (message.length === 0 || message.length > MAX_APPEAL_MESSAGE_LENGTH) {
        return reply
          .status(400)
          .send(formatError(`message is required (1-${MAX_APPEAL_MESSAGE_LENGTH} characters)`, ErrorCodes.VALIDATION_ERROR));
      }

      const report = await prisma.report.findUnique({ where: { id } });
      if (!report) return reply.status(404).send(formatError('Report not found', ErrorCodes.NOT_FOUND));
      if (report.reporterId !== actor.id) {
        return reply
          .status(403)
          .send(formatError('Only the reporter can appeal this decision', ErrorCodes.FORBIDDEN));
      }
      if (!CLOSED_REPORT_STATUSES.includes(report.status)) {
        return reply
          .status(409)
          .send(formatError('Only a resolved or dismissed report can be appealed', ErrorCodes.CONFLICT, { status: report.status }));
      }

      const existing = await prisma.reportAppeal.findFirst({
        where: { reportId: id, appellantId: actor.id },
        select: { id: true, status: true },
      });
      if (existing) {
        return reply
          .status(409)
          .send(formatError('This report has already been appealed', ErrorCodes.CONFLICT, { appealId: existing.id, status: existing.status }));
      }

      const appeal = await prisma.$transaction(async (tx) => {
        const created = await tx.reportAppeal.create({
          data: { reportId: id, appellantId: actor.id, message, status: APPEAL_STATUS.PENDING },
        });
        await recordAction(tx, {
          reportId: id,
          action: 'appeal.filed',
          targetType: report.targetType,
          targetId: report.targetId,
          actorId: actor.id,
          metadata: { appealId: created.id, decision: report.decision },
        });
        return created;
      });
      return reply.status(201).send(formatSuccess(appeal));
    });

    /** Appeal queue for admins. Query: status=pending|accepted|rejected (default pending), page, pageSize. */
    app.get('/api/v1/moderation/appeals', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;

      const query = request.query as Record<string, unknown>;
      const paging = parsePaging(query);
      if (!paging) {
        return reply
          .status(400)
          .send(formatError(`page must be >= 1 and pageSize between 1 and ${MAX_PAGE_SIZE}`, ErrorCodes.VALIDATION_ERROR));
      }
      const rawStatus = query.status === undefined ? APPEAL_STATUS.PENDING : query.status;
      const parsedStatus = validateStatusEnum(ReportAppealStatusSchema, rawStatus, 'status');
      if (!parsedStatus.ok) {
        return reply
          .status(400)
          .send(
            formatError(
              `status must be one of: ${REPORT_APPEAL_STATUS_VALUES.join(', ')}`,
              ErrorCodes.VALIDATION_ERROR
            )
          );
      }

      const where: { status: ReportAppealStatus } = { status: parsedStatus.value };
      const [total, appeals] = await Promise.all([
        prisma.reportAppeal.count({ where }),
        prisma.reportAppeal.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          skip: (paging.page - 1) * paging.pageSize,
          take: paging.pageSize,
          include: { report: true },
        }),
      ]);

      return reply.send(
        formatSuccess({
          appeals,
          pagination: {
            total,
            page: paging.page,
            pageSize: paging.pageSize,
            totalPages: Math.ceil(total / paging.pageSize),
          },
        }),
      );
    });

    /**
     * Decide an appeal. Body: { decision: "accept" | "reject", notes?: string }.
     * Accepting re-opens the report (status investigating, decision none) for a fresh review.
     */
    app.post('/api/v1/moderation/appeals/:id/resolve', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { decision?: unknown; notes?: unknown };

      if (body.decision !== 'accept' && body.decision !== 'reject') {
        return reply
          .status(400)
          .send(formatError('decision must be "accept" or "reject"', ErrorCodes.VALIDATION_ERROR));
      }
      const notes = optionalText(body.notes, MAX_RESOLUTION_LENGTH);
      if (!notes.ok) {
        return reply
          .status(400)
          .send(formatError(`notes must be a string of at most ${MAX_RESOLUTION_LENGTH} characters`, ErrorCodes.VALIDATION_ERROR));
      }

      const appeal = await prisma.reportAppeal.findUnique({ where: { id }, include: { report: true } });
      if (!appeal) return reply.status(404).send(formatError('Appeal not found', ErrorCodes.NOT_FOUND));

      const accepted = body.decision === 'accept';

      try {
        const updated = await prisma.$transaction(async (tx) => {
          const result = await tx.reportAppeal.updateMany({
            where: { id, status: APPEAL_STATUS.PENDING },
            data: {
              status: accepted ? APPEAL_STATUS.ACCEPTED : APPEAL_STATUS.REJECTED,
              notes: notes.value ?? null,
              reviewedBy: actor.id,
              reviewedAt: new Date(),
            },
          });
          if (result.count === 0) throw new StateConflict();

          if (accepted) {
            await tx.report.update({
              where: { id: appeal.reportId },
              data: {
                status: REPORT_STATUS.INVESTIGATING,
                decision: 'none',
                assignedTo: actor.id,
                resolvedBy: null,
                resolvedAt: null,
              },
            });
          }

          await recordAction(tx, {
            reportId: appeal.reportId,
            action: 'appeal.resolved',
            targetType: appeal.report.targetType,
            targetId: appeal.report.targetId,
            actorId: actor.id,
            reason: notes.value,
            metadata: {
              appealId: id,
              outcome: accepted ? APPEAL_STATUS.ACCEPTED : APPEAL_STATUS.REJECTED,
              reportReopened: accepted,
              previousReportStatus: appeal.report.status,
              previousDecision: appeal.report.decision,
            },
          });
          return tx.reportAppeal.findUnique({ where: { id }, include: { report: true } });
        });
        return reply.send(formatSuccess(updated));
      } catch (error) {
        if (error instanceof StateConflict) {
          return reply
            .status(409)
            .send(formatError('Appeal has already been decided', ErrorCodes.CONFLICT, { status: appeal.status }));
        }
        throw error;
      }
    });
  };
}

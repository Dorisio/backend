import { PrismaClient } from '@prisma/client';

const SENSITIVE_MODELS = new Set(['User', 'Payment']);
const READ_ACTIONS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
]);

type QueryResult = unknown;

interface MiddlewareParams {
  model?: string;
  action: string;
  args?: { where?: unknown };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function extractResourceId(params: MiddlewareParams): string | undefined {
  const where = asRecord(params.args?.where);
  return stringValue(where?.id);
}

function extractUserIds(
  params: MiddlewareParams,
  result: QueryResult,
): string[] {
  const ids = new Set<string>();
  const resultRecords = Array.isArray(result)
    ? result.map(asRecord).filter((record): record is Record<string, unknown> => record !== null)
    : [asRecord(result)].filter((record): record is Record<string, unknown> => record !== null);

  for (const record of resultRecords) {
    const id = params.model === 'User'
      ? stringValue(record.id)
      : stringValue(record.userId);
    if (id) ids.add(id);
  }

  if (ids.size === 0) {
    const where = asRecord(params.args?.where);
    const id = params.model === 'User'
      ? stringValue(where?.id)
      : stringValue(where?.userId);
    if (id) ids.add(id);
  }

  return [...ids];
}

function resultCount(result: QueryResult): number {
  if (Array.isArray(result)) return result.length;
  if (typeof result === 'number') return result;
  return result === null || result === undefined ? 0 : 1;
}

export function installSensitiveQueryAudit(
  prisma: PrismaClient,
  now = (): Date => new Date(),
): void {
  prisma.$use(async (params, next) => {
    if (
      params.model === undefined ||
      !SENSITIVE_MODELS.has(params.model) ||
      !READ_ACTIONS.has(params.action)
    ) {
      return next(params);
    }

    const result = await next(params);
    const timestamp = now();
    const count = resultCount(result);
    const userIds = extractUserIds(params, result);
    const resourceId = extractResourceId(params);

    const auditRows = userIds.length > 0 ? userIds : [undefined];
    await Promise.all(
      auditRows.map((userId) =>
        prisma.auditLog.create({
          data: {
            userId,
            action: `sensitive.query.${params.action}`,
            resource: params.model.toLowerCase(),
            resourceId,
            changes: {
              queryType: params.action,
              resultCount: count,
              timestamp: timestamp.toISOString(),
              userIds,
            },
            timestamp,
          },
        }),
      ),
    );

    return result;
  });
}

import { AsyncLocalStorage } from 'node:async_hooks';
import type { onRequestHookHandler } from 'fastify';
import { Prisma, type PrismaClient } from '@prisma/client';

export interface AuditContext {
  userId: string | null;
  ipAddress?: string;
  requestId?: string;
}

const contexts = new AsyncLocalStorage<AuditContext>();

/** Use the callback hook so the remaining request lifecycle inherits an isolated store. */
export const auditContextHook: onRequestHookHandler = (request, _reply, done) => {
  contexts.run({ userId: null, ipAddress: request.ip, requestId: request.id }, done);
};

export function setAuditActor(userId: string): void {
  const context = contexts.getStore();
  if (context) context.userId = userId;
}

export function withAuditContext<T>(context: AuditContext, work: () => T): T {
  return contexts.run(context, work);
}

const PRIVATE_FIELD =
  /password|secret|token|credential|authorization|cookie|(?:private|api)[_-]?key|backup[_-]?code|seed[_-]?phrase|mnemonic|otp|payload|content|headers|metadata|message|reason|bio|url/i;

/** Bound and redact snapshots before they reach durable storage (including nested JSON). */
export function redactAuditValue(value: unknown, depth = 0): Prisma.InputJsonValue | null {
  if (value === null || value === undefined) return null;
  if (depth > 10) return '[TRUNCATED]';
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return '[REDACTED]';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string')
    return value.length > 2048 ? `${value.slice(0, 2048)}[TRUNCATED]` : value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value))
    return value.slice(0, 1000).map((item) => redactAuditValue(item, depth + 1));
  if (typeof value === 'object') {
    if ('toJSON' in value && typeof value.toJSON === 'function') {
      return redactAuditValue(value.toJSON(), depth + 1);
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        PRIVATE_FIELD.test(key) ? '[REDACTED]' : redactAuditValue(item, depth + 1),
      ])
    );
  }
  return null;
}

function comparable(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item));
}

/** Only changed fields are retained for updates; creates/deletes retain one sanitized side. */
export function auditChanges(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null
) {
  if (!before || !after)
    return { before: redactAuditValue(before), after: redactAuditValue(after) };
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) => comparable(before[key]) !== comparable(after[key])
  );
  return {
    before: redactAuditValue(Object.fromEntries(keys.map((key) => [key, before[key]]))),
    after: redactAuditValue(Object.fromEntries(keys.map((key) => [key, after[key]]))),
  };
}

type AuditWriter = Pick<PrismaClient, 'auditLog'>;

/** Pass a transaction client to commit a business mutation and its audit entry together. */
export async function auditLog(
  prisma: AuditWriter,
  userId: string | null,
  action: string,
  resource: string,
  resourceId: string | null,
  changes: unknown = {},
  ipAddress = contexts.getStore()?.ipAddress
): Promise<void> {
  await prisma.auditLog.create({
    data: {
      userId,
      action,
      resource,
      resourceId,
      changes: (redactAuditValue(changes) ?? {}) as Prisma.InputJsonObject,
      ipAddress,
      requestId: contexts.getStore()?.requestId,
    },
  });
}

type Row = Record<string, unknown>;
type Arguments = Record<string, any>;
type Delegate = Record<string, (args: Arguments) => Promise<any>>;
type Client = Record<string, any>;
const WRITES = new Set(['create', 'update', 'upsert', 'delete', 'updateMany', 'deleteMany']);
const MAX_AUDITED_BATCH = 1000;

function actionFor(model: string, operation: string, args: Arguments, created: boolean): string {
  if (model === 'user' && created) return 'user.register';
  if (model === 'user' && 'password' in (args.data ?? args.update ?? {})) return 'password.change';
  if (model === 'user' && 'email' in (args.data ?? args.update ?? {})) return 'email.change';
  if (model === 'payout' && created) return 'payout.request';
  const verb = created
    ? 'create'
    : operation === 'upsert'
      ? 'update'
      : operation.replace('Many', '');
  return `${model.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}.${verb}`;
}

/**
 * Application client: every scalar model write and its AuditLog record share a transaction.
 * Existing callback transactions retain their boundary. Reads do not produce audit entries.
 * Raw SQL, nested writes, batch transactions and createMany are intentionally rejected here:
 * those APIs cannot supply reliable per-row before/after snapshots through this adapter.
 * Maintenance/retention uses a separate, unwrapped client.
 */
export function createAuditedClient<T extends PrismaClient>(prisma: T): T {
  const models = new Map(
    Prisma.dmmf.datamodel.models.map((model) => [
      model.name[0].toLowerCase() + model.name.slice(1),
      model,
    ])
  );
  function wrap(client: Client, inTransaction: boolean): Client {
    const delegates = new Map<string, unknown>();
    return new Proxy(client, {
      get(target, property) {
        if (typeof property !== 'string') return Reflect.get(target, property);
        if (property === '$transaction') {
          return (work: unknown, options?: Record<string, unknown>) => {
            if (inTransaction || typeof work !== 'function') {
              throw new Error('The audited client requires callback transactions');
            }
            return target.$transaction((tx: Client) => work(wrap(tx, true)), {
              ...options,
              isolationLevel: 'Serializable',
            });
          };
        }
        if (/^\$(executeRaw|queryRaw)/.test(property)) {
          return () => {
            throw new Error('Raw SQL requires an explicit audited service operation');
          };
        }
        const value = Reflect.get(target, property);
        if (!value || typeof value !== 'object' || typeof value.findMany !== 'function') {
          return typeof value === 'function' ? value.bind(target) : value;
        }
        if (!delegates.has(property)) {
          delegates.set(
            property,
            new Proxy(value, {
              get(delegate, operation) {
                if (typeof operation !== 'string') return Reflect.get(delegate, operation);
                if (property === 'auditLog') {
                  if (operation === 'create') {
                    return (args: Arguments) =>
                      delegate.create({
                        ...args,
                        data: {
                          ...args.data,
                          changes: redactAuditValue(args.data.changes ?? {}),
                          ipAddress: args.data.ipAddress ?? contexts.getStore()?.ipAddress,
                          requestId: args.data.requestId ?? contexts.getStore()?.requestId,
                        },
                      });
                  }
                  if (WRITES.has(operation) || operation.startsWith('createMany')) {
                    return () => {
                      throw new Error('AuditLog is append-only');
                    };
                  }
                }
                if (operation.startsWith('createMany') || operation === 'updateManyAndReturn') {
                  return () => {
                    throw new Error('Use individual writes in an audited callback transaction');
                  };
                }
                if (!WRITES.has(operation) || property === 'auditLog') {
                  const method = Reflect.get(delegate, operation);
                  return typeof method === 'function' ? method.bind(delegate) : method;
                }
                return (args: Arguments = {}) => {
                  const mutate = (tx: Client) => mutateAndAudit(tx, property, operation, args);
                  return inTransaction
                    ? mutate(target)
                    : target.$transaction(mutate, { isolationLevel: 'Serializable' });
                };
              },
            })
          );
        }
        return delegates.get(property);
      },
    });
  }

  async function mutateAndAudit(client: Client, model: string, operation: string, args: Arguments) {
    const delegate = client[model] as Delegate;
    // Relation writes are objects containing Prisma nested-operation names. Scalar increment
    // operators and JSON values remain supported; schema metadata distinguishes them below.
    const schemaModel = models.get(model);
    if (!schemaModel) throw new Error(`Unknown audited model: ${model}`);
    const primary =
      schemaModel.primaryKey?.fields ??
      schemaModel.fields.filter((field) => field.isId).map((field) => field.name);
    if (!primary.length) throw new Error(`Audited model requires a primary key: ${model}`);
    const key = (row: Row) => Object.fromEntries(primary.map((field) => [field, row[field]]));
    const identity = (row: Row) =>
      primary.length === 1 ? String(row[primary[0]]) : JSON.stringify(key(row));
    for (const field of schemaModel?.fields ?? []) {
      if (
        field.kind === 'object' &&
        [args.data, args.create, args.update].some((data) => data?.[field.name] !== undefined)
      ) {
        throw new Error(
          'Use explicit model writes in an audited callback transaction instead of nested writes'
        );
      }
    }
    if (
      [args.data, args.update].some(
        (data) => operation !== 'create' && primary.some((field) => data?.[field] !== undefined)
      )
    ) {
      throw new Error('Audited updates cannot change primary keys');
    }
    const bulk = operation.endsWith('Many');
    let before: Row[] = [];
    if (bulk) {
      before = await delegate.findMany({
        where: args.where,
        take: MAX_AUDITED_BATCH + 1,
        orderBy: primary.map((field) => ({ [field]: 'asc' })),
      });
      if (before.length > MAX_AUDITED_BATCH)
        throw new Error('Audit mutations must be batched to at most 1000 rows');
      if (!before.length) return { count: 0 };
    } else if (operation !== 'create') {
      const row = await delegate.findUnique({ where: args.where });
      if (row) before = [row];
    }
    const mutationArgs = bulk
      ? { ...args, where: { AND: [args.where ?? {}, { OR: before.map(key) }] } }
      : args.select
        ? {
            ...args,
            select: {
              ...args.select,
              ...Object.fromEntries(primary.map((field) => [field, true])),
            },
          }
        : args;
    const result = await delegate[operation](mutationArgs);
    const deleted = operation.startsWith('delete');
    const created = operation === 'create' || (operation === 'upsert' && !before.length);
    const affected = bulk ? before : [result];
    const ids = affected.map(identity);
    const after: Row[] = deleted
      ? []
      : await delegate.findMany({ where: { OR: affected.map(key) } });
    for (const id of ids) {
      const previous = before.find((row) => identity(row) === id) ?? null;
      const current = after.find((row) => identity(row) === id) ?? null;
      if (!deleted && !current) throw new Error('Could not snapshot the audited mutation');
      await auditLog(
        client as AuditWriter,
        contexts.getStore()?.userId ?? (model === 'user' && created ? id : null),
        actionFor(model, operation, args, created),
        model.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
        id,
        auditChanges(previous, current)
      );
    }
    if (!bulk && args.select) {
      return Object.fromEntries(
        Object.entries(result).filter(([field]) => !primary.includes(field) || args.select[field])
      );
    }
    return result;
  }

  return wrap(prisma, false) as T;
}

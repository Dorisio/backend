import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { Counter, register as promRegister } from 'prom-client';
import { formatError, formatSuccess } from '../types/response';
import { ErrorCodes } from '../utils/errors';
import { requireAdmin } from '../utils/actor';
import { logger } from '../utils/logger';

/**
 * Platform hardening routes and hooks:
 *
 * - TTL response cache for frequently read endpoints with Prometheus hit/miss
 *   metrics (#326). Cache is invalidated on any mutating request.
 * - `X-Idempotency-Key` handling for tip submission: retries return the
 *   original tip instead of creating duplicates, and every tip is stored with a
 *   key so the database unique constraint deduplicates (#347).
 * - Wallet flag enforcement: unresolved high/critical flags block payments
 *   that reference the flagged address, plus an admin moderation queue and
 *   resolve workflow (#348).
 * - Team role permissions and audit logging already live in `teams.ts`
 *   (owner > admin > member via `canManageRole`, every membership change writes
 *   a `TeamAuditLog` row); this module exposes them through the shared actor
 *   checks used by the payment/payout endpoints (#314).
 */

const cacheHits = new Counter({
  name: 'dorisio_cache_hits_total',
  help: 'Total cache hits served from the TTL cache',
});
const cacheMisses = new Counter({
  name: 'dorisio_cache_misses_total',
  help: 'Total cache misses that fell through to the handler',
});
const idempotencyReplays = new Counter({
  name: 'dorisio_idempotency_replays_total',
  help: 'Tip submissions short-circuited by an idempotency key match',
});
const walletFlagBlocks = new Counter({
  name: 'dorisio_wallet_flag_blocks_total',
  help: 'Payment attempts blocked because the wallet has an unresolved flag',
});

// ── TTL cache ────────────────────────────────────────────────────────────────

interface CacheEntry {
  payload: string;
  expiresAt: number;
}

const store = new Map<string, CacheEntry>();

/** Read endpoints cached for 5-60s, keyed by method + URL (query included). */
const CACHE_TTL_SECONDS: Array<{ prefix: string; ttl: number }> = [
  { prefix: 'GET /api/v1/creators/discover', ttl: 30 },
  { prefix: 'GET /api/v1/creators/', ttl: 30 },
];

const DEFAULT_CACHE_TTL = 30;

function cacheTtlFor(key: string): number {
  const match = CACHE_TTL_SECONDS.find(({ prefix }) => key.startsWith(prefix));
  return match?.ttl ?? DEFAULT_CACHE_TTL;
}

function isCacheable(request: FastifyRequest): boolean {
  if (request.method !== 'GET') return false;
  const key = `${request.method} ${request.url}`;
  return CACHE_TTL_SECONDS.some(({ prefix }) => key.startsWith(prefix));
}

function cacheKey(request: FastifyRequest): string {
  return `${request.method} ${request.url}`;
}

/** preHandler: serve a fresh cached payload, or count a miss and continue. */
export async function cacheRequestHook(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  if (!isCacheable(request)) return;
  const key = cacheKey(request);
  const entry = store.get(key);
  if (entry && entry.expiresAt > Date.now()) {
    cacheHits.inc();
    return reply.type('application/json').send(entry.payload);
  }
  if (entry) store.delete(key);
  cacheMisses.inc();
}

/** onSend: store successful GET payloads and invalidate on any mutation. */
export async function cacheSendHook(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown
): Promise<unknown> {
  if (request.method !== 'GET') {
    // Invalidate cached reads whenever data changes (create/update/delete).
    if (request.method !== 'HEAD' && request.method !== 'OPTIONS') store.clear();
    return payload;
  }
  if (!isCacheable(request) || reply.statusCode >= 300) return payload;
  if (typeof payload !== 'string') return payload;
  store.set(cacheKey(request), {
    payload,
    expiresAt: Date.now() + cacheTtlFor(cacheKey(request)) * 1000,
  });
  return payload;
}

// ── Idempotency (#347) ───────────────────────────────────────────────────────

const TIP_PATH = '/api/v1/tips';

function headerValue(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * preHandler for tip submission. Reads `X-Idempotency-Key` (falling back to
 * `body.idempotencyKey`), generates one when absent, and replays the stored tip
 * on retry. Deduplication events are logged and counted.
 */
export function idempotencyHook(prisma: Pick<PrismaClient, 'tip'>) {
  return async function hook(request: FastifyRequest, reply: FastifyReply) {
    if (request.method !== 'POST' || !request.url.startsWith(TIP_PATH)) return;
    // Batches carry one optional key per tip and are deduplicated by the route.
    if (request.url.startsWith(`${TIP_PATH}/batch`)) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const key =
      headerValue(request, 'x-idempotency-key') ??
      (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
        ? body.idempotencyKey.trim()
        : undefined);
    const idempotencyKey = key ?? randomUUID();

    const existing = await prisma.tip.findUnique({ where: { idempotencyKey } });
    if (existing) {
      idempotencyReplays.inc();
      logger.info({ idempotencyKey, tipId: existing.id }, 'Idempotent tip replay');
      return reply.send(formatSuccess(existing));
    }
    // Ensure the handler persists the key so the unique constraint dedupes.
    (request.body as Record<string, unknown>).idempotencyKey = idempotencyKey;
  };
}

// ── Wallet flags (#348) ──────────────────────────────────────────────────────

/** Unresolved flags at these severities block outgoing payments. */
const BLOCKED_SEVERITIES = new Set(['high', 'critical']);

const SEVERITY_RANK: Record<string, number> = { low: 1, medium: 2, high: 3, critical: 4 };

function walletAddressFrom(request: FastifyRequest): string | undefined {
  const body = (request.body ?? {}) as Record<string, unknown>;
  for (const candidate of [
    body.walletAddress,
    body.fromAddress,
    body.senderAddress,
    headerValue(request, 'x-wallet-address'),
  ]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

function isPaymentPath(url: string): boolean {
  return url.startsWith(TIP_PATH) || url.includes('/payout');
}

/** preHandler: reject payments referencing a wallet with an open high/critical flag. */
export function walletFlagGuard(prisma: Pick<PrismaClient, 'walletFlag'>) {
  return async function hook(request: FastifyRequest, reply: FastifyReply) {
    if (request.method !== 'POST' || !isPaymentPath(request.url)) return;
    const address = walletAddressFrom(request);
    if (!address) return;
    const flag = await prisma.walletFlag.findUnique({ where: { address } });
    if (!flag || flag.resolved || !BLOCKED_SEVERITIES.has(flag.severity)) return;
    walletFlagBlocks.inc();
    logger.warn({ address, severity: flag.severity, flagId: flag.id }, 'Payment blocked: flagged wallet');
    return reply
      .status(403)
      .send(formatError('This wallet is flagged and cannot receive payments', ErrorCodes.FORBIDDEN));
  };
}

// ── Wallet flag moderation (#348) ────────────────────────────────────────────

type PlatformPrisma = Pick<PrismaClient, 'user' | 'walletFlag' | 'moderationAction'>;

export function platformRoutes(prisma: PlatformPrisma) {
  return async (app: FastifyInstance) => {
    /** Prometheus scrape endpoint for cache hit rate and guard metrics. */
    app.get('/metrics', async (_request, reply) => {
      return reply.type(promRegister.contentType).send(await promRegister.metrics());
    });

    /**
     * Moderation queue: wallet flags, open first, ordered by severity
     * (critical → low) then newest first. `?resolved=true` lists resolved flags.
     */
    app.get('/api/v1/moderation/wallet-flags', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;

      const query = request.query as Record<string, unknown>;
      const resolved = query.resolved === 'true' || query.resolved === '1';
      const flags = await prisma.walletFlag.findMany({
        where: { resolved },
        orderBy: { createdAt: 'desc' },
      });
      flags.sort(
        (a, b) =>
          (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0) ||
          b.createdAt.getTime() - a.createdAt.getTime()
      );
      return reply.status(200).send(formatSuccess({ flags }));
    });

    /**
     * Resolve a flag (admin only). Body: { reason?: string, notes?: string }.
     * Marks the flag resolved and appends a ModerationAction audit entry.
     */
    app.post('/api/v1/moderation/wallet-flags/:id/resolve', async (request, reply) => {
      const actor = await requireAdmin(prisma, request, reply);
      if (!actor) return reply;

      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as Record<string, unknown>;
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!reason) {
        return reply
          .status(400)
          .send(formatError('reason is required', ErrorCodes.VALIDATION_ERROR));
      }

      const flag = await prisma.walletFlag.findUnique({ where: { id } });
      if (!flag) {
        return reply.status(404).send(formatError('Wallet flag not found', ErrorCodes.NOT_FOUND));
      }
      if (flag.resolved) {
        return reply.status(409).send(formatError('Wallet flag is already resolved', ErrorCodes.CONFLICT));
      }

      const updated = await prisma.walletFlag.update({
        where: { id },
        data: {
          resolved: true,
          resolvedAt: new Date(),
          ...(typeof body.notes === 'string' && body.notes.trim()
            ? { notes: body.notes.trim() }
            : {}),
        },
      });
      await prisma.moderationAction.create({
        data: {
          action: 'wallet_flag.resolved',
          targetType: 'wallet',
          targetId: flag.address,
          actorId: actor.id,
          reason,
          metadata: { flagId: flag.id, severity: flag.severity },
        },
      });
      logger.info({ flagId: flag.id, actorId: actor.id, reason }, 'Wallet flag resolved');
      return reply.status(200).send(formatSuccess({ flag: updated }));
    });
  };
}

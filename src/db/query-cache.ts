/**
 * Database query result cache (issue #398).
 *
 * Results are stored under `resource:id` keys (e.g. `creator:abc`) or
 * `query:<sha256>` keys for parameterised reads, with a TTL of
 * `DB_QUERY_CACHE_TTL_MS` (clamped to `DB_QUERY_CACHE_MAX_TTL_MS`). Each entry
 * is also filed under tags such as `model:Tip` or `creator:<id>`; writes
 * invalidate a tag, which drops every entry filed under it.
 *
 * Stores:
 * - `memory`: an LRU bounded by `DB_QUERY_CACHE_MAX_ENTRIES` (per process)
 * - `redis`: shared across instances (`SET … PX`, i.e. SETEX in ms). If Redis
 *   fails, the cache falls back to the memory store and reconnects in the
 *   background, so a Redis outage never fails a request.
 *
 * Writes through Prisma invalidate automatically ({@link installQueryCacheInvalidation}):
 * Tip creates/status updates and Payout creates drop the cached reads that
 * depend on them.
 */
import { createHash } from 'node:crypto';
import { LRUCache } from 'lru-cache';
import { Counter } from 'prom-client';
import type { PrismaClient } from '@prisma/client';
import { getConfig } from '../config/loader';
import { logger } from '../utils/logger';

export const queryCacheHits = new Counter({
  name: 'dorisio_db_query_cache_hits_total',
  help: 'Query cache lookups answered from the cache',
  labelNames: ['resource'] as const,
});

export const queryCacheMisses = new Counter({
  name: 'dorisio_db_query_cache_misses_total',
  help: 'Query cache lookups that had to run the query',
  labelNames: ['resource'] as const,
});

export const queryCacheInvalidations = new Counter({
  name: 'dorisio_db_query_cache_invalidations_total',
  help: 'Cache tags invalidated by writes',
  labelNames: ['tag'] as const,
});

// ── Keys and serialisation ──────────────────────────────────────────────────

/** `resource:id`, e.g. `creator:ck123`. */
export function resourceKey(resource: string, id: string): string {
  return `${resource}:${id}`;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === 'bigint') return JSON.stringify(`${value}n`);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** `query:<sha256>` of a query name and its parameters (key order does not matter). */
export function queryKey(name: string, params: unknown = {}): string {
  const digest = createHash('sha256').update(`${name}\u0000${stableStringify(params)}`).digest('hex');
  return `query:${digest}`;
}

/** JSON that round-trips Dates and BigInts, which Prisma results contain. */
export function serializeCacheValue(value: unknown): string {
  return JSON.stringify(value, function replacer(this: Record<string, unknown>, key, v) {
    const original = this[key];
    if (original instanceof Date) return { $date: original.toISOString() };
    if (typeof v === 'bigint') return { $bigint: v.toString() };
    return v;
  });
}

export function deserializeCacheValue<T>(raw: string): T {
  return JSON.parse(raw, (_key, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.length === 1 && typeof v.$date === 'string') return new Date(v.$date);
      if (keys.length === 1 && typeof v.$bigint === 'string') return BigInt(v.$bigint);
    }
    return v;
  }) as T;
}

// ── Stores ──────────────────────────────────────────────────────────────────

export interface QueryCacheStore {
  readonly name: string;
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlMs: number, tags: string[]): Promise<void>;
  /** Deletes every key filed under the tag. */
  invalidateTag(tag: string): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryQueryCacheStore implements QueryCacheStore {
  readonly name = 'memory';
  private readonly entries: LRUCache<string, string>;
  private readonly tags = new Map<string, Set<string>>();

  constructor(maxEntries: number) {
    this.entries = new LRUCache<string, string>({
      max: maxEntries,
      ttlAutopurge: false,
      dispose: (_value, key) => this.untag(key),
    });
  }

  async get(key: string): Promise<string | undefined> {
    return this.entries.get(key);
  }

  async set(key: string, value: string, ttlMs: number, tags: string[]): Promise<void> {
    this.entries.set(key, value, { ttl: ttlMs });
    for (const tag of tags) {
      let keys = this.tags.get(tag);
      if (!keys) {
        keys = new Set();
        this.tags.set(tag, keys);
      }
      keys.add(key);
    }
  }

  async invalidateTag(tag: string): Promise<void> {
    const keys = this.tags.get(tag);
    if (!keys) return;
    this.tags.delete(tag);
    for (const key of keys) this.entries.delete(key);
  }

  async clear(): Promise<void> {
    this.entries.clear();
    this.tags.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private untag(key: string): void {
    for (const [tag, keys] of this.tags) {
      if (keys.delete(key) && keys.size === 0) this.tags.delete(tag);
    }
  }
}

/** The subset of the ioredis client the Redis store needs. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'PX', ttlMs: number): Promise<unknown>;
  sadd(key: string, ...members: string[]): Promise<unknown>;
  pexpire(key: string, ttlMs: number): Promise<unknown>;
  smembers(key: string): Promise<string[]>;
  del(...keys: string[]): Promise<unknown>;
  scan(cursor: string, match: 'MATCH', pattern: string, count: 'COUNT', n: number): Promise<[string, string[]]>;
}

export class RedisQueryCacheStore implements QueryCacheStore {
  readonly name = 'redis';

  constructor(
    private readonly redis: RedisLike,
    private readonly prefix = 'dorisio:qc:'
  ) {}

  private k(key: string): string {
    return `${this.prefix}${key}`;
  }

  private tagKey(tag: string): string {
    return `${this.prefix}tag:${tag}`;
  }

  async get(key: string): Promise<string | undefined> {
    return (await this.redis.get(this.k(key))) ?? undefined;
  }

  async set(key: string, value: string, ttlMs: number, tags: string[]): Promise<void> {
    await this.redis.set(this.k(key), value, 'PX', ttlMs);
    for (const tag of tags) {
      await this.redis.sadd(this.tagKey(tag), key);
      // A tag set only needs to outlive the entries filed under it.
      await this.redis.pexpire(this.tagKey(tag), ttlMs);
    }
  }

  async invalidateTag(tag: string): Promise<void> {
    const keys = await this.redis.smembers(this.tagKey(tag));
    await this.redis.del(this.tagKey(tag), ...keys.map((key) => this.k(key)));
  }

  async clear(): Promise<void> {
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', `${this.prefix}*`, 'COUNT', 500);
      if (keys.length > 0) await this.redis.del(...keys);
      cursor = next;
    } while (cursor !== '0');
  }
}

/**
 * Uses the primary store (Redis) and switches to the fallback (memory) while
 * the primary is failing. Tag invalidations are applied to both so an entry
 * written to memory during an outage cannot outlive a write.
 */
export class FallbackQueryCacheStore implements QueryCacheStore {
  readonly name: string;
  private degradedUntil = 0;

  constructor(
    private readonly primary: QueryCacheStore,
    private readonly fallback: QueryCacheStore,
    private readonly retryAfterMs = 30_000,
    private readonly now: () => number = Date.now
  ) {
    this.name = `${primary.name}+${fallback.name}`;
  }

  private get degraded(): boolean {
    return this.now() < this.degradedUntil;
  }

  private fail(operation: string, error: unknown): void {
    if (!this.degraded) {
      logger.warn(
        { store: this.primary.name, operation, error: error instanceof Error ? error.message : String(error) },
        'Query cache store failed; using the in-memory fallback'
      );
    }
    this.degradedUntil = this.now() + this.retryAfterMs;
  }

  async get(key: string): Promise<string | undefined> {
    if (!this.degraded) {
      try {
        return await this.primary.get(key);
      } catch (error) {
        this.fail('get', error);
      }
    }
    return this.fallback.get(key);
  }

  async set(key: string, value: string, ttlMs: number, tags: string[]): Promise<void> {
    if (!this.degraded) {
      try {
        await this.primary.set(key, value, ttlMs, tags);
        return;
      } catch (error) {
        this.fail('set', error);
      }
    }
    await this.fallback.set(key, value, ttlMs, tags);
  }

  async invalidateTag(tag: string): Promise<void> {
    await this.fallback.invalidateTag(tag);
    try {
      await this.primary.invalidateTag(tag);
    } catch (error) {
      this.fail('invalidate', error);
    }
  }

  async clear(): Promise<void> {
    await this.fallback.clear();
    try {
      await this.primary.clear();
    } catch (error) {
      this.fail('clear', error);
    }
  }
}

// ── Cache ───────────────────────────────────────────────────────────────────

export interface QueryCacheOptions {
  enabled: boolean;
  defaultTtlMs: number;
  maxTtlMs: number;
}

export interface CacheReadOptions {
  /** Label for the hit/miss metrics, e.g. `creator`. Defaults to the key prefix. */
  resource?: string;
  /** Tags whose invalidation must drop this entry. */
  tags?: string[];
  ttlMs?: number;
}

export class QueryCache {
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(
    readonly store: QueryCacheStore,
    readonly options: QueryCacheOptions
  ) {}

  get enabled(): boolean {
    return this.options.enabled;
  }

  /**
   * Returns the cached value for `key`, or runs `load`, caches its result and
   * returns it. Concurrent misses for one key share a single `load` call. A
   * cached `null` counts as a hit. Store failures never fail the read.
   */
  async getOrLoad<T>(key: string, load: () => Promise<T>, options: CacheReadOptions = {}): Promise<T> {
    if (!this.options.enabled) return load();
    const resource = options.resource ?? key.split(':', 1)[0];

    let cached: string | undefined;
    try {
      cached = await this.store.get(key);
    } catch (error) {
      logger.warn({ key, error: String(error) }, 'Query cache read failed');
    }
    if (cached !== undefined) {
      queryCacheHits.inc({ resource });
      return deserializeCacheValue<T>(cached);
    }
    queryCacheMisses.inc({ resource });

    const pending = this.inflight.get(key);
    if (pending) return pending as Promise<T>;

    const promise = (async () => {
      const value = await load();
      if (value !== undefined) {
        const ttlMs = Math.min(options.ttlMs ?? this.options.defaultTtlMs, this.options.maxTtlMs);
        try {
          await this.store.set(key, serializeCacheValue(value), ttlMs, options.tags ?? []);
        } catch (error) {
          logger.warn({ key, error: String(error) }, 'Query cache write failed');
        }
      }
      return value;
    })();
    this.inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inflight.delete(key);
    }
  }

  async invalidate(...tags: string[]): Promise<void> {
    for (const tag of new Set(tags)) {
      queryCacheInvalidations.inc({ tag: tag.split(':', 1)[0] });
      try {
        await this.store.invalidateTag(tag);
      } catch (error) {
        logger.warn({ tag, error: String(error) }, 'Query cache invalidation failed');
      }
    }
  }
}

/** Tag for every cached read of a Prisma model. */
export const modelTag = (model: string): string => `model:${model}`;
/** Tag for cached reads scoped to one creator. */
export const creatorTag = (creatorId: string): string => `creator:${creatorId}`;

let sharedCache: QueryCache | null = null;

/** The process-wide cache built from configuration. */
export function getQueryCache(): QueryCache {
  if (sharedCache) return sharedCache;
  const cfg = getConfig();
  const memory = new MemoryQueryCacheStore(cfg.DB_QUERY_CACHE_MAX_ENTRIES);
  let store: QueryCacheStore = memory;

  if (cfg.DB_QUERY_CACHE_ENABLED && cfg.DB_QUERY_CACHE_STORE === 'redis') {
    store = new FallbackQueryCacheStore(new LazyRedisStore(cfg.REDIS_URL), memory);
  }

  sharedCache = new QueryCache(store, {
    enabled: cfg.DB_QUERY_CACHE_ENABLED,
    defaultTtlMs: cfg.DB_QUERY_CACHE_TTL_MS,
    maxTtlMs: cfg.DB_QUERY_CACHE_MAX_TTL_MS,
  });
  return sharedCache;
}

/** Replaces the shared cache (tests). */
export function setQueryCache(cache: QueryCache | null): void {
  sharedCache = cache;
}

/** Connects to Redis on first use so importing this module never opens a socket. */
class LazyRedisStore implements QueryCacheStore {
  readonly name = 'redis';
  private inner: Promise<RedisQueryCacheStore> | null = null;

  constructor(private readonly url: string) {}

  private store(): Promise<RedisQueryCacheStore> {
    if (!this.inner) {
      this.inner = import('ioredis').then(({ Redis }) => {
        const client = new Redis(this.url, {
          lazyConnect: false,
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
        });
        client.on('error', (error: Error) => {
          logger.debug({ error: error.message }, 'Query cache Redis connection error');
        });
        return new RedisQueryCacheStore(client as unknown as RedisLike);
      });
    }
    return this.inner;
  }

  async get(key: string) {
    return (await this.store()).get(key);
  }
  async set(key: string, value: string, ttlMs: number, tags: string[]) {
    return (await this.store()).set(key, value, ttlMs, tags);
  }
  async invalidateTag(tag: string) {
    return (await this.store()).invalidateTag(tag);
  }
  async clear() {
    return (await this.store()).clear();
  }
}

// ── Write-driven invalidation ───────────────────────────────────────────────

const WRITE_ACTIONS = new Set([
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
]);

interface WriteParams {
  model?: string;
  action: string;
  args?: { data?: unknown; where?: unknown; create?: unknown; update?: unknown };
}

function stringField(value: unknown, field: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = (value as Record<string, unknown>)[field];
  return typeof v === 'string' ? v : undefined;
}

function touchesStatus(args: WriteParams['args']): boolean {
  const data = (args?.data ?? args?.update) as Record<string, unknown> | undefined;
  return !!data && typeof data === 'object' && 'status' in data;
}

/**
 * Tags a Prisma write must invalidate, or `[]` when no cached read depends on
 * it. Covers the writes named in #398: Tip.create, Tip status updates and
 * Payout.create, plus deletes and Creator updates (earnings/balance), which
 * change the same cached figures.
 */
export function invalidationTagsFor(params: WriteParams, result: unknown): string[] {
  if (!params.model || !WRITE_ACTIONS.has(params.action)) return [];
  const creatorId =
    stringField(result, 'creatorId') ??
    stringField(params.args?.data, 'creatorId') ??
    stringField(params.args?.create, 'creatorId') ??
    stringField(params.args?.where, 'creatorId');

  const tags: string[] = [];
  switch (params.model) {
    case 'Tip': {
      const relevant =
        params.action.startsWith('create') ||
        params.action.startsWith('delete') ||
        params.action === 'upsert' ||
        touchesStatus(params.args);
      if (!relevant) return [];
      tags.push(modelTag('Tip'));
      if (creatorId) tags.push(creatorTag(creatorId));
      break;
    }
    case 'Payout': {
      tags.push(modelTag('Payout'));
      if (creatorId) tags.push(creatorTag(creatorId));
      break;
    }
    case 'Creator': {
      tags.push(modelTag('Creator'));
      const id = stringField(result, 'id') ?? stringField(params.args?.where, 'id');
      if (id) tags.push(creatorTag(id));
      break;
    }
    default:
      return [];
  }
  return tags;
}

/**
 * Invalidates cached reads after Prisma writes. Invalidation runs in `finally`
 * so a write that fails half way cannot leave stale data cached.
 */
export function installQueryCacheInvalidation(
  prisma: { $use: PrismaClient['$use'] },
  cache: QueryCache = getQueryCache()
): void {
  prisma.$use(async (params, next) => {
    let result: unknown;
    try {
      result = await next(params);
      return result;
    } finally {
      const tags = invalidationTagsFor(params, result);
      if (tags.length > 0) await cache.invalidate(...tags);
    }
  });
}

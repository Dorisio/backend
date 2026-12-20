import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FallbackQueryCacheStore,
  MemoryQueryCacheStore,
  QueryCache,
  RedisQueryCacheStore,
  creatorTag,
  deserializeCacheValue,
  installQueryCacheInvalidation,
  invalidationTagsFor,
  modelTag,
  queryCacheHits,
  queryCacheMisses,
  queryKey,
  resourceKey,
  serializeCacheValue,
  type RedisLike,
} from './query-cache';

const options = { enabled: true, defaultTtlMs: 60_000, maxTtlMs: 300_000 };

function memoryCache(maxEntries = 100) {
  return new QueryCache(new MemoryQueryCacheStore(maxEntries), options);
}

async function metricValue(metric: typeof queryCacheHits, resource: string): Promise<number> {
  const { values } = await metric.get();
  return values.find((v) => v.labels.resource === resource)?.value ?? 0;
}

type Params = { model?: string; action: string; args?: any };
type Middleware = (params: Params, next: (p: Params) => Promise<unknown>) => Promise<unknown>;

function fakeClient(handler: (params: Params) => Promise<unknown>) {
  const middleware: Middleware[] = [];
  const dispatch = (index: number, params: Params): Promise<unknown> =>
    index < middleware.length
      ? middleware[index](params, (next) => dispatch(index + 1, next))
      : handler(params);
  return { $use: (fn: Middleware) => middleware.push(fn), run: (p: Params) => dispatch(0, p) };
}

/** In-memory Redis double implementing the commands the store uses. */
function fakeRedis(): RedisLike & { data: Map<string, string>; sets: Map<string, Set<string>> } {
  const data = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  return {
    data,
    sets,
    get: async (key) => data.get(key) ?? null,
    set: async (key, value) => {
      data.set(key, value);
      return 'OK';
    },
    sadd: async (key, ...members) => {
      const set = sets.get(key) ?? new Set<string>();
      members.forEach((m) => set.add(m));
      sets.set(key, set);
      return members.length;
    },
    pexpire: async () => 1,
    smembers: async (key) => [...(sets.get(key) ?? [])],
    del: async (...keys) => {
      keys.forEach((k) => {
        data.delete(k);
        sets.delete(k);
      });
      return keys.length;
    },
    scan: async (_cursor, _m, pattern) => {
      const prefix = pattern.replace(/\*$/, '');
      return ['0', [...data.keys(), ...sets.keys()].filter((k) => k.startsWith(prefix))];
    },
  };
}

describe('QueryCache', () => {
  beforeEach(() => {
    queryCacheHits.reset();
    queryCacheMisses.reset();
  });

  it('serves the second identical query from the cache', async () => {
    const cache = memoryCache();
    const query = vi.fn(async () => ({ id: 'c1', username: 'alice', createdAt: new Date('2026-01-01T00:00:00Z') }));

    const first = await cache.getOrLoad(resourceKey('creator', 'alice'), query, { tags: [modelTag('Creator')] });
    const second = await cache.getOrLoad(resourceKey('creator', 'alice'), query, { tags: [modelTag('Creator')] });

    expect(query).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second.createdAt).toBeInstanceOf(Date);
    expect(await metricValue(queryCacheMisses, 'creator')).toBe(1);
    expect(await metricValue(queryCacheHits, 'creator')).toBe(1);
  });

  it('caches null results as hits', async () => {
    const cache = memoryCache();
    const query = vi.fn(async () => null);
    await cache.getOrLoad('creator:missing', query);
    await cache.getOrLoad('creator:missing', query);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('shares one load between concurrent misses', async () => {
    const cache = memoryCache();
    let resolve!: (v: number) => void;
    const query = vi.fn(() => new Promise<number>((r) => (resolve = r)));
    const a = cache.getOrLoad('query:x', query);
    const b = cache.getOrLoad('query:x', query);
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    resolve(42);
    await expect(Promise.all([a, b])).resolves.toEqual([42, 42]);
  });

  it('expires entries after the TTL', async () => {
    const cache = new QueryCache(new MemoryQueryCacheStore(10), { ...options, defaultTtlMs: 20 });
    const query = vi.fn(async () => 1);
    await cache.getOrLoad('query:ttl', query);
    await cache.getOrLoad('query:ttl', query);
    expect(query).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    await cache.getOrLoad('query:ttl', query);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('runs the query every time when disabled', async () => {
    const cache = new QueryCache(new MemoryQueryCacheStore(10), { ...options, enabled: false });
    const query = vi.fn(async () => 1);
    await cache.getOrLoad('query:off', query);
    await cache.getOrLoad('query:off', query);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('drops tagged entries on invalidation only', async () => {
    const cache = memoryCache();
    const tips = vi.fn(async () => [1, 2]);
    const other = vi.fn(async () => 'kept');
    await cache.getOrLoad('query:tips', tips, { tags: [modelTag('Tip'), creatorTag('c1')] });
    await cache.getOrLoad('query:other', other, { tags: [modelTag('User')] });

    await cache.invalidate(creatorTag('c1'));
    await cache.getOrLoad('query:tips', tips, { tags: [modelTag('Tip')] });
    await cache.getOrLoad('query:other', other, { tags: [modelTag('User')] });

    expect(tips).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(1);
  });
});

describe('keys and serialisation', () => {
  it('hashes parameterised queries independent of key order', () => {
    expect(queryKey('tips', { a: 1, b: 2 })).toBe(queryKey('tips', { b: 2, a: 1 }));
    expect(queryKey('tips', { a: 1 })).not.toBe(queryKey('tips', { a: 2 }));
    expect(queryKey('tips', {})).toMatch(/^query:[0-9a-f]{64}$/);
    expect(resourceKey('tip', 'abc')).toBe('tip:abc');
  });

  it('round-trips Dates and BigInts', () => {
    const value = { at: new Date('2026-05-01T10:00:00Z'), big: 10n, nested: [{ at: new Date(0) }] };
    const restored = deserializeCacheValue<typeof value>(serializeCacheValue(value));
    expect(restored.at).toEqual(value.at);
    expect(restored.big).toBe(10n);
    expect(restored.nested[0].at).toBeInstanceOf(Date);
  });
});

describe('write-driven invalidation', () => {
  it('maps Tip.create, Tip status updates and Payout.create to tags', () => {
    expect(invalidationTagsFor({ model: 'Tip', action: 'create', args: { data: { creatorId: 'c1' } } }, { id: 't1', creatorId: 'c1' }))
      .toEqual([modelTag('Tip'), creatorTag('c1')]);
    expect(invalidationTagsFor({ model: 'Tip', action: 'updateMany', args: { where: { id: 't1' }, data: { status: 'confirmed' } } }, { count: 1 }))
      .toEqual([modelTag('Tip')]);
    expect(invalidationTagsFor({ model: 'Tip', action: 'update', args: { where: { id: 't1' }, data: { transactionHash: 'h' } } }, {}))
      .toEqual([]);
    expect(invalidationTagsFor({ model: 'Payout', action: 'create', args: { data: { creatorId: 'c2' } } }, { creatorId: 'c2' }))
      .toEqual([modelTag('Payout'), creatorTag('c2')]);
    expect(invalidationTagsFor({ model: 'Tip', action: 'findMany' }, [])).toEqual([]);
    expect(invalidationTagsFor({ model: 'Session', action: 'create' }, {})).toEqual([]);
  });

  it('invalidates cached reads when the Prisma write runs, even if it fails', async () => {
    const cache = memoryCache();
    let fail = false;
    const client = fakeClient(async (params) => {
      if (fail) throw new Error('write failed');
      return { id: 'x', creatorId: params.args?.data?.creatorId };
    });
    installQueryCacheInvalidation(client, cache);

    const stats = vi.fn(async () => ({ tips: 1 }));
    const read = () => cache.getOrLoad('query:stats', stats, { tags: [modelTag('Tip'), creatorTag('c1')] });

    await read();
    await read();
    expect(stats).toHaveBeenCalledTimes(1);

    await client.run({ model: 'Tip', action: 'create', args: { data: { creatorId: 'c1', amount: 5 } } });
    await read();
    expect(stats).toHaveBeenCalledTimes(2);

    fail = true;
    await expect(
      client.run({ model: 'Payout', action: 'create', args: { data: { creatorId: 'c1' } } })
    ).rejects.toThrow('write failed');
    await read();
    expect(stats).toHaveBeenCalledTimes(3);
  });
});

describe('stores', () => {
  it('Redis store sets entries with a TTL and invalidates by tag', async () => {
    const redis = fakeRedis();
    const setSpy = vi.spyOn(redis, 'set');
    const cache = new QueryCache(new RedisQueryCacheStore(redis, 'test:'), options);
    const query = vi.fn(async () => ({ n: 1 }));

    await cache.getOrLoad('creator:c1', query, { tags: [modelTag('Creator')] });
    await cache.getOrLoad('creator:c1', query, { tags: [modelTag('Creator')] });
    expect(query).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledWith('test:creator:c1', expect.any(String), 'PX', 60_000);

    await cache.invalidate(modelTag('Creator'));
    expect(redis.data.has('test:creator:c1')).toBe(false);
    await cache.getOrLoad('creator:c1', query, { tags: [modelTag('Creator')] });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('clamps the TTL to the configured maximum', async () => {
    const redis = fakeRedis();
    const setSpy = vi.spyOn(redis, 'set');
    const cache = new QueryCache(new RedisQueryCacheStore(redis), { ...options, maxTtlMs: 5_000 });
    await cache.getOrLoad('query:long', async () => 1, { ttlMs: 999_999 });
    expect(setSpy).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'PX', 5_000);
  });

  it('falls back to memory while Redis is failing and never fails the read', async () => {
    const broken: RedisLike = {
      get: async () => {
        throw new Error('ECONNREFUSED');
      },
      set: async () => {
        throw new Error('ECONNREFUSED');
      },
      sadd: async () => 0,
      pexpire: async () => 0,
      smembers: async () => {
        throw new Error('ECONNREFUSED');
      },
      del: async () => 0,
      scan: async () => ['0', []],
    };
    const memory = new MemoryQueryCacheStore(10);
    const cache = new QueryCache(new FallbackQueryCacheStore(new RedisQueryCacheStore(broken), memory), options);
    const query = vi.fn(async () => 'value');

    await expect(cache.getOrLoad('query:a', query)).resolves.toBe('value');
    await expect(cache.getOrLoad('query:a', query)).resolves.toBe('value');
    expect(query).toHaveBeenCalledTimes(1);
    expect(memory.size).toBe(1);
  });

  it('memory store evicts least recently used entries past the limit', async () => {
    const cache = memoryCache(2);
    const load = vi.fn(async () => 1);
    await cache.getOrLoad('query:1', load);
    await cache.getOrLoad('query:2', load);
    await cache.getOrLoad('query:3', load);
    await cache.getOrLoad('query:1', load);
    expect(load).toHaveBeenCalledTimes(4);
  });
});

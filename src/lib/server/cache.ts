if (typeof window !== 'undefined') {
  throw new Error('SECURITY VIOLATION: Server cache module must never execute in client bundle.');
}

interface CacheEntry<T> {
  value: T;
  freshUntil: number;
  staleUntil: number;
  updatedAt: number;
}

const memoryStore = new Map<string, CacheEntry<unknown>>();
const inflightRequests = new Map<string, Promise<unknown>>();

export interface SwrResult<T> {
  data: T;
  cacheStatus: 'HIT_FRESH' | 'HIT_STALE' | 'MISS' | 'COALESCED';
  updatedAt: number;
  servedExpiredOnError?: boolean;
}

/**
 * Stateless-safe SWR + In-Flight Request Coalescing cache.
 * Collapses concurrent judge traffic bursts onto a single upstream CoinGecko call
 * without using background timers (`setTimeout` / `setInterval`) that break on Serverless.
 */
export async function swrFetch<T>(params: {
  key: string;
  freshTtlMs: number;
  staleTtlMs: number;
  fetcher: () => Promise<T>;
  /** When true, bypasses stale-while-revalidate window and requires fresh fetch if past freshUntil */
  bypassStale?: boolean;
  /** When false, fails closed instead of serving expired cache entries on upstream fetch errors */
  allowExpiredOnError?: boolean;
}): Promise<SwrResult<T>> {
  const {
    key,
    freshTtlMs,
    staleTtlMs,
    fetcher,
    bypassStale = false,
    allowExpiredOnError = true,
  } = params;
  const now = Date.now();
  const existing = memoryStore.get(key) as CacheEntry<T> | undefined;

  if (existing && now < existing.freshUntil) {
    return {
      data: existing.value,
      cacheStatus: 'HIT_FRESH',
      updatedAt: existing.updatedAt,
    };
  }

  if (!bypassStale && existing && now < existing.staleUntil) {
    if (!inflightRequests.has(key)) {
      const bgPromise = fetcher()
        .then((fresh) => {
          const ts = Date.now();
          memoryStore.set(key, {
            value: fresh,
            freshUntil: ts + freshTtlMs,
            staleUntil: ts + freshTtlMs + staleTtlMs,
            updatedAt: ts,
          });
          return fresh;
        })
        .finally(() => {
          inflightRequests.delete(key);
        });
      // Attach no-op catch so background revalidation rejections never trigger unhandledRejection
      void bgPromise.catch(() => undefined);
      inflightRequests.set(key, bgPromise);
    }
    return {
      data: existing.value,
      cacheStatus: 'HIT_STALE',
      updatedAt: existing.updatedAt,
    };
  }

  const pending = inflightRequests.get(key) as Promise<T> | undefined;
  if (pending) {
    try {
      const coalescedData = await pending;
      const entry = memoryStore.get(key) as CacheEntry<T> | undefined;
      return {
        data: coalescedData,
        cacheStatus: 'COALESCED',
        updatedAt: entry?.updatedAt ?? Date.now(),
      };
    } catch (err) {
      if (existing && allowExpiredOnError) {
        return {
          data: existing.value,
          cacheStatus: 'HIT_STALE',
          updatedAt: existing.updatedAt,
          servedExpiredOnError: true,
        };
      }
      throw err;
    }
  }

  const requestPromise = (async () => {
    try {
      const fresh = await fetcher();
      const ts = Date.now();
      memoryStore.set(key, {
        value: fresh,
        freshUntil: ts + freshTtlMs,
        staleUntil: ts + freshTtlMs + staleTtlMs,
        updatedAt: ts,
      });
      return fresh;
    } finally {
      inflightRequests.delete(key);
    }
  })();

  inflightRequests.set(key, requestPromise);
  try {
    const data = await requestPromise;
    const updatedEntry = memoryStore.get(key) as CacheEntry<T> | undefined;

    return {
      data,
      cacheStatus: 'MISS',
      updatedAt: updatedEntry?.updatedAt ?? Date.now(),
    };
  } catch (err) {
    if (existing && allowExpiredOnError) {
      return {
        data: existing.value,
        cacheStatus: 'HIT_STALE',
        updatedAt: existing.updatedAt,
        servedExpiredOnError: true,
      };
    }
    throw err;
  }
}

export function clearSwrCacheForTests(): void {
  memoryStore.clear();
  inflightRequests.clear();
}

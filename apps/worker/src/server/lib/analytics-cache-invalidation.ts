/**
 * Batched invalidation of the per-link analytics cache.
 *
 * The analytics service records every cache key it writes in a Redis Set
 * (`analytics:keys:{linkId}`), which lets the worker invalidate deterministically
 * instead of running `SCAN`. Reading that Set with `SMEMBERS` loads every key
 * into the worker heap at once — unbounded by construction — so pagination via
 * `SSCAN` is used instead and keys are deleted as soon as a batch is full.
 */

/** Number of keys requested per `SSCAN` call (Redis is free to return fewer). */
export const INVALIDATION_SCAN_COUNT = 500;

/**
 * Upper bound on `SSCAN` round-trips for a single invalidation. A link that
 * accumulated more keys than this is left to the TTL of the analytics cache
 * rather than letting the worker spin indefinitely; the truncation is reported
 * so the condition is visible in logs/metrics instead of silent.
 */
export const MAX_INVALIDATION_BATCHES = 20;

/** Subset of the Redis client used here; keeps the helper trivially testable. */
export interface InvalidationRedisClient {
  send(command: string, args: unknown[]): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
}

export interface InvalidationResult {
  /** Number of cache keys actually deleted. */
  keysRemoved: number;
  /** Number of `SSCAN` calls performed. */
  scannedBatches: number;
  /** True when {@link MAX_INVALIDATION_BATCHES} was reached with a cursor left. */
  truncated: boolean;
}

/**
 * Delete every key tracked by `trackingKey`, in batches, then the tracking Set
 * itself. Keys that are not reached before the batch ceiling expire on their own
 * analytics TTL.
 */
export async function invalidateTrackedAnalyticsKeys(
  redis: InvalidationRedisClient,
  trackingKey: string
): Promise<InvalidationResult> {
  let cursor = '0';
  let scannedBatches = 0;
  let keysRemoved = 0;
  let pending: string[] = [];

  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;

    const batch = pending;
    pending = [];
    await redis.del(...batch);
    keysRemoved += batch.length;
  };

  do {
    const reply = (await redis.send('SSCAN', [
      trackingKey,
      cursor,
      'COUNT',
      INVALIDATION_SCAN_COUNT
    ])) as [string | number, string[] | undefined];

    cursor = String(reply?.[0] ?? '0');

    for (const key of reply?.[1] ?? []) {
      pending.push(key);
    }

    if (pending.length >= INVALIDATION_SCAN_COUNT) {
      await flush();
    }

    scannedBatches++;
  } while (cursor !== '0' && scannedBatches < MAX_INVALIDATION_BATCHES);

  const truncated =
    cursor !== '0' && scannedBatches >= MAX_INVALIDATION_BATCHES;

  await flush();
  // Delete the tracking Set last: if anything above throws, the remaining keys
  // stay discoverable for the next invalidation instead of leaking untracked.
  await redis.del(trackingKey);

  return { keysRemoved, scannedBatches, truncated };
}

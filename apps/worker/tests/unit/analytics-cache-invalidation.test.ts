import { describe, expect, it } from 'bun:test';

import {
  INVALIDATION_SCAN_COUNT,
  invalidateTrackedAnalyticsKeys,
  MAX_INVALIDATION_BATCHES
} from '../../src/server/lib/analytics-cache-invalidation';

interface FakeRedisOptions {
  keys: string[];
  /** Entries returned per SSCAN, defaults to INVALIDATION_SCAN_COUNT. */
  pageSize?: number;
}

function createFakeRedis({
  keys,
  pageSize = INVALIDATION_SCAN_COUNT
}: FakeRedisOptions) {
  const commands: string[] = [];
  const deleted: string[] = [];
  const tracked = new Set(keys);
  const ordered = [...keys];

  return {
    commands,
    deleted,
    send: async (command: string, args: unknown[]) => {
      commands.push(command);
      if (command !== 'SSCAN') throw new Error(`unexpected command ${command}`);

      const cursor = Number(args[1]);
      const page = ordered.slice(cursor, cursor + pageSize);
      const nextCursor =
        cursor + page.length >= ordered.length
          ? '0'
          : String(cursor + page.length);

      // A key deleted before being scanned would simply not be returned.
      return [nextCursor, page.filter((key) => tracked.has(key))];
    },
    del: async (...keysToDelete: string[]) => {
      commands.push('DEL');
      let removed = 0;
      for (const key of keysToDelete) {
        deleted.push(key);
        if (key === 'analytics:keys:link_1' || tracked.delete(key)) removed++;
      }
      return removed;
    }
  };
}

describe('invalidateTrackedAnalyticsKeys', () => {
  it('drains 1 200 keys with SSCAN batches instead of one SMEMBERS', async () => {
    const keys = Array.from(
      { length: 1200 },
      (_, i) => `analytics:daily:link_1:${i}`
    );
    const redis = createFakeRedis({ keys });

    const result = await invalidateTrackedAnalyticsKeys(
      redis,
      'analytics:keys:link_1'
    );

    expect(result.keysRemoved).toBe(1200);
    expect(result.truncated).toBe(false);
    expect(result.scannedBatches).toBe(3);
    expect(redis.commands).not.toContain('SMEMBERS');
    expect(redis.commands.filter((c) => c === 'SSCAN')).toHaveLength(3);
    // The tracking Set is deleted last, after every tracked key.
    expect(redis.deleted.at(-1)).toBe('analytics:keys:link_1');
  });

  it('deletes the tracking Set even when nothing is tracked', async () => {
    const redis = createFakeRedis({ keys: [] });

    const result = await invalidateTrackedAnalyticsKeys(
      redis,
      'analytics:keys:link_1'
    );

    expect(result.keysRemoved).toBe(0);
    expect(result.truncated).toBe(false);
    expect(redis.deleted).toEqual(['analytics:keys:link_1']);
  });

  it('stops at the batch ceiling and reports truncation', async () => {
    const keysPerPage = 10;
    const keys = Array.from(
      { length: keysPerPage * (MAX_INVALIDATION_BATCHES + 5) },
      (_, i) => `analytics:daily:link_1:${i}`
    );
    const redis = createFakeRedis({ keys, pageSize: keysPerPage });

    const result = await invalidateTrackedAnalyticsKeys(
      redis,
      'analytics:keys:link_1'
    );

    expect(result.scannedBatches).toBe(MAX_INVALIDATION_BATCHES);
    expect(result.truncated).toBe(true);
    expect(result.keysRemoved).toBe(keysPerPage * MAX_INVALIDATION_BATCHES);
  });
});

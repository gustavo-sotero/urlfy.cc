// src/server/lib/distributed-lock.ts

import { createLogger } from '@urlfy/telemetry';
import { getRedisClient } from './client';

const logger = createLogger('distributed-lock');

// Track lock ownership tokens for safe compare-and-delete unlock semantics.
// Keyed by Redis lock key, value is the token written at acquisition time.
const heldLockTokens = new Map<string, string>();

// Test-only accessor: how many ownership tokens this process still holds.
// Exposed so a regression in release cleanup is detectable.
export function getHeldLockCount(): number {
  return heldLockTokens.size;
}

// Atomic unlock script: delete only when the lock value matches our token.
const RELEASE_LOCK_SCRIPT =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

// Lazy accessor — resolves the singleton at call time rather than at module
// import time, so that closeRedis() + re-init does not leave this module
// holding a reference to a closed client.
function getRedis() {
  return getRedisClient();
}

type DistributedLockRedisClient = Pick<
  ReturnType<typeof getRedisClient>,
  'pttl' | 'send'
> & {
  set: (
    key: string,
    value: string,
    mode: 'PX',
    ttlMs: string,
    condition: 'NX'
  ) => Promise<'OK' | null>;
};

/**
 * Attempt to acquire a distributed lock using Redis SETNX
 *
 * @param key - Unique lock key
 * @param ttlMs - Lock time-to-live in milliseconds
 * @param retries - Number of retries (default: 0, no retry)
 * @param retryDelayMs - Delay between retries in ms (default: 50ms)
 * @returns true if the lock was acquired, false otherwise
 */
export async function acquireLock(
  key: string,
  ttlMs: number,
  retries = 0,
  retryDelayMs = 50,
  redisClient?: DistributedLockRedisClient
): Promise<boolean> {
  let attempts = 0;
  const maxAttempts = retries + 1;
  const token = crypto.randomUUID();
  const lockRedis = redisClient ?? getRedis();

  while (attempts < maxAttempts) {
    try {
      // SET NX PX: Set if Not eXists + Expiration in milliseconds
      const result = await lockRedis.set(key, token, 'PX', String(ttlMs), 'NX');

      if (result === 'OK') {
        heldLockTokens.set(key, token);
        logger.debug('Lock acquired', { key, ttlMs, attempt: attempts + 1 });
        return true;
      }

      // Lock already exists
      if (attempts < retries) {
        await Bun.sleep(retryDelayMs);
        attempts++;
        continue;
      }

      logger.debug('Lock not acquired', { key, attempts: attempts + 1 });
      return false;
    } catch (error) {
      logger.error('Error acquiring lock', {
        key,
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  return false;
}

/**
 * Release a distributed lock
 *
 * @param key - Lock key to release
 */
export async function releaseLock(
  key: string,
  redisClient?: DistributedLockRedisClient
): Promise<void> {
  try {
    const token = heldLockTokens.get(key);

    if (!token) {
      logger.warn('Lock token missing when releasing; skipping unsafe DEL', {
        key
      });
      return;
    }

    try {
      const result = (await (redisClient ?? getRedis()).send('EVAL', [
        RELEASE_LOCK_SCRIPT,
        '1',
        key,
        token
      ])) as number;

      if (result === 1) {
        logger.debug('Lock released', { key });
      } else {
        logger.warn('Lock not released (token mismatch or expired)', { key });
      }
    } finally {
      // Drop local ownership regardless of the EVAL outcome: a failed release
      // must not leave the token in this Map forever.
      heldLockTokens.delete(key);
    }
  } catch (error) {
    logger.error('Error releasing lock', {
      key,
      error: error instanceof Error ? error.message : String(error)
    });
    throw error;
  }
}

/**
 * Execute a function under a distributed lock
 * Acquires the lock, runs the function, and always releases the lock
 *
 * @param key - Lock key
 * @param ttlMs - Lock time-to-live
 * @param fn - Function to execute
 * @returns Function result or null if the lock could not be acquired
 */
export async function withLock<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>
): Promise<T | null> {
  const acquired = await acquireLock(key, ttlMs);

  if (!acquired) {
    logger.warn('Failed to acquire lock, skipping execution', { key });
    return null;
  }

  try {
    return await fn();
  } finally {
    await releaseLock(key);
  }
}

/**
 * Check whether a lock exists
 *
 * @param key - Lock key
 * @returns true if the lock exists, false otherwise
 */
export async function hasLock(
  key: string,
  redisClient?: DistributedLockRedisClient
): Promise<boolean> {
  try {
    const exists = (await (redisClient ?? getRedis()).send('EXISTS', [
      key
    ])) as number;
    return exists === 1;
  } catch (error) {
    logger.error('Error checking lock', {
      key,
      error: error instanceof Error ? error.message : String(error)
    });
    return false;
  }
}

/**
 * Get the remaining TTL for a lock in milliseconds
 *
 * @param key - Lock key
 * @returns TTL in ms, or -1 if missing, -2 if no TTL
 */
export async function getLockTTL(
  key: string,
  redisClient?: DistributedLockRedisClient
): Promise<number> {
  try {
    const ttl = await (redisClient ?? getRedis()).pttl(key);
    return ttl;
  } catch (error) {
    logger.error('Error getting lock TTL', {
      key,
      error: error instanceof Error ? error.message : String(error)
    });
    return -1;
  }
}

/**
 * Class-based distributed lock with automatic cleanup.
 * Wraps acquireLock/releaseLock for OOP usage patterns.
 *
 * @example
 * const lock = new DistributedLock('my-resource', 5000);
 * if (await lock.acquire()) {
 *   try { await doWork(); } finally { await lock.release(); }
 * }
 */
export class DistributedLock {
  private readonly key: string;
  private readonly ttlMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private _acquired = false;

  constructor(
    key: string,
    ttlMs: number,
    options: { retries?: number; retryDelayMs?: number } = {}
  ) {
    this.key = key;
    this.ttlMs = ttlMs;
    this.retries = options.retries ?? 0;
    this.retryDelayMs = options.retryDelayMs ?? 50;
  }

  /** Attempt to acquire the lock. Returns true if acquired. */
  async acquire(): Promise<boolean> {
    this._acquired = await acquireLock(
      this.key,
      this.ttlMs,
      this.retries,
      this.retryDelayMs
    );
    return this._acquired;
  }

  /** Release the lock. Safe to call even if not held. */
  async release(): Promise<void> {
    if (this._acquired) {
      await releaseLock(this.key);
      this._acquired = false;
    }
  }

  /** Check if this instance currently holds the lock. */
  get isAcquired(): boolean {
    return this._acquired;
  }

  /**
   * Execute a function under this lock.
   * Acquires → runs fn → always releases.
   * Returns null if the lock could not be acquired.
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T | null> {
    return withLock(this.key, this.ttlMs, fn);
  }
}

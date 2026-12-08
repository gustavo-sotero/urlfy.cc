/**
 * @urlfy/geoip
 *
 * Shared GeoIP lookup utilities with Redis caching.
 * Canonical implementation used by apps/api and apps/worker.
 * Depends on @urlfy/cache for Redis client and key definitions.
 */

import { createHash } from 'node:crypto';
// geoip2-node >= 7 restricts its exports map to ".", so ReaderModel must be
// imported from the package root instead of the deep `dist/src` path.
import type { ReaderModel } from '@maxmind/geoip2-node';
import { Reader } from '@maxmind/geoip2-node';
import { CACHE_KEYS, CACHE_TTL, redis } from '@urlfy/cache';
import { createLogger } from '@urlfy/telemetry';

const logger = createLogger('geoip');

// Singleton reader — one per process, reset on init failure
let readerInstance: ReaderModel | null = null;

// A failed open is memoized for this window so a missing/corrupt MMDB does not
// re-read the whole file (tens of MB) on every lookup. 300 s keeps recovery
// prompt once the volume/file is fixed without log spam in between.
const GEOIP_OPEN_RETRY_MS = 300_000;

let openFailedAt: number | null = null;

/**
 * Open (or return the cached) MaxMind GeoLite2 reader.
 * Reads GEOIP_DB_PATH from process.env at call time so that tests can override
 * it without re-importing the module.
 */
export async function getGeoIPReader(): Promise<ReaderModel | null> {
  if (readerInstance) return readerInstance;

  const dbPath = process.env.GEOIP_DB_PATH || '';

  if (!dbPath) {
    logger.warn('GEOIP_DB_PATH is not set; GeoIP lookups will return nulls');
    return null;
  }

  if (
    openFailedAt !== null &&
    Date.now() - openFailedAt < GEOIP_OPEN_RETRY_MS
  ) {
    return null;
  }

  try {
    readerInstance = await Reader.open(dbPath);
    openFailedAt = null;
    logger.info('GeoIP reader initialized', { dbPath });
    return readerInstance;
  } catch (error) {
    openFailedAt = Date.now();
    // Logged once per retry window: the memo above suppresses repeats.
    logger.error('Failed to open GeoIP database; will retry later', {
      error: error instanceof Error ? error.message : 'Unknown error',
      dbPath,
      retryInMs: GEOIP_OPEN_RETRY_MS
    });
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════
// RESULT INTERFACE
// ═══════════════════════════════════════════════════════════════════

export interface GeoLocation {
  country: string | null; // ISO code (BR, US, etc.)
  city: string | null;
  latitude: number | null;
  longitude: number | null;
  timezone: string | null;
}

// ═══════════════════════════════════════════════════════════════════
// CACHED LOOKUP
// ═══════════════════════════════════════════════════════════════════

/**
 * Look up geographic data for an IP address.
 * Results are cached in Redis (keyed by /24 subnet) for 24 hours.
 * Private/loopback IPs return the null-location immediately.
 */
export async function lookupGeoIP(ip: string): Promise<GeoLocation> {
  const defaultLocation: GeoLocation = {
    country: null,
    city: null,
    latitude: null,
    longitude: null,
    timezone: null
  };

  // Short-circuit for private/loopback addresses
  if (isPrivateIP(ip)) {
    return defaultLocation;
  }

  // Cache by /24 prefix to reduce cardinality
  const ipPrefix = getIPPrefix(ip);
  const cacheKey = CACHE_KEYS.GEO(ipPrefix);

  try {
    const cached = await redis.get(cacheKey);
    if (cached) {
      return JSON.parse(cached) as GeoLocation;
    }

    const reader = await getGeoIPReader();
    if (!reader) {
      return defaultLocation;
    }

    const cityData = await reader.city(ip);

    const location: GeoLocation = {
      country: cityData.country?.isoCode || null,
      city: cityData.city?.names?.en || null,
      latitude: cityData.location?.latitude || null,
      longitude: cityData.location?.longitude || null,
      timezone: cityData.location?.timeZone || null
    };

    await redis.setex(cacheKey, CACHE_TTL.GEO, JSON.stringify(location));

    return location;
  } catch (error) {
    logger.warn('GeoIP lookup failed', {
      ip: anonymizeIP(ip),
      error: error instanceof Error ? error.message : 'Unknown error'
    });
    return defaultLocation;
  }
}

// ═══════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════

function isPrivateIP(ip: string): boolean {
  const privateRanges = [
    /^10\./,
    /^172\.(1[6-9]|2[0-9]|3[0-1])\./,
    /^192\.168\./,
    /^127\./,
    /^169\.254\./,
    /^::1$/,
    /^fc00:/,
    /^fe80:/
  ];

  return privateRanges.some((range) => range.test(ip));
}

function getIPPrefix(ip: string): string {
  // IPv4: return /24 prefix (e.g. 1.2.3)
  if (ip.includes('.')) {
    return ip.split('.').slice(0, 3).join('.');
  }
  // IPv6: return /48 prefix (simplified; first 3 groups)
  return ip.split(':').slice(0, 3).join(':');
}

function anonymizeIP(ip: string): string {
  return createHash('sha256').update(ip).digest('hex').slice(0, 16);
}

// ═══════════════════════════════════════════════════════════════════
// WEEKLY SALT (for visitor fingerprinting)
// ═══════════════════════════════════════════════════════════════════

/**
 * Returns a weekly-rotating salt string used for visitor hash computation.
 * Format: `{year}-W{week}`, e.g. `2026-W02`
 *
 * The salt rotates every Monday at 00:00 UTC. Visitor hashes derived from
 * previous weeks cannot be cross-correlated with current-week hashes.
 */
export function getWeeklySalt(): string {
  const now = new Date();
  const year = now.getFullYear();
  const week = getWeekNumber(now);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

function getWeekNumber(date: Date): number {
  const d = new Date(
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  );
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

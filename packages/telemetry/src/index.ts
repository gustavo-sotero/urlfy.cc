/**
 * @urlfy/telemetry
 * Structured logging and distributed tracing helpers for urlfy.cc
 */

// Non-blocking side-effect helper
export {
  type BoundedDispatcher,
  type BoundedDispatcherOptions,
  type BoundedDispatcherStats,
  createBoundedDispatcher,
  fireAndForget
} from './fire-and-forget';
// SDK lifecycle
export { configureLogging, initTelemetry, shutdownTelemetry } from './init';
// IP extraction utilities (shared across API and web runtimes)
export {
  assertTrustProxyConfig,
  getClientIp,
  getClientIpFromHeaders,
  isPrivateIp,
  isValidIp,
  maskIpForLog
} from './ip';
// Log sanitization utilities (shared across API and web runtimes)
export { maskValue, sanitizeHeaders, sanitizeIP } from './log-sanitizer';
export type { LogContext, Logger } from './logger';
// Structured logger
export { createLogger, redactLogContext } from './logger';
// Metrics
export {
  analyticsDropped,
  cacheHitRate,
  cacheHits,
  cacheMisses,
  circuitBreakerTrips,
  // Process memory gauges
  processExternal,
  processHeapTotal,
  processHeapUsed,
  processRss,
  readMemorySnapshot,
  // Helper functions
  recordCacheHit,
  recordCacheMiss,
  recordRedirectMetrics,
  redirectErrors,
  // Counters & histograms
  redirectLatency,
  redirectTotal,
  redisFallbacks,
  resetCacheMetrics,
  stampedeLocksAcquired,
  stampedeLocksWaited
} from './metrics';
export { hashVisitorForAnalytics } from './visitor-hash';

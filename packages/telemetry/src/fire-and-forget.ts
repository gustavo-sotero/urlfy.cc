/**
 * Non-blocking side-effect helpers.
 *
 * `fireAndForget` keeps the original unbounded contract for call sites that
 * need it (a handful of promises). `createBoundedDispatcher` adds an explicit
 * ceiling: on the hot redirect path a burst of traffic must never retain one
 * `NextRequest` (headers, cookies, client IP) per click.
 */

import { createLogger } from './logger';

const logger = createLogger('fire-and-forget');

export function fireAndForget(
  label: string,
  fn: () => Promise<unknown>,
  ctx?: Record<string, unknown>
): void {
  fn().catch((err) => {
    logger.error(`[${label}] Non-blocking side effect failed`, {
      ...ctx,
      error: err instanceof Error ? err.message : String(err)
    });
  });
}

export interface BoundedDispatcherStats {
  inFlight: number;
  dropped: number;
}

export interface BoundedDispatcher {
  dispatch(
    label: string,
    fn: () => Promise<unknown>,
    ctx?: Record<string, unknown>
  ): void;
  stats(): BoundedDispatcherStats;
}

export interface BoundedDispatcherOptions {
  /** Dispatcher name, used in log lines. */
  name: string;
  /** Maximum number of promises in flight before new work is dropped. */
  maxInFlight: number;
  /** Called for every dropped task (metrics, counters, tests). */
  onDrop?: (label: string) => void;
}

/**
 * Create a dispatcher that runs at most `maxInFlight` promises concurrently.
 *
 * Work above the limit is dropped — never queued — because the queue would
 * hold exactly the request objects the ceiling exists to release.
 */
export function createBoundedDispatcher(
  options: BoundedDispatcherOptions
): BoundedDispatcher {
  const { name, maxInFlight, onDrop } = options;
  let inFlight = 0;
  let dropped = 0;

  return {
    dispatch(label, fn, ctx) {
      if (inFlight >= maxInFlight) {
        dropped += 1;
        onDrop?.(label);

        return;
      }

      inFlight += 1;

      fn()
        .catch((err) => {
          logger.error(`[${label}] Non-blocking side effect failed`, {
            ...ctx,
            dispatcher: name,
            error: err instanceof Error ? err.message : String(err)
          });
        })
        .finally(() => {
          inFlight -= 1;
        });
    },
    stats() {
      return { inFlight, dropped };
    }
  };
}

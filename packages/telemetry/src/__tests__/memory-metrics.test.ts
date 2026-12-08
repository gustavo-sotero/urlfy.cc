import { describe, expect, it } from 'bun:test';

import {
  processExternal,
  processHeapTotal,
  processHeapUsed,
  processRss,
  readMemorySnapshot
} from '../metrics';

describe('readMemorySnapshot', () => {
  it('returns finite byte values for every field', () => {
    const snapshot = readMemorySnapshot();

    expect(Number.isFinite(snapshot.rssBytes)).toBe(true);
    expect(Number.isFinite(snapshot.heapUsedBytes)).toBe(true);
    expect(Number.isFinite(snapshot.heapTotalBytes)).toBe(true);
    expect(Number.isFinite(snapshot.externalBytes)).toBe(true);

    expect(snapshot.rssBytes).toBeGreaterThan(0);
    expect(snapshot.heapUsedBytes).toBeGreaterThan(0);
    expect(snapshot.heapTotalBytes).toBeGreaterThan(0);
    expect(snapshot.externalBytes).toBeGreaterThanOrEqual(0);
  });

  it('never reports heap used above heap total', () => {
    const snapshot = readMemorySnapshot();

    expect(snapshot.heapUsedBytes).toBeLessThanOrEqual(snapshot.heapTotalBytes);
  });

  it('reads a single process.memoryUsage() snapshot', () => {
    const originalMemoryUsage = process.memoryUsage;
    let calls = 0;

    process.memoryUsage = ((
      ...args: Parameters<typeof originalMemoryUsage>
    ) => {
      calls += 1;
      return originalMemoryUsage.apply(process, args);
    }) as typeof process.memoryUsage;

    try {
      readMemorySnapshot();
    } finally {
      process.memoryUsage = originalMemoryUsage;
    }

    expect(calls).toBe(1);
  });
});

describe('process memory gauges', () => {
  it('exposes four observable gauges', () => {
    for (const gauge of [
      processRss,
      processHeapUsed,
      processHeapTotal,
      processExternal
    ]) {
      expect(gauge).toBeDefined();
      expect(typeof gauge.addCallback).toBe('function');
    }
  });
});

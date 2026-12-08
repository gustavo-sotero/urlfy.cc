import { describe, expect, it } from 'bun:test';

import type { RedisStream } from '../redis-stream';
import { WorkerBase } from '../worker-base';

interface FakeStreamOptions {
  /** Fail createGroup / any initialization the base class performs. */
  initError?: Error;
  onAutoClaim?: () => void;
}

function createFakeStream(options: FakeStreamOptions = {}) {
  return {
    createGroup: async () => {
      if (options.initError) throw options.initError;
    },
    readGroup: async () => {
      await Bun.sleep(1);
      return [];
    },
    autoClaim: async () => {
      options.onAutoClaim?.();
      await Bun.sleep(1);
      return { messages: [], cursor: '0-0' };
    }
  } as unknown as typeof RedisStream;
}

class TestWorker extends WorkerBase<Record<string, string>> {
  initializeCalls = 0;

  constructor(
    config: ConstructorParameters<typeof WorkerBase>[0],
    private readonly fake: typeof RedisStream,
    private readonly initError: Error | null = null
  ) {
    super(config);
  }

  protected override processMessage(
    _id: string,
    _payload: Record<string, string>
  ): Promise<void> | void {
    // No-op: these tests exercise lifecycle handling, not message processing.
  }

  protected override getRedisStream(): typeof RedisStream {
    return this.fake;
  }

  protected override getInitializationRetryMs(): number {
    // Deliberately slow: a 1 ms retry hammers the logger thousands of times a
    // second, which is unrealistic and makes any mocked logger balloon.
    return 25;
  }

  /** A generation that no run() owns anymore. */
  staleGeneration(): number {
    return this.runGeneration - 1;
  }

  override async initialize(): Promise<void> {
    this.initializeCalls++;
    if (this.initError) throw this.initError;
  }
}

describe('WorkerBase lifecycle', () => {
  it('clears the running flag when run() exits before initialization completes', async () => {
    const worker = new TestWorker(
      { stream: 'test-stream', group: 'test-group', enableGC: false },
      createFakeStream(),
      new Error('redis down')
    );

    const runPromise = worker.run();
    await Bun.sleep(90);

    expect(worker.getStatus().running).toBe(true);
    expect(worker.initializeCalls).toBeGreaterThan(1);

    await worker.stop();
    await runPromise;

    // Before the fix, run() returned early leaving `running` stuck at true,
    // so a restart attempt was rejected with "Worker already running".
    expect(worker.getStatus().running).toBe(false);
    expect(worker.getStatus().gcRunning).toBe(false);
  }, 20_000);

  it('runs a single garbage collector per interval after a restart', async () => {
    let autoClaimCalls = 0;
    const fake = createFakeStream({
      onAutoClaim: () => {
        autoClaimCalls++;
      }
    });
    const worker = new TestWorker(
      {
        stream: 'test-stream',
        group: 'test-group',
        enableGC: true,
        gcIntervalMs: 10,
        gcMinIdleMs: 1,
        batchSize: 1,
        blockMs: 1
      },
      fake
    );

    const firstRun = worker.run();
    await Bun.sleep(120);
    const afterFirstWindow = autoClaimCalls;
    await worker.stop();
    await firstRun;

    expect(afterFirstWindow).toBeGreaterThan(0);

    // A stale GC loop from the previous generation must not keep claiming
    // alongside the new one: ~12 claims are expected in a 120 ms window at a
    // 10 ms interval, two overlapping loops would double that.
    const secondRun = worker.run();
    await Bun.sleep(120);
    const secondWindow = autoClaimCalls - afterFirstWindow;
    await worker.stop();
    await secondRun;

    expect(secondWindow).toBeLessThanOrEqual(18);
  }, 30_000);

  it('exits a stale garbage-collector generation without another cycle', async () => {
    let autoClaimCalls = 0;
    const worker = new TestWorker(
      {
        stream: 'test-stream',
        group: 'test-group',
        enableGC: false,
        gcIntervalMs: 400,
        gcMinIdleMs: 1
      },
      createFakeStream({
        onAutoClaim: () => {
          autoClaimCalls++;
        }
      })
    );

    const stale = worker.staleGeneration();
    const startedAt = Date.now();
    await worker.runGarbageCollector(stale);
    const elapsedMs = Date.now() - startedAt;

    // A loop whose generation was superseded must return before sleeping a full
    // interval, otherwise it lingers and can claim next to the live loop.
    expect(elapsedMs).toBeLessThan(100);
    expect(autoClaimCalls).toBe(0);
  });
});

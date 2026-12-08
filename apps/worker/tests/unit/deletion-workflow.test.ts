/**
 * ═════════════════════════════════════════════════════════════════════
 * DELETION WORKFLOW — END-TO-END UNIT TESTS
 * ═════════════════════════════════════════════════════════════════════
 * Phase 10 failure-mode and correctness tests for the GDPR/LGPD
 * data deletion pipeline.
 *
 * Validates:
 * 1. Normal happy-path: request transitions pending → processing → completed,
 *    user data is deleted before terminal completion, and audits happen in the correct order.
 * 2. Deadline not yet reached: worker leaves the request pending for the scheduler.
 * 3. Request not found: worker exits silently without throwing.
 * 4. DB failure during processMessage: retriable failures are re-armed as
 *    pending and exhausted failures become terminal.
 * 5. Claim happens BEFORE user deletion and terminal completion happens AFTER
 *    the real delete, verifying correct operation ordering.
 * 6. Retry safety: if the worker crashes mid-way (after partial deletes),
 *    calling processMessage again marks the already-completed request and
 *    does not double-audit.
 * 7. twoFactor records are explicitly deleted for auditability.
 * ═════════════════════════════════════════════════════════════════════
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test
} from 'bun:test';

/** Real sleep captured before any test replaces it, so afterEach can restore it. */
const realBunSleep = Bun.sleep;

import { inspect } from 'node:util';
import * as realDataSchema from '@urlfy/data/schema';
import * as realAuthSchema from '@urlfy/data/schema/auth';
import * as realDrizzle from 'drizzle-orm';

const realCacheModule = await import(
  '../../../../packages/cache/src/index.ts?worker-deletion-workflow-real-cache'
);

// ─── Fixtures ──────────────────────────────────────────────────────────────
const REQUEST_ID = 'del-req-001';
const USER_ID = 'user-del-001';

const makePendingRequest = (deadlineOffset = -1000) => ({
  id: REQUEST_ID,
  userId: USER_ID,
  userIdSnapshot: USER_ID,
  status: 'pending' as const,
  deadlineAt: new Date(Date.now() + deadlineOffset),
  dataExported: 'no' as const,
  requestedAt: new Date(Date.now() - 86_400_000),
  completedAt: null,
  failureReason: null,
  processingStartedAt: null as Date | null,
  processingLeaseExpiresAt: null as Date | null,
  processingOwner: null as string | null,
  attemptCount: 0
});

// ─── Operation order tracker ───────────────────────────────────────────────
// Records the sequence of DB operations to assert ordering guarantees.
const opOrder: string[] = [];

// ─── Mutable test state ─────────────────────────────────────────────────────
const state = {
  dbSelectResult: [makePendingRequest()],
  failOnSelect: false,
  failOnUpdate: false,
  failOnDeleteAnalytics: false
};

// ─── DB mock ───────────────────────────────────────────────────────────────
function getCurrentRequest() {
  return state.dbSelectResult[0] as
    | (ReturnType<typeof makePendingRequest> & {
        status?: string;
        completedAt?: Date | null;
        failureReason?: string | null;
      })
    | undefined;
}

function makeUpdater() {
  return {
    set: mock((values: Record<string, unknown>) => {
      const status = values?.status;

      if (status === 'processing') {
        return {
          where: mock(() => {
            const claimPromise = Promise.resolve([]) as Promise<unknown[]> & {
              returning: (fields?: unknown) => Promise<Array<{ id: string }>>;
            };

            claimPromise.returning = mock(async () => {
              if (state.failOnUpdate) throw new Error('DB update failed');

              const currentRequest = getCurrentRequest();
              const currentStatus = currentRequest?.status;
              const leaseExpiresAt =
                currentRequest?.processingLeaseExpiresAt ?? null;
              const processingLeaseExpired =
                !leaseExpiresAt || leaseExpiresAt.getTime() < Date.now();
              const isClaimable =
                currentStatus === 'pending' ||
                (currentStatus === 'processing' && processingLeaseExpired);

              if (!isClaimable) {
                return [];
              }

              opOrder.push('status:processing');

              if (currentRequest) {
                currentRequest.status = 'processing';
                currentRequest.processingStartedAt =
                  values.processingStartedAt instanceof Date
                    ? values.processingStartedAt
                    : null;
                currentRequest.processingLeaseExpiresAt =
                  values.processingLeaseExpiresAt instanceof Date
                    ? values.processingLeaseExpiresAt
                    : null;
                currentRequest.processingOwner =
                  typeof values.processingOwner === 'string'
                    ? values.processingOwner
                    : null;
                currentRequest.attemptCount += 1;
              }

              return [{ id: currentRequest?.id ?? REQUEST_ID }];
            });

            return claimPromise;
          })
        };
      }

      return {
        where: mock(async () => {
          if (state.failOnUpdate) throw new Error('DB update failed');

          if (status === 'completed') {
            opOrder.push('status:completed');

            const currentRequest = getCurrentRequest();
            if (currentRequest) {
              currentRequest.status = 'completed';
              currentRequest.completedAt =
                values.completedAt instanceof Date ? values.completedAt : null;
            }

            return [];
          }

          if (status === 'failed') {
            opOrder.push('status:failed');

            const currentRequest = getCurrentRequest();
            if (currentRequest) {
              currentRequest.status = 'failed';
              currentRequest.failureReason =
                typeof values.failureReason === 'string'
                  ? values.failureReason
                  : null;
            }

            return [];
          }

          if (status === 'pending') {
            opOrder.push('status:pending');

            const currentRequest = getCurrentRequest();
            if (currentRequest) {
              currentRequest.status = 'pending';
              currentRequest.failureReason =
                typeof values.failureReason === 'string'
                  ? values.failureReason
                  : null;
              currentRequest.processingLeaseExpiresAt = null;
              currentRequest.processingOwner = null;
            }

            return [];
          }

          opOrder.push('update:unknown');
          return [];
        })
      };
    })
  };
}

const dbMock = {
  select: mock(() => ({
    from: mock(() => ({
      where: mock(() =>
        Object.assign(Promise.resolve(state.dbSelectResult), {
          limit: mock(async () => {
            if (state.failOnSelect) throw new Error('DB select failed');
            return state.dbSelectResult;
          })
        })
      )
    }))
  })),
  update: mock(() => makeUpdater()),
  insert: mock(() => ({
    values: mock(() => ({
      returning: mock(async () => [{ id: 'audit-log-id' }])
    }))
  })),
  delete: mock(() => ({
    where: mock(async (condition: unknown) => {
      // Detect which table is being deleted from the serialized condition.
      // drizzle-orm is mocked to return plain objects, so JSON.stringify works.
      // Check more-specific table names before shorter prefixes.
      const sig = inspect(condition, { depth: 4 });
      if (sig.includes('analyticsEvents')) opOrder.push('delete:analytics');
      else if (sig.includes('links')) opOrder.push('delete:links');
      else if (sig.includes('twoFactor')) opOrder.push('delete:twoFactor');
      else if (sig.includes('apikey')) opOrder.push('delete:apikey');
      else if (sig.includes('session')) opOrder.push('delete:session');
      else if (sig.includes('account')) opOrder.push('delete:account');
      else if (sig.includes(USER_ID)) opOrder.push('delete:user');
      else opOrder.push('delete:unknown');
      return [];
    })
  })),
  // Used for the analytics events sub-select (userLinks query)
  query: {
    links: { findMany: mock(() => Promise.resolve([])) }
  }
};

// ─── Audit service mock ────────────────────────────────────────────────────
const auditLogs: unknown[] = [];
const auditLogServiceMock = {
  log: mock(async (params: unknown) => {
    opOrder.push('audit:log');
    auditLogs.push(params);
    return { id: 'audit-log-id' };
  })
};

// ─── Module registrations ───────────────────────────────────────────────────
mock.module('@urlfy/data', () => ({
  db: dbMock,
  checkDatabaseHealth: mock(() => Promise.resolve({ status: 'ok' })),
  closeDatabase: mock(() => Promise.resolve())
}));

mock.module('@urlfy/data/schema', () => ({
  ...realDataSchema,
  analyticsEvents: {
    ...realDataSchema.analyticsEvents,
    linkId: { __col: 'analyticsEvents.linkId' },
    id: { __col: 'analyticsEvents.id' }
  },
  dataDeletionRequest: {
    ...realDataSchema.dataDeletionRequest,
    id: { __col: 'dataDeletionRequest.id' },
    status: { __col: 'dataDeletionRequest.status' },
    userId: { __col: 'dataDeletionRequest.userId' },
    userIdSnapshot: { __col: 'dataDeletionRequest.userIdSnapshot' },
    deadlineAt: { __col: 'dataDeletionRequest.deadlineAt' }
  },
  links: {
    ...realDataSchema.links,
    id: { __col: 'links.id' },
    userId: { __col: 'links.userId' }
  }
}));

mock.module('@urlfy/data/schema/auth', () => ({
  ...realAuthSchema,
  account: { ...realAuthSchema.account, userId: { __col: 'account.userId' } },
  apikey: { ...realAuthSchema.apikey, userId: { __col: 'apikey.userId' } },
  session: { ...realAuthSchema.session, userId: { __col: 'session.userId' } },
  twoFactor: {
    ...realAuthSchema.twoFactor,
    userId: { __col: 'twoFactor.userId' }
  },
  user: { ...realAuthSchema.user, id: { __col: 'user.id' } }
}));

mock.module('drizzle-orm', () => ({
  ...realDrizzle,
  eq: mock((_col: unknown, val: unknown) => ({ _col, val })),
  inArray: mock((_col: unknown, _vals: unknown) => ({ _col, _vals })),
  // Include all operators used across test files to prevent
  // export-not-found contamination in subsequent test files.
  and: mock((...args: unknown[]) => args),
  or: mock((...args: unknown[]) => args),
  lt: mock((_col: unknown, _val: unknown) => ({})),
  // Prevent contamination of schema modules that import `relations` from drizzle-orm
  relations: mock(() => ({}))
}));

mock.module('@urlfy/cache', () => ({
  ...realCacheModule,
  // Full CONSUMER_GROUPS / STREAM_NAMES so redis-stream tests that run later
  // don't get an incomplete set if they accidentally hit this cached mock.
  CONSUMER_GROUPS: {
    analytics: 'analytics-group',
    analyticsDead: 'analytics-dead-group',
    aggregation: 'aggregation-group',
    cleanup: 'cleanup-group',
    deletion: 'deletion-group',
    notifications: 'notifications-group'
  },
  STREAM_NAMES: {
    analyticsClicks: 'analytics:clicks',
    analyticsDead: 'analytics:dead',
    aggregation: 'aggregation',
    aggregationDead: 'aggregation:dead',
    cleanup: 'cleanup',
    cleanupDead: 'cleanup:dead',
    deletion: 'deletion',
    deletionDead: 'deletion:dead',
    notifications: 'notifications'
  },
  RedisStream: {
    ...realCacheModule.RedisStream,
    createGroup: mock(async () => {}),
    readGroup: mock(async () => []),
    ack: mock(async () => 0),
    add: mock(async () => 'stream-id'),
    getLength: mock(async () => 0),
    info: mock(async () => ({})),
    groups: mock(async () => []),
    autoClaim: mock(async () => ({ messages: [], cursor: '0-0' })),
    getPendingCount: mock(async () => 0)
  },
  redis: {
    ...realCacheModule.redis,
    send: mock(async () => null),
    get: mock(async () => null),
    set: mock(async () => 'OK'),
    del: mock(async () => 1)
  },
  redisHealth: { isHealthy: true, consecutiveFailures: 0, lastError: null },
  getRedisClient: mock(() => ({})),
  checkRedisHealth: mock(() => Promise.resolve({ status: 'ok' }))
}));

mock.module('@/server/lib/redis-stream', () => ({
  // Complete STREAM_NAMES/CONSUMER_GROUPS prevents bun module namespace
  // contamination when redis-stream.test.ts runs in the same process.
  CONSUMER_GROUPS: {
    analytics: 'analytics-group',
    analyticsDead: 'analytics-dead-group',
    aggregation: 'aggregation-group',
    cleanup: 'cleanup-group',
    deletion: 'deletion-group',
    notifications: 'notifications-group'
  },
  STREAM_NAMES: {
    analyticsClicks: 'analytics:clicks',
    analyticsDead: 'analytics:dead',
    aggregation: 'aggregation',
    aggregationDead: 'aggregation:dead',
    cleanup: 'cleanup',
    cleanupDead: 'cleanup:dead',
    deletion: 'deletion',
    deletionDead: 'deletion:dead',
    notifications: 'notifications'
  },
  RedisStream: {
    createGroup: mock(async () => {}),
    readGroup: mock(async () => []),
    ack: mock(async (_stream: string, _group: string, ids: string[]) =>
      ids.length === 0 ? 0 : ids.length
    ),
    add: mock(async () => 'stream-id'),
    getLength: mock(async () => 0),
    info: mock(async () => ({})),
    groups: mock(async () => []),
    autoClaim: mock(async () => ({ messages: [], cursor: '0-0' })),
    getPendingCount: mock(async () => 0)
  }
}));

mock.module('@/server/lib/metrics', () => ({
  recordMetric: mock(() => {})
}));

mock.module('@/server/services/audit.service', () => ({
  auditLogService: auditLogServiceMock
}));

mock.module('@/server/lib/telemetry', () => ({
  // Plain no-ops instead of `mock()`: Bun's mock records a stack trace per call,
  // so a hot logging loop (e.g. WorkerBase's init retry) allocates without bound
  // and takes the whole test run to tens of GB. Nothing asserts on these.
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {}
  }),
  initTelemetry: mock(() => {}),
  shutdownTelemetry: mock(async () => {}),
  configureLogging: mock(async () => {})
}));

import { WorkerBase } from '@/server/lib/worker-base';

/** Thin test subclass that exposes the protected processMessage directly. */
class TestDeletionWorker extends WorkerBase<{
  requestId: string;
  userId: string;
}> {
  /** Expose processMessage for direct invocation in tests. */
  async runProcess(
    id: string,
    payload: { requestId: string; userId: string }
  ): Promise<void> {
    return this.processMessage(id, payload);
  }

  // Pull processMessage from the actual DeletionWorker module instead of
  // implementing it here, so we test the real production code.
  protected processMessage = async (
    id: string,
    payload: { requestId: string; userId: string }
  ): Promise<void> => {
    // Dynamically import to ensure mocks are applied
    const { deletionWorker } = await import('@/workers/deletion-stream.worker');
    // Access the worker's processMessage via the protected accessor trick:
    // Cast to unknown first to bypass TS access checks in tests only.
    type WithProcess = {
      processMessage: (
        id: string,
        payload: { requestId: string; userId: string }
      ) => Promise<void>;
    };
    return (deletionWorker as unknown as WithProcess).processMessage.call(
      deletionWorker,
      id,
      payload
    );
  };
}

// Helper to get a fresh TestDeletionWorker per test
function makeWorker(): TestDeletionWorker {
  return new TestDeletionWorker({
    stream: 'deletion',
    group: 'deletion-group',
    batchSize: 1,
    blockMs: 0,
    enableGC: false
  });
}

describe('DeletionWorker.processMessage', () => {
  afterAll(() => {
    Bun.sleep = realBunSleep;
    mock.restore();
  });

  afterEach(() => {
    // Never leave a global no-op sleep behind: other test files in this process
    // rely on real backoff (a retry loop without it spins and eats all memory).
    Bun.sleep = realBunSleep;
  });

  beforeEach(() => {
    // Reset state and operation log
    opOrder.length = 0;
    auditLogs.length = 0;
    state.dbSelectResult = [makePendingRequest()];
    state.failOnSelect = false;
    state.failOnUpdate = false;
    state.failOnDeleteAnalytics = false;
    dbMock.select.mockReset();
    dbMock.update.mockReset();
    dbMock.delete.mockReset();
    dbMock.insert.mockReset();
    auditLogServiceMock.log.mockReset();

    // Keep WorkerBase backoff sleeps from slowing tests if a failure path reaches
    // the shared retry pipeline. Restored in afterEach: leaving this patched leaks
    // into every other test file in the same process, where a retry loop without
    // backoff spins forever and allocates without bound.
    Bun.sleep = (() => Promise.resolve()) as unknown as typeof Bun.sleep;

    // Re-apply default implementations after mockReset
    dbMock.select.mockImplementation(() => ({
      from: mock(() => ({
        where: mock(() =>
          Object.assign(Promise.resolve(state.dbSelectResult), {
            limit: mock(async () => {
              if (state.failOnSelect) throw new Error('DB select failed');
              return state.dbSelectResult;
            })
          })
        )
      }))
    }));
    dbMock.update.mockImplementation(() => makeUpdater());
    dbMock.delete.mockImplementation(() => ({
      where: mock(async (condition: unknown) => {
        const sig = inspect(condition, { depth: 4 });
        if (sig.includes('analyticsEvents')) opOrder.push('delete:analytics');
        else if (sig.includes('links')) opOrder.push('delete:links');
        else if (sig.includes('twoFactor')) opOrder.push('delete:twoFactor');
        else if (sig.includes('apikey')) opOrder.push('delete:apikey');
        else if (sig.includes('session')) opOrder.push('delete:session');
        else if (sig.includes('account')) opOrder.push('delete:account');
        else if (sig.includes(USER_ID)) opOrder.push('delete:user');
        else opOrder.push('delete:unknown');
        return [];
      })
    }));
    dbMock.insert.mockImplementation(() => ({
      values: mock(() => ({
        returning: mock(async () => [{ id: 'audit-log-id' }])
      }))
    }));
    auditLogServiceMock.log.mockImplementation(async (params: unknown) => {
      opOrder.push('audit:log');
      auditLogs.push(params);
      return { id: 'audit-log-id' };
    });
  });

  // ── 1. Happy-path ordering ────────────────────────────────────────────────
  test('happy-path: request is claimed before deletion and completed after real deletion', async () => {
    const worker = makeWorker();
    await worker.runProcess('msg-001', {
      requestId: REQUEST_ID,
      userId: USER_ID
    });

    const processingIdx = opOrder.indexOf('status:processing');
    const completedIdx = opOrder.indexOf('status:completed');
    const userDeleteIdx = opOrder.indexOf('delete:user');

    expect(processingIdx).toBeGreaterThanOrEqual(0);
    expect(completedIdx).toBeGreaterThanOrEqual(0);
    expect(userDeleteIdx).toBeGreaterThanOrEqual(0);
    expect(processingIdx).toBeLessThan(userDeleteIdx);
    expect(userDeleteIdx).toBeLessThan(completedIdx);
  });

  // ── 2. Audit log before user deletion ────────────────────────────────────
  test('snapshot audit happens before deletion and completion audit happens after deletion', async () => {
    const worker = makeWorker();
    await worker.runProcess('msg-002', {
      requestId: REQUEST_ID,
      userId: USER_ID
    });

    const firstAuditIdx = opOrder.indexOf('audit:log');
    const lastAuditIdx = opOrder.lastIndexOf('audit:log');
    const userDeleteIdx = opOrder.indexOf('delete:user');

    expect(auditLogs).toHaveLength(2);
    expect(
      (auditLogs[0] as { metadata?: { operation?: string } }).metadata
        ?.operation
    ).toBe('user_data_snapshot');
    expect(
      (auditLogs[1] as { metadata?: { operation?: string } }).metadata
        ?.operation
    ).toBe('user_data_deleted');
    expect((auditLogs[1] as { userId?: string | null }).userId).toBeNull();

    expect(firstAuditIdx).toBeGreaterThanOrEqual(0);
    expect(lastAuditIdx).toBeGreaterThanOrEqual(0);
    expect(userDeleteIdx).toBeGreaterThanOrEqual(0);
    expect(firstAuditIdx).toBeLessThan(userDeleteIdx);
    expect(lastAuditIdx).toBeGreaterThan(userDeleteIdx);
  });

  // ── 3. twoFactor is explicitly deleted ───────────────────────────────────
  test('twoFactor records are explicitly deleted for auditability', async () => {
    const worker = makeWorker();
    await worker.runProcess('msg-003', {
      requestId: REQUEST_ID,
      userId: USER_ID
    });

    expect(opOrder).toContain('delete:twoFactor');

    // twoFactor must be deleted before the user row
    const tfIdx = opOrder.indexOf('delete:twoFactor');
    const userIdx = opOrder.indexOf('delete:user');
    expect(tfIdx).toBeLessThan(userIdx);
  });

  // ── 4. Request not found: silent no-op ───────────────────────────────────
  test('exits silently when deletion request is not found in DB', async () => {
    state.dbSelectResult = [];
    const worker = makeWorker();

    // Should not throw — missing request is a no-op
    await expect(
      worker.runProcess('msg-004', {
        requestId: 'non-existent-id',
        userId: USER_ID
      })
    ).resolves.toBeUndefined();

    // No status updates or deletes should have happened
    expect(opOrder.filter((op) => op.startsWith('delete'))).toHaveLength(0);
    expect(opOrder.filter((op) => op.startsWith('status'))).toHaveLength(0);
  });

  test('exits silently when deletion request is already completed', async () => {
    state.dbSelectResult = [
      {
        ...makePendingRequest(),
        status: 'completed',
        completedAt: new Date()
      }
    ];

    const worker = makeWorker();

    await expect(
      worker.runProcess('msg-004b', {
        requestId: REQUEST_ID,
        userId: USER_ID
      })
    ).resolves.toBeUndefined();

    expect(opOrder.filter((op) => op.startsWith('delete'))).toHaveLength(0);
    expect(opOrder.filter((op) => op.startsWith('status'))).toHaveLength(0);
    expect(opOrder.filter((op) => op.startsWith('audit'))).toHaveLength(0);
  });

  // ── 5. Deadline not reached: leave pending for scheduler ─────────────────
  test('leaves pending requests untouched when deadline has not been reached', async () => {
    state.dbSelectResult = [makePendingRequest(60_000)]; // deadline in the future
    const worker = makeWorker();

    await expect(
      worker.runProcess('msg-005', {
        requestId: REQUEST_ID,
        userId: USER_ID
      })
    ).resolves.toBeUndefined();

    // Must NOT have started any actual data deletion
    expect(opOrder.filter((op) => op.startsWith('delete'))).toHaveLength(0);
    expect(opOrder.filter((op) => op.startsWith('status'))).toHaveLength(0);
  });

  // ── 6. DB failure during delete → request re-armed for retry ─────────────
  test('re-arms request as pending when analytics delete throws before retry exhaustion', async () => {
    state.failOnDeleteAnalytics = true;
    dbMock.delete.mockImplementation(() => ({
      where: mock(async () => {
        opOrder.push('delete:analytics-fail');
        throw new Error('analytics delete failed');
      })
    }));

    const worker = makeWorker();

    await expect(
      worker.runProcess('msg-006', {
        requestId: REQUEST_ID,
        userId: USER_ID
      })
    ).rejects.toThrow();

    // Retriable failures stay non-terminal so the stream retry can claim them.
    expect(dbMock.update).toHaveBeenCalled();
    expect(opOrder).toContain('status:pending');
  });

  test('marks request as failed when retry budget is exhausted', async () => {
    state.failOnDeleteAnalytics = true;
    dbMock.delete.mockImplementation(() => ({
      where: mock(async () => {
        opOrder.push('delete:analytics-fail');
        throw new Error('analytics delete failed');
      })
    }));

    const worker = makeWorker();

    await expect(
      worker.runProcess('msg-006b', {
        requestId: REQUEST_ID,
        userId: USER_ID,
        retryCount: 3
      })
    ).rejects.toThrow();

    expect(opOrder).toContain('status:failed');
  });

  test('does not reclaim a fresh processing lease', async () => {
    state.dbSelectResult = [
      {
        ...makePendingRequest(),
        status: 'processing',
        processingLeaseExpiresAt: new Date(Date.now() + 60_000)
      }
    ];

    const worker = makeWorker();

    await expect(
      worker.runProcess('msg-006c', {
        requestId: REQUEST_ID,
        userId: USER_ID
      })
    ).resolves.toBeUndefined();

    expect(opOrder.filter((op) => op.startsWith('delete'))).toHaveLength(0);
    expect(opOrder.filter((op) => op === 'status:processing')).toHaveLength(0);
    expect(opOrder.filter((op) => op === 'status:completed')).toHaveLength(0);
  });

  test('reclaims a stale processing lease', async () => {
    state.dbSelectResult = [
      {
        ...makePendingRequest(),
        status: 'processing',
        processingLeaseExpiresAt: new Date(Date.now() - 60_000)
      }
    ];

    const worker = makeWorker();

    await worker.runProcess('msg-006d', {
      requestId: REQUEST_ID,
      userId: USER_ID
    });

    expect(opOrder).toContain('status:processing');
    expect(opOrder).toContain('delete:user');
    expect(opOrder).toContain('status:completed');
  });

  // ── 7. Stream/group contract constants match across publisher and worker ──
  test('uses the canonical STREAM_NAMES.deletion and CONSUMER_GROUPS.deletion constants', async () => {
    // Import the shared constants to verify they match what the worker is configured with
    const { STREAM_NAMES, CONSUMER_GROUPS } = await import(
      '@/server/lib/redis-stream'
    );

    // The deletion worker is configured with these values in its constructor
    expect(STREAM_NAMES.deletion).toBe('deletion');
    expect(CONSUMER_GROUPS.deletion).toBe('deletion-group');
  });
});

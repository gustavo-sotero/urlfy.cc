# Handoff — Memory Guardrails, Diagnostics and Idle-Leak Fixes

Handoff for a cold, independent analysis session. Nothing here is a verdict: every item is a
lead to re-derive from the spec and the code.

## SPEC

`docs/plans/2026-12-08-memory-guardrails-and-diagnostics.md`

## BASE

`f41fc7e057df008d7997c4b33510bc3d2a0dba6f` — recorded before the first task (branch point of
`feat/memory-guardrails`).

## HEAD

`f5f57bfa415d71e23866318db9ee200d6b5eafc7` on branch `feat/memory-guardrails` (not merged, not
pushed).

Commits, oldest first:

```
6f70485 feat(scripts): add read-only memory diagnostics
6b199c1 feat(docker): cap per-service memory in production compose
4401784 feat(scripts): fail lint when a compose service has no memory cap
88968cc fix(telemetry): always install a redacted console sink
ff71cde feat(telemetry): expose process memory gauges
becd659 fix(web): bound in-flight analytics promises on the redirect path
e16f818 fix(geoip): memoize open failures and mount the MMDB only in web
051a35c fix(cache): always clear held lock tokens on release
7c004ef fix(worker): stop duplicate GC loops and reset restart budget
428bdfb fix(analytics): stabilize cache keys and chunk invalidation
08f110d docs: add memory runbook and correct deploy topology
f5f57bf test(worker): restore Bun.sleep after deletion worker tests
```

## CHECKS (command → last observed result)

Run from the repo root on Windows/PowerShell unless noted. A non-zero shell exit code after
`2>&1 |` output is a PowerShell artifact; check the text.

```
bun run lint                                  -> green end to end (turbo lint, validate:catalog,
                                                 module boundaries, proxy headers, deployment env
                                                 contract, validate:compose-memory, contracts:check,
                                                 openapi:check)
bun run validate:compose-memory               -> PASS, 5 services (migrate 384m, api 512m,
                                                 web 1024m, worker 512m, geoip-downloader 128m)
bun run type-check                            -> 11/11 tasks successful
bun run test:unit                             -> 10/10 packages successful (telemetry 88 pass,
                                                 worker 121 pass)
bun run test:integration                      -> 2/2 tasks successful; auth middleware integration
                                                 suite SKIPPED (no local Postgres: password
                                                 authentication failed for user "urlfy")
cd packages/telemetry; bun test src/          -> 88 pass
cd packages/geoip;     bun test src/          -> 20 pass
cd packages/cache;     bun test src/          -> includes distributed-lock 8 pass
cd apps/worker;        bun test src/ tests/unit/ -> 121 pass, 16 s
cd apps/api;           bun test tests/unit/analytics-cache.test.ts -> 4 pass
docker compose -f docker/docker-compose.prod.yml --env-file .env.example config --quiet
                                              -> exit 0 (only unset-secret warnings)
bun run diagnose:memory --json                -> runs locally; no containers found warning +
                                                 support services error captured (no Docker/Redis
                                                 here)
```

RED proofs performed and observed (not only claimed): `scripts/validate-compose-memory-limits.ts`
(removing worker `mem_limit` → `error: worker: missing mem_limit`, exit 1);
`packages/cache` (stashing the fix → new test fails); `packages/geoip` (stashing the fix →
memoization test fails); telemetry logging test and memory-metrics test were written and seen
failing before the implementation.

## TOUCHED (BASE..HEAD)

```
.env.example
AGENTS.md
CORE.md
apps/api/src/lib/env.ts
apps/api/src/server/modules/analytics/analytics.helpers.ts
apps/api/src/server/modules/analytics/analytics.service.ts
apps/api/tests/setup.ts
apps/api/tests/unit/analytics-cache.test.ts
apps/web/src/app/r/[code]/route.ts
apps/web/src/lib/env.ts
apps/web/tests/bootstrap.ts
apps/worker/src/index.ts
apps/worker/src/lib/env.ts
apps/worker/src/server/lib/__tests__/worker-base.test.ts        (new)
apps/worker/src/server/lib/analytics-cache-invalidation.ts      (new)
apps/worker/src/server/lib/worker-base.ts
apps/worker/src/workers/analytics-click.worker.ts
apps/worker/tests/setup.ts
apps/worker/tests/unit/analytics-cache-invalidation.test.ts     (new)
apps/worker/tests/unit/deletion-workflow.test.ts
apps/worker/tests/unit/env.test.ts
bun.lock
docker/docker-compose.prod.yml
docs/operations/dokploy-topology.md
docs/operations/memory-runbook.md                               (new)
docs/reports/2026-12-08-memory-investigation.md                 (new)
package.json
packages/cache/src/__tests__/distributed-lock.test.ts
packages/cache/src/distributed-lock.ts
packages/geoip/src/__tests__/geoip.test.ts
packages/geoip/src/index.ts
packages/telemetry/src/__tests__/fire-and-forget.test.ts        (new)
packages/telemetry/src/__tests__/logging-sinks.test.ts          (new)
packages/telemetry/src/__tests__/memory-metrics.test.ts         (new)
packages/telemetry/src/fire-and-forget.ts
packages/telemetry/src/index.ts
packages/telemetry/src/init.ts
packages/telemetry/src/metrics.ts
scripts/diagnose-memory.ts                                      (new)
scripts/lib/compose-memory-limits.ts                            (new)
scripts/lib/memory-diagnostics.ts                               (new)
scripts/run-lint-pipeline.ts
scripts/validate-compose-memory-limits.ts                       (new)
```

## GAPS (leads to re-verify, not conclusions)

1. **Task 1 baseline on the VPS not executed** — no host access from this session. The report
   `docs/reports/2026-12-08-memory-investigation.md` therefore carries no measured baseline; the
   plan's Task 12 24-hour observation is also not done.
2. **Task 12 deploy steps not executed** — no `docker compose build`/`up`, no staging, no 24 h
   idle measurement, and no recording of measured numbers in the runbook.
3. **`bun run test:integration` skipped the auth middleware suite** because no local Postgres was
   reachable. Treat integration coverage as partially verified.
4. **Task 9's test was never RED-proven** — the new `worker-base.test.ts` passed against the old
   `worker-base.ts` too. It documents the regression; it does not demonstrate the bug.
5. **Task 10 scope drift** — `bucketToMinute()` replaced per-request timestamps in **five**
   cache-key call sites in `analytics.service.ts` (plan said three). Verify the two extra sites
   (`getCountryBreakdown`-style at ~:456 and ~:553) are correct and intentional.
6. **Task 10 worker test lives in a new file** `apps/worker/tests/unit/analytics-cache-invalidation.test.ts`
   against a new extracted helper `apps/worker/src/server/lib/analytics-cache-invalidation.ts`,
   instead of the plan's "extend `analytics-click-idempotency.test.ts`". Verify the helper is the
   only invalidation path used by `analytics-click.worker.ts`.
7. **Test-only export in production code** — `getHeldLockCount()` is exported from
   `packages/cache/src/distributed-lock.ts` solely for the test. Confirm it is acceptable or
   replace it.
8. **Separate dispatcher for RPS metrics** — `apps/web/src/app/r/[code]/route.ts` uses
   `rpsMetricsDispatch` (maxInFlight 64, no counter) beside `analyticsDispatch` (counter
   `redirect.analytics.dropped`). Plan explicitly allowed executor judgment; confirm the split is
   the behavior wanted and that RPS drops are logged, not silent.
9. **Extra commit `f5f57bf`** fixes a pre-existing test hazard found during the work:
   `apps/worker/tests/unit/deletion-workflow.test.ts` replaced global `Bun.sleep` with a no-op and
   never restored it, which made `WorkerBase.run()`'s init-retry loop spin and allocate tens of GB
   when the worker suite ran as one process. Verify the restore in `afterEach`/`afterAll` and that
   the mocked telemetry logger no longer uses Bun `mock()` per call.
10. **New root dependencies** — `package.json` gained `@urlfy/cache` and `@urlfy/data` as
    `workspace:*` (plus `bun.lock`) only so root-level `scripts/diagnose-memory.ts` resolves them.
    Confirm this does not leak into the published apps' bundles.
11. **`AGENTS.md` and `CORE.md` were untracked before this work and are now committed**
    (`08f110d`). Their content was edited in the same commit (deploy topology, runbook pointers,
    compose-memory gate). Confirm the user wants them tracked.
12. **`.env.example` memory limits are documented as comments**, not active assignments, so the
    compose defaults apply unless the operator opts in. Plan wording said "documentar os cinco
    overrides"; confirm commented defaults are the intended form.
13. **Three test setup files gained a `getJsonLinesFormatter` mock** (`apps/api/tests/setup.ts`,
    `apps/worker/tests/setup.ts`, `apps/web/tests/bootstrap.ts`) because `init.ts` now imports it.
    Confirm no other `@logtape/logtape` mock in the repo is missing the export.
14. **`docs/plans/` remains untracked** and `opencode.json` remains modified from before this
    work — neither is part of the branch.

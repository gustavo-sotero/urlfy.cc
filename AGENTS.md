# AGENTS.md — urlfy.cc

> Scope: root of the Bun/Turborepo monorepo (no per-package files; the three apps and nine packages share one toolchain). Generated from repo evidence on 2026-12-08; refresh when manifests, configs, structure or dependencies change.
> Core + skill routing: `CORE.md` — read it first if your harness does not load it automatically. This file is the detail; it is not repeated there. Budget: ≤24 KB / ≤200 lines; one fact per bullet.

## 1. Project overview

`urlfy.cc` is a self-hosted URL shortener and full-stack portfolio project (MIT): guests create links without an account; authenticated users add custom aliases, expiration, click limits, passwords, QR codes, OG metadata and analytics; a single admin moderates links and users.
Main entry points: `apps/web` (Next.js UI on :3000 **and** the `/r/[code]` redirect route), `apps/api` (Elysia REST service on :3001, mounted under `/api`), `apps/worker` (Redis Streams consumers, no HTTP port).

## 2. Stack & languages

- Runtime **Bun 1.4.1** — `packageManager` in `package.json`, `BUN_VERSION` in `.github/workflows/ci.yml`.
- **TypeScript** (`@urlfy/config-ts` presets, `tsconfig.json`), ESM, `@/` alias per app.
- **Next.js ^16.3.4 / React ^19.2.8** App Router, `reactCompiler: true`, `output: 'standalone'` — `apps/web/package.json`, `apps/web/next.config.ts`.
- **ElysiaJS ^1.4.30** with `@elysiajs/{openapi,jwt,bearer,cors,opentelemetry}` — `apps/api/package.json`, `apps/api/src/server/index.ts`.
- **PostgreSQL 16** + **drizzle-orm ^0.45.2** / **drizzle-kit ^0.31.10** (`postgres` driver) — `packages/data/package.json`, `docker/docker-compose.yml`.
- **Redis 7** in-memory cache, rate limiter, distributed lock and Streams — `packages/cache/src`.
- **Better-Auth 1.7.2** (twoFactor + apiKey plugins) — `packages/auth-shared/src/auth-config.ts`.
- UI: **Tailwind ^4.3.3**, shadcn/Radix primitives, `@tanstack/react-query`, `react-hook-form` + zod, `recharts`, `sonner`, `next-intl` — `apps/web/package.json`.
- Observability: **OpenTelemetry** SDK/exporter + **LogTape** with redaction — `packages/telemetry`.
- Monorepo: **Bun Workspaces** (`apps/*`, `packages/*`) + **Turborepo ^2.10**, shared version `catalog` in root `package.json`.

## 3. Repository structure

```
apps/api/        Elysia REST service: src/index.ts → src/server/ (modules, services, middleware, lib, plugins)
apps/web/        Next.js App Router: src/app (incl. r/[code]), src/components, src/server, src/proxy.ts
apps/worker/     Bun consumers: src/workers/{analytics-click,aggregation-stream,cleanup-stream,deletion-stream}, src/jobs
packages/cache/          Redis client, keys, rate limiter, circuit breaker, lock, streams, anti-abuse
packages/data/           Drizzle schema (src/schema/*), migrations, seeds, partition manager, redirect repository
packages/contracts/      Shared types + alias/CORS/security/rate-limit policy + generated API types/client
packages/redirect-domain/ Redirect resolution: cache service, fetcher, validator, URL builder
packages/telemetry/      OTel + LogTape init, loggers, metrics, canonical getClientIp
packages/auth-shared/    Better-Auth config, admin session/elevation, API-key scopes
packages/email/          React Email templates (en, pt-br) sent through Resend
packages/geoip/          MaxMind GeoLite2 lookup with cache
packages/config-ts/      Shared tsconfig presets
docker/   compose files (dev, apps overlay, prod), Dockerfiles, nginx, geoip downloader
docs/     operations only: dokploy-topology.md, rollback-playbook.md
scripts/  lint pipeline, contract generation, validators, k6 runner, backup, security report
k6/       redirect-hot-path.js load test
```

## 4. Architecture & key flows

- **HTTP entry**: browser hits `apps/web` :3000; `/api/*` is rewritten in dev (`next.config.ts` → `getDevApiRewrites`) and routed by Traefik in production to `apps/api` :3001; `/r/:code` never leaves web.
- **API chain**: `apps/api/src/index.ts` imports `./server/init` (env validation, telemetry, DB, graceful shutdown) → `apps/api/src/server/index.ts` builds the Elysia root with prefix `/api` → `server/modules/<feature>/*.controller.ts` → `*.service.ts` → `packages/data` / `packages/cache`. Module dirs: admin, analytics, api-keys, auth, common, contact, internal, links, public, users.
- **Middleware order** (`apps/api/src/server/index.ts`): opentelemetry plugin first → CORS preflight → `antiAbuseMiddleware` → rate limit → API-key prefix check (`urlfy_sk_`); `onAfterHandle` adds security headers, CSP nonce, CORS and `X-Request-Id`.
- **Redirect hot path**: `apps/web/src/proxy.ts` (Edge) detects a short code → `apps/web/src/app/r/[code]/route.ts` (`runtime='nodejs'`) → `packages/redirect-domain` cache-first (Redis `link:{code}`, SETNX lock on miss) → PostgreSQL fetch on miss → validate active/banned/expired/max-clicks/loop → 301 or 302 plus fire-and-forget click event. No internal HTTP hop to the API.
- **Background**: `apps/worker/src/index.ts` starts four Redis Streams consumers (analytics click, aggregation, cleanup, deletion) plus a scheduler, fail-fast checks for DB and Redis, a 5 s restart loop and graceful shutdown.
- **Data layer**: Drizzle schema in `packages/data/src/schema/*`, SQL in `packages/data/migrations` (10 files, `meta/_journal.json`), monthly partitions for `analytics_events` via `packages/data/src/scripts/partition-manager.ts`.
- **Contracts**: `openapi-spec.json` (merged spec) → `scripts/generate-api-contracts.ts` → `packages/contracts/src/generated/{api,client}.ts`.

## 5. Conventions & patterns

- API feature module = `index.ts` (mount) + `*.controller.ts` + `*.schema.ts` (TypeBox models) + `*.service.ts` + colocated `*.test.ts`; canonical example `apps/api/src/server/modules/links`.
- Response envelope: success `{ success: true, data }` (paginated adds `meta`), error `{ success: false, error: { code, message }, requestId }` — documented in `README.md`; global `onError` in `server/index.ts` builds it.
- Domain errors are classes inside the module (`modules/links/link-errors.ts`) and are mapped to error codes by the global handler — do not return ad-hoc error JSON.
- Validation: Elysia `t.Object` models registered with `.model()` are the single source of request/response types; zod is used for env parsing in `apps/*/src/lib/env.ts`.
- Env access goes through `validateEnv()` / `getEnv()` from `apps/*/src/lib/env.ts`; a raw `process.env` read outside those files and config helpers is an exception.
- Shared policy constants live in `packages/contracts` (`alias-policy.ts`, `cors-policy.ts`, `rate-limit-policy.ts`, `security-headers.ts`) and are imported by both apps — never duplicate a regex or header list.
- Logging uses `@urlfy/telemetry` loggers; biome fails `noConsole` in `apps/api/src/**`, `apps/worker/src/**`, `apps/web/src/server/**`, `proxy.ts`, `app/r/**`, `app/ops/**`.
- Client IPs come only from `getClientIp` / `getClientIpFromHeaders` (`@urlfy/telemetry`, re-exported by `apps/web/src/server/lib/ip.ts`); `scripts/validate-proxy-headers.ts` rejects direct `x-forwarded-for` parsing.
- Imports: `@urlfy/*` for workspace packages, `@/` for intra-app paths; barrel files per package (`src/index.ts`) define the public surface.

## 6. Commands & workflows

Setup and dev (root `package.json`; `.env` from `.env.example`):

```bash
bun install
bun run docker:up        # postgres:16, redis:7, geoip downloader
bun run db:migrate
bun run db:seed          # optional demo data; db:seed:test-users, db:seed:analytics
bun run dev              # turbo: web :3000, api :3001, worker
bun run dev:web | dev:api | dev:worker
```

Quality gates (same commands CI runs):

```bash
bun run lint        # scripts/run-lint-pipeline.ts
bun run type-check  # turbo run type-check --concurrency=6
bun run format      # biome format --write
bun run test        # turbo run test (unit+integration+security+perf)
bun run test:unit | test:integration | test:security | test:perf | test:e2e
bun run check:secrets
```

Database (root scripts delegate to `packages/data`):

```bash
bun run db:generate    # drizzle-kit generate — the ONLY way to create a migration
bun run db:migrate     # dev, reads ../../.env
bun run db:migrate:prod
bun run db:validate    # scripts/validate-migrations.ts
bun run db:validate:aliases
bun run db:studio
```

Contracts and API docs:

```bash
bun run openapi:generate   # rebuild openapi-spec.json
bun run openapi:check
bun run contracts:generate # regenerate packages/contracts/src/generated/*
bun run contracts:check
```

Load test, Docker images, deploy helpers:

```bash
bun run scripts/run-k6.ts k6/redirect-hot-path.js
bun run docker:build:web | docker:build:api | docker:build:worker | docker:build:migrate
bun run docker:logs | docker:down
bun run diagnose:memory    # read-only: RSS/limit/anon-vs-file per container + Redis/Postgres —
                           # procedure and thresholds in docs/operations/memory-runbook.md
```

Per-app scripts when you need one package only: `apps/api` and `apps/worker` use `bun test src/ tests/…`; `apps/web` preloads `./tests/setup.ts` and runs Playwright via `bunx playwright test` — all in each `apps/*/package.json`.

Quality gate for infrastructure: `bun run validate:compose-memory` fails when a Compose service has no `mem_limit`/`memswap_limit` pair; it runs inside `bun run lint`.

## 7. Configuration & environment

- Copy `.env.example` to `.env`; it documents every variable with defaults (300+ lines are not reproduced here).
- Required everywhere: `DATABASE_URL` and `INTERNAL_API_SECRET` (min 16). API and web also require `BETTER_AUTH_SECRET` (min 32); the worker treats it as optional.
- API additionally requires `ADMIN_GITHUB_ACCOUNT_ID` at runtime — it must match the Better Auth `account.accountId` of the single GitHub admin.
- Production-only requirements (all three apps): `JWT_SECRET` (password-protected links, API/web), `INTERNAL_ANALYTICS_SECRET`, `INTERNAL_API_SECRET` ≥32 chars, and a valid `TRUST_PROXY`/`TRUST_PROXY_HOPS`/`TRUSTED_PROXY_CIDRS` combination (`assertTrustProxyConfig`).
- `SKIP_ENV_VALIDATION=1` (used by `next build` and CI) injects `build-time-placeholder-*` sentinels; any sentinel reaching runtime throws, so a deploy that reuses build env fails loudly.
- Redis defaults to `redis://localhost:6379`; GeoIP defaults to `/app/geoip/GeoLite2-City.mmdb` downloaded from jsDelivr (`GEOIP_MMDB_URL`) with `GEOIP_MAX_AGE_DAYS=25`.
- OAuth providers activate only when both `GOOGLE_CLIENT_ID`/`SECRET` or `GITHUB_CLIENT_ID`/`SECRET` are set; `NEXT_PUBLIC_APP_URL` is the single source for callback URLs.
- Secrets: real values live only in `.env` / deployment secrets; `bun run check:secrets` and `scripts/check-test-secrets.ts` guard commits and CI.
- `turbo.json` lists every variable each task may read — adding a new env var requires updating that list, or caching and dev runs will not see it.

## 8. Testing & quality gates

- Runner is `bun test`; `bunfig.toml` preloads `apps/web/tests/root-setup.ts`, ignores `apps/web/tests/e2e/**`, 10 s timeout, coverage off.
- Layout per app/package: colocated `*.test.ts` next to source plus `tests/{unit,integration,security,perf}`; e2e is Playwright in `apps/web/tests/e2e`.
- Root `bun run test` = `turbo run test`; `test:unit|integration|security|perf` fan out through turbo, `test:e2e` runs Playwright.
- CI `.github/workflows/ci.yml` jobs: **quality** (lint, type-check with `SKIP_ENV_VALIDATION=1`, `contracts:check`), **security** (`bun audit --audit-level=moderate`, test-secret scan), **test** (postgres:16-alpine + redis:7-alpine services, `db:migrate:prod`, `db:validate:aliases`, unit/integration with `USE_REAL_REDIS=true`, security, live web security suite, perf), **migrations** (fresh DB: `db:generate` must produce no diff, `db:validate`, `db:migrate:prod` twice for idempotency), **build** (`turbo run build`, verifies the web standalone output).
- `lefthook.yml` pre-commit runs `biome check --write` on staged files plus `bun run type-check`; pre-push runs `bun run build` and `bun run test`. Bypass only deliberately with `LEFTHOOK=0`.
- Definition of done: lint pipeline, type-check, relevant `test:*`, and `contracts:check` when API schemas changed.

## 9. Git & contribution rules

- Single integration branch `main`; releases are cut by workflow, not by long-lived feature branches (`release` branch and `release-YYYYMMDDHHMMSS-<sha>` tags are created by `.github/workflows/release-tag.yml`).
- Commit messages follow Conventional Commits (`feat:`, `fix:`, `chore:`, `refactor:`) — consistent across the last 15 commits.
- `.github/workflows/ci.yml` must pass before merge; `deploy.yml` runs after a release tag (see §10).
- No `CONTRIBUTING.md`, `CODEOWNERS` or `.git-blame-ignore-revs` exists — the workflow above is the whole contract.

## 10. Architectural decisions

- Redirect resolution lives inside `apps/web`/`packages/redirect-domain` so a redirect costs one cache read, not an HTTP hop — `README.md` (redirect hot path).
- Redis is cache-first with a SETNX stampede lock and explicit keys (`link:{code}`, `link:meta:{code}`, `link:404:{code}`, `qr:*`, `rl:*`, `lock:{code}`); writes invalidate synchronously — `README.md`, `packages/cache/src/keys.ts`.
- Visitor IPs are hashed (SHA-256) before storage; analytics is event-sourced through Redis Streams with daily aggregation — PRD RF-17..RF-21, `apps/api/src/server/services/gdpr.service.ts`.
- Admin is not a mutable role: it is derived from `ADMIN_GITHUB_ACCOUNT_ID`, so "promote to admin" is intentionally impossible in-app — PRD RF-28/RF-33, `packages/auth-shared/src/admin-session.ts`.
- API types are generated from the OpenAPI spec rather than hand-written, and CI enforces no drift — `README.md`, `scripts/generate-api-contracts.ts`.
- Migrations follow expand-and-contract; backfills are versioned scripts and the deploy migrator supports a bounded "migration train" (`migrateUpTo`) — `.github/instructions/migrations.instructions.md`, `packages/data/src/scripts/migrate.ts`.
- Production deploys `docker/docker-compose.prod.yml` as a Compose service in Dokploy (built on the host, `mem_limit` per service, Redis/PostgreSQL in external templates); prebuilt GHCR images pinned by Dokploy (migrate → api → web → worker) are the target, not the current state — `docs/operations/memory-runbook.md`, `docs/operations/dokploy-topology.md`.
- Doc-vs-code: `prd.instructions.md` is a roadmap and links `docs/architecture/*.md` that do not exist in the repo; README plus runtime config are the current truth.

## 11. Traps & do-nots

- Do not write or edit any file under `packages/data/migrations/` (SQL, `meta/*.json`, `_journal.json`) — only `bun run db:generate` may create them.
- Do not edit `openapi-spec.json` or `packages/contracts/src/generated/*`; regenerate and commit the output.
- Do not import across apps or into another API feature module — `validate-module-boundaries.ts` fails the lint pipeline.
- Do not start `apps/api/dist/index.js` in development; it is stale by design (`dev:preflight` warns).
- Do not parse `x-forwarded-for`/`cf-connecting-ip` directly; use the canonical IP helpers or CI fails.
- Do not use `console.*` in server code paths listed in `biome.json`; use `@urlfy/telemetry` loggers.
- Do not add a dependency version by hand — versions live in the root `catalog` and `bun run validate:catalog` checks them.
- Do not change auth cookies, CSP or CORS headers without running `scripts/validate-proxy-headers.ts` and `scripts/validate-deployment-env-contract.ts` (both in `bun run lint`).
- Do not duplicate policy regexes/limits already in `packages/contracts` (`alias-policy.ts`, `rate-limit-policy.ts`, `security-headers.ts`).
- Do not rely on `SKIP_ENV_VALIDATION=1` at runtime; sentinel secrets are rejected on boot.
- Do not bump `turbo.json` env lists without adding the variable name; undeclared vars are dropped from task env.
- Do not edit `docker/docker-compose.prod.yml` expecting it to be the deployment path — production runs via Dokploy; that file is the emergency bare-metal fallback.

## 12. Gaps (searched, not found)

- No `CONTRIBUTING.md`, `CODEOWNERS`, `CHANGELOG.md` or `docs/architecture/` — the PRD links five architecture docs that do not exist here (searched: `docs/**`, root files, `**/CONTRIBUTING*`).
- No ADR/RFC directory; decisions live in README prose and commit history (searched: `docs/**`, `adr*`, `decisions*`).
- No in-repo agent instructions beyond `.github/instructions/{migrations,prd}.instructions.md`; `.github/copilot-instructions.md` is referenced by `opencode.json` but absent, and `.github/` instruction files are gitignored.
- `opencode.json` — the file that wires `CORE.md` into `instructions` — is also gitignored, so that always-load wiring is machine-local; a fresh clone only gets this `AGENTS.md` pointer.
- Coverage is not enforced (`bunfig.toml` sets `coverage = false`), so the PRD's ">80%" target has no gate.
- No Python toolchain was verified on this machine, so skills that shell out to Python (e.g. `ui-ux-pro-max` scripts) may need an explicit interpreter check before use.
- Skill `next-best-practices` exists in `~/.agents/skills` but has no `SKILL.md`, so it cannot be invoked and is intentionally not recommended.
- No repo-level `.agents/skill-routing.md`; only the home policy `~/.agents/skill-routing.md` applies.

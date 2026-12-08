# Memory Runbook

> Operating procedure for memory on the self-hosted stack: how to measure it, how to read the
> numbers, what to do when a container dies of OOM, and which settings live outside this
> repository (Redis and PostgreSQL templates in Dokploy).
>
> Background and root cause: `docs/reports/2026-12-08-memory-investigation.md`.
> Limits are declared in `docker/docker-compose.prod.yml`; the lint step
> `bun run validate:compose-memory` fails if a service is added without a pair.

## 1. Measure first

```bash
bun run diagnose:memory            # human table
bun run diagnose:memory --json     # machine-readable, for diffing over time
bun run diagnose:memory --project urlfy
```

The tool is read-only. It reads `docker ps`/`docker stats`/`docker inspect` for the Compose
project, then `/proc/<pid>/cgroup/memory.stat` for the anon/file split, plus Redis (`INFO
memory`, `XLEN`/`XPENDING` per stream) and PostgreSQL (`shared_buffers`, `work_mem`,
`max_connections`). Connection URLs are printed with credentials stripped.

### Reading the numbers

| Column | Meaning | What it tells you |
| --- | --- | --- |
| `USAGE` | `docker stats` memory usage | cgroup usage; close to `anon + file` |
| `LIMIT` | `mem_limit` applied | the ceiling that will OOMKill the container |
| `USE%` | `USAGE / LIMIT` | > 70 % sustained is the alert threshold |
| `ANON` | anonymous memory in the cgroup | actual heap/runtime allocation — a leak shows up here |
| `FILE` | page cache / file-backed memory | reclaimable under pressure; large values are usually the 60 MB GeoIP MMDB or image layers |

A container whose **anon** grows monotonically while idle is the one to investigate; a
container whose **file** is high but stable is holding page cache and will release it when
another service needs the RAM.

Support services:

- Redis: `used_memory` vs `maxmemory`; a stream with growing `XLEN` and `XPENDING` means a
  consumer is not keeping up (the worker), not a cache problem.
- PostgreSQL: `shared_buffers` is allocated up front; `max_connections` × per-backend memory
  is the hidden cost.

## 2. Limits and overrides

| Service | `mem_limit` / `memswap_limit` | Override |
| --- | --- | --- |
| `api` | 512 MB | `API_MEM_LIMIT` |
| `web` | 1024 MB | `WEB_MEM_LIMIT` |
| `worker` | 512 MB | `WORKER_MEM_LIMIT` |
| `migrate` | 384 MB | `MIGRATE_MEM_LIMIT` |
| `geoip-downloader` | 128 MB | `GEOIP_MEM_LIMIT` |

`memswap_limit` equals `mem_limit` on purpose: the containers get no swap, so a runaway
allocation fails fast instead of thrashing the disk. These are ceilings, not reservations —
idle usage does not change when a limit is declared.

Changing a limit is an environment change in the Dokploy service followed by
`docker compose up -d` for that service; it is **not** hot-reloaded and does not need a new
image. Raising a limit only when the measurement says so keeps the cap meaningful.

## 3. When a container hits the ceiling (OOMKill)

Symptoms: the container restarts (`restart: unless-stopped`), `docker inspect -f
'{{.State.OOMKilled}} {{.RestartCount}}' <container>` shows `true`, and the service was
unavailable for a few seconds.

1. Confirm which service: `docker inspect -f '{{.Name}} {{.State.OOMKilled}} {{.RestartCount}}'
   $(docker ps -aq --filter label=com.docker.compose.project=urlfy)`.
2. `bun run diagnose:memory` — check `USE%` and `ANON` for that container. A value near 100 %
   seconds after start means the limit is too tight for the workload (raise it); a slow climb
   over hours means a leak (keep the limit, find the growth).
3. Check the application log now that it is always on:
   `docker logs <container> --tail 200` → JSON lines with `logger` and `level`.
   Under memory pressure look for `redirect.side_effect.dropped` (analytics shed at the
   in-flight ceiling), GeoIP open failures, or worker restart lines.
4. Raise the limit of that one service in Dokploy (`API_MEM_LIMIT`, …), `up -d`, and record the
   new baseline here.
5. Only if the climb is a leak: keep the cap, capture 24 h of `diagnose:memory --json`, and open
   an investigation with the anon curve per container.

The redirect path must degrade with a log line, never with a silent restart: if `/r/[code]`
returns 5xx instead of redirecting, the `web` limit is the first suspect.

## 4. Redis: `maxmemory` and eviction

Redis runs from an external Dokploy template, so it is not in `docker/docker-compose.prod.yml`.
Without a policy it grows until the host OOMs.

```bash
redis-cli -h <host> -p 6379 CONFIG SET maxmemory 768mb
redis-cli -h <host> -p 6379 CONFIG SET maxmemory-policy allkeys-lru
redis-cli -h <host> -p 6379 CONFIG GET maxmemory maxmemory-policy   # verify
```

If the template is managed and rejects `CONFIG SET`, set the same values in the template's
`redis.conf` and recreate the service. Sanity check afterwards: `bun run diagnose:memory`
should show `maxmemory` non-zero and `used_memory` below it; cache hit rate
(`redirect.cache.hit_rate`) should stay above 85 % — an aggressive `maxmemory` makes the
redirect path fall back to PostgreSQL and shows up as latency, not errors.

## 5. PostgreSQL sizing

`shared_buffers` is the dominant fixed cost. On a 4 GB VPS with Redis, api, web and worker on
the same host, keep `shared_buffers` at 256–512 MB and `max_connections` modest (the API pools
at 20 per process; see `packages/data`).

```sql
SHOW shared_buffers;
SHOW max_connections;
SHOW work_mem;
```

`bun run diagnose:memory` prints the same three values. Keep `shared_buffers + Redis maxmemory
+ sum(mem_limit) + ~1 GB for the OS` below the host's RAM; if it does not fit, lower a service
limit rather than removing it.

## 6. Host build cache

`docker builder prune -af` reclaims build layers (often multiple GB). Prefer building off-box
and pulling the image, or prune on a schedule. Check with `docker system df`.

## 7. Alerts to configure (documented, not automated)

- Any container above **70 % of its `mem_limit` for 30 min** → warning.
- Any container above **90 %** at any sample → investigate immediately.
- `OOMKilled` transition on any container → page.
- Redis `used_memory / maxmemory` above 90 % sustained → raise `maxmemory` or investigate a key
  that never expires.
- `redirect.analytics.dropped` rate above 1 % of redirects → the analytics dispatcher is
  shedding; check `web` CPU/latency before raising `ANALYTICS_INFLIGHT_LIMIT`.

## 8. Post-deploy checklist

1. `bun run validate:compose-memory` → PASS (5 services).
2. `docker compose -f docker/docker-compose.prod.yml config --quiet` → exit 0.
3. `docker logs <api> --tail 5` → JSON lines even with `TELEMETRY_ENABLED=false`.
4. `docker inspect -f '{{.RestartCount}}'` on each container → 0 after the observation window.
5. `bun run diagnose:memory` → every container below its limit, file cache identified.
6. Record the measured numbers in this file (table in §2) and adjust defaults only when a
   service sits above 70 %.

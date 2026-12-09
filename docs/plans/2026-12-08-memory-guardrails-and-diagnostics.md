# Memory Guardrails, Diagnostics and Idle-Leak Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use the `implement-spec` skill — delegated mode
> (recommended, one fresh implementer subagent per task plus a task reviewer) or inline mode —
> to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status:** READY FOR IMPLEMENTATION

**Date:** 2026-12-08

**Scope:** `urlfy.cc` monorepo — `docker/docker-compose.prod.yml`, `packages/telemetry`,
`packages/geoip`, `packages/cache`, `apps/web`, `apps/worker`, `scripts/`, `docs/`.

**Goal:** Explicar e impedir o consumo de 4 GB de RAM em ociosidade em produção: medir o
baseline por container, colocar teto de memória em todo serviço, devolver log de produção que
hoje é silencioso, publicar métricas de memória, e fechar os quatro vazamentos/amplificadores
reais encontrados no código.

**Architecture:** O compose de produção passa a declarar `mem_limit`/`memswap_limit` por serviço
(com override por env), um validador de lint impede que um serviço novo entre sem limite, o
pacote de telemetria passa a instalar sempre um sink de log (hoje, sem OTel, produção não emite
nada) e a exportar gauges de memória; no código, as três fontes de crescimento sem teto
(promises fire-and-forget do redirect, MMDB reaberto a cada falha, `Map` de locks e loops de GC
duplicados no worker) ganham limite explícito.

**Tech Stack:** Bun 1.4.1, Turborepo, Next.js 16 App Router (`apps/web`), ElysiaJS (`apps/api`),
workers Bun com Redis Streams (`apps/worker`), Docker Compose v2 aplicado pelo Dokploy,
OpenTelemetry + LogTape (`packages/telemetry`), MaxMind (pacote `maxmind`, `packages/geoip`).

**Spec:** este plano implementa o relatório de investigação de memória de 2026-12-08 (resumo em
§1; o documento completo é materializado em `docs/reports/2026-12-08-memory-investigation.md` na
Task 11) + `.github/instructions/prd.instructions.md` (RNF-06..RNF-11).

## Global Constraints

- Nenhuma migração de banco neste plano. Se alguma surgir, só via `bun run db:generate`
  (`.github/instructions/migrations.instructions.md`).
- Não editar `openapi-spec.json` nem `packages/contracts/src/generated/*` à mão.
- `console.*` proibido em `apps/api/src/**`, `apps/worker/src/**`, `apps/web/src/server/**`,
  `proxy.ts`, `app/r/**`, `app/ops/**` (biome `noConsole`); usar loggers de `@urlfy/telemetry`.
- Todo valor de ambiente novo entra também em `turbo.json` (`start.env`, `dev.env`) e em
  `.env.example`, senão vira variável invisível para o cache de task.
- Não duplicar política entre apps: limites compartilhados vão para `packages/contracts`.
- Produção real = `docker/docker-compose.prod.yml` aplicado por um serviço Compose do Dokploy
  (confirmado pelo usuário). `docs/operations/dokploy-topology.md` está desatualizado e será
  corrigido, não seguido.
- Gate de conclusão: `bun run lint`, `bun run type-check`, `bun run test:unit` e
  `bun run test:integration` verdes; `bun run validate:compose-memory` verde.

## Review Focus

- Container com limite apertado demais reinicia em loop e derruba o redirect (`/r/[code]`) —
  espera-se degradar com log claro, não com restart silencioso.
- Sink de log novo com volume alto enche o disco do host — a rotação `json-file` já existe
  (100m×5), mas o nível precisa ser respeitado.
- Descartar analytics sob carga altera contagem de cliques — a perda precisa ser visível
  (métrica + log rate-limited), nunca silenciosa.
- Remover o volume GeoIP de api/worker quebra qualquer chamada futura a `lookupGeoIP` lá —
  o comportamento esperado é `null` + log de aviso, nunca exceção.
- Validador de compose que ignora YAML aninhado dá falso verde — deve falhar em serviço sem
  `mem_limit` de forma detectável no teste do próprio validador.

## Decisions to veto

1. **Escopo "Tudo" (usuário).** Infra + observabilidade + refactor de código, num único plano.
2. **Deploy real é o compose deste repo (usuário).** Nada de GHCR/`deploy.yml` neste plano; a
   doc de topologia será anotada como alvo futuro.
3. **`mem_limit`/`memswap_limit` em vez de `deploy.resources.limits`** — julgamento: o serviço
   é Compose (não Swarm), onde `mem_limit` é o campo canônico e o `deploy.resources` é aceito
   mas semanticamente Swarm. Trade-off: se um dia virarem `docker stack deploy`, o campo muda.
4. **Limites iniciais por interpolação com default** — `api 512m`, `web 1024m`, `worker 512m`,
   `migrate 384m`, `geoip-downloader 128m`, todos sobrescrevíveis por env no Dokploy.
   **Default — vetoable:** são estimativas com folga até a medição da Task 1; errar para cima
   apenas reduz a proteção, errar para baixo causa OOMKill.
   **Flip:** gravar os valores como literais fixos no compose e remover a interpolação.
5. **`TELEMETRY_ENABLED` continua `false` por default; o silêncio é corrigido no código** —
   julgamento: exportador OTLP sem collector gera retry e ruído; log em stdout não depende de
   infraestrutura. Trade-off: sem OTel não há trace/métrica, só log.
6. **Sink de console sempre instalado (produção inclusive), com redaction** — julgamento:
   `docker logs` passa a ser a fonte de forense que faltou no incidente.
   **Default — vetoable:** quem preferir só OTel pode inverter.
7. **Novo `LOG_LEVEL` (`debug|info|warning|error`, default `info`)** — default: permite baixar
   volume em produção sem rebuild. Custo: mais uma variável em 3 schemas + `turbo.json`.
   **Flip:** manter os níveis fixos por `NODE_ENV` (`dev ? debug : info`) e não criar a variável.
8. **GeoIP: remover o volume de api e worker, manter em web** — evidência: só
   `apps/web/src/server/lib/redirect-events.ts:41` chama `lookupGeoIP`; api/worker têm apenas
   shims reexportando o pacote. A leitura é lazy, então hoje eles **não** alocam o MMDB; o ganho
   é não montar 60 MB de cache de página e não abrir a porta para uso acidental.
9. **GeoIP: memoizar falha de `Reader.open` por 5 min** — julgamento: arquivo corrompido hoje
   dispara leitura completa de 60 MB a cada clique.
10. **Fire-and-forget com teto de concorrência e contador de descarte** — **Default —
    vetoable:** sob overload prefere-se perder evento de analytics (best-effort por design) a
    reter `NextRequest` em memória; a alternativa robusta seria fila persistente, custo maior.
11. **Analytics: `to` arredondado ao minuto + invalidação por `SSCAN`** — **Default —
    vetoable:** muda a granularidade do cache de analytics (dados até 59 s defasados, TTL já é
    300 s). Flip = manter chave por requisição e só cortar o `SMEMBERS`.
12. **Redis e Postgres ficam fora deste compose** (decisão de topologia do usuário): seus
    `maxmemory`/`shared_buffers` entram no runbook como passo operacional, não como código.
13. **Sem `NODE_OPTIONS=--max-old-space-size`** — julgamento: o runtime é Bun/JSC, a flag do V8
    não define o heap; o teto real é o cgroup (`mem_limit`).
14. **Sem teste automatizado para `scripts/`** — evidência: `bun run test` = `turbo run test`
    e nenhum pacote inclui `scripts/`; o parser puro fica em `scripts/lib/` e a verificação é a
    execução com `--json`.

---

## 1. Context

O relatório de investigação (2026-12-08) mostrou a VPS com ~4 GB de RAM e tráfego quase nulo,
sobre uma stack sem **nenhum** limite de memória (`docker/docker-compose.prod.yml:52-248` não
tem `mem_limit` nem `deploy.resources.limits`) e sem **nenhum** log de aplicação em produção
(`packages/telemetry/src/init.ts:608-616` retorna sem instalar sink quando não há telemetria).
Somam-se a isso quatro crescimentos sem teto encontrados no código, todos independentes do
tráfego: promises do redirect sem limite (`apps/web/src/app/r/[code]/route.ts:195,269`), reabertura
do MMDB a cada falha (`packages/geoip/src/index.ts:37-47`), `Map` de tokens de lock que só é
limpo no caminho feliz (`packages/cache/src/distributed-lock.ts:10,63,121`) e loops de GC
duplicados após restart do worker (`apps/worker/src/server/lib/worker-base.ts:375-381,493-499`).

A ordem importa: sem medir não se escolhe limite; sem log não se verifica limite.

## 2. Requirements & Non-goals

**Requisitos**

- R1 — Todo serviço de longa duração do compose de produção declara `mem_limit` e
  `memswap_limit` iguais (sem swap), com override por env.
- R2 — Um validador de lint falha se um serviço do compose estiver sem esses campos.
- R3 — Em produção, com ou sem telemetria, todo log de aplicação sai em stdout como JSON com
  redaction (portanto `docker logs` funciona).
- R4 — Nível de log configurável por `LOG_LEVEL`.
- R5 — Gauges de memória do processo (`rss`, `heap_used`, `heap_total`, `external`) exportados
  pelo SDK OTel quando a telemetria estiver ativa.
- R6 — O caminho de redirect tem teto de promises simultâneas, com contador de descarte.
- R7 — Falha ao abrir o MMDB é memoizada por 5 min e logada uma vez por janela.
- R8 — api e worker não montam mais `geoip_data`.
- R9 — `heldLockTokens` é limpo em `finally`.
- R10 — Worker não roda dois loops de GC nem dois `XREADGROUP` após restart; `restartCount`
  zera após execução saudável.
- R11 — Invalidação de cache de analytics não carrega o set inteiro e a chave não é única por
  requisição.
- R12 — Ferramenta read-only `bun run diagnose:memory` que explica RSS por container e separa
  anon de file cache.

**Fora de escopo**

- Reescrever a topologia (mover Redis/Postgres para o compose).
- Substituir fire-and-forget por fila persistente.
- Provisionar alertas no Grafana/collector (fica documentado, não codificado).
- Trocar `docker build` por imagens GHCR.

## 3. Decisions

| # | Decisão | Origem |
|---|---|---|
| 1 | Escopo completo (infra + obs + código) | usuário |
| 2 | Alvo de deploy = `docker/docker-compose.prod.yml` | usuário |
| 3 | `mem_limit` + `memswap_limit` iguais | julgamento |
| 4 | Defaults 512/1024/512/384/128 MB, override por env | default — vetoable |
| 5 | Telemetria segue opt-in; log deixa de ser opt-in | julgamento |
| 6 | Console sink sempre, redaction obrigatória | julgamento |
| 7 | `LOG_LEVEL` default `info` | default — vetoable |
| 8 | Volume GeoIP só em `web` | evidência |
| 9 | Falha de MMDB memoizada 300 s | julgamento |
| 10 | Teto de concorrência no fire-and-forget (64) + contador | default — vetoable |
| 11 | Bucket de minuto + `SSCAN`/`DEL` em lotes de 500 | default — vetoable |
| 12 | Redis/Postgres só no runbook | usuário (topologia) |
| 13 | Sem `--max-old-space-size` (Bun) | julgamento |
| 14 | `scripts/` sem teste unitário | evidência |

## 4. Architecture

```
                    ┌──────────────────── Dokploy (host) ────────────────────┐
                    │ compose: docker/docker-compose.prod.yml (mem_limit)     │
  Traefik ────────► │ web :3000 ──(fetch)──► api :3001                        │
                    │   │                     │                              │
                    │   └─ redirect hot path  └─ /api/health/detailed (rss)   │
                    │ worker (streams)        migrate (one-shot)              │
                    │ geoip-downloader ──► volume geoip_data (montado só web) │
                    └───────────┬───────────────────────────┬─────────────────┘
                                │                           │
                     templates externos do Dokploy:  collector OTLP (externo)
                     PostgreSQL            Redis             ▲
                                ▲                          │ gauges/logs
                     pools max=20/proc     sem maxmemory    │
                                                     packages/telemetry
```

Fluxo de diagnóstico (Task 1), read-only:

```
docker stats --no-stream ─┐
docker inspect (PID) ─────┼─► scripts/lib/memory-diagnostics.ts ─► tabela + --json
/proc/<pid>/cgroup ───────┤        (anon vs file, limites, % do teto)
redis INFO/XLEN/XPENDING ─┤
postgres pg_settings ─────┘
```

## 5. Contracts & Data Shapes

**5.1 `createBoundedDispatcher`** (`packages/telemetry/src/fire-and-forget.ts`, novo export):

```ts
export interface BoundedDispatcher {
  dispatch(label: string, fn: () => Promise<unknown>, ctx?: Record<string, unknown>): void;
  stats(): { inFlight: number; dropped: number };
}
export function createBoundedDispatcher(options: {
  name: string;
  maxInFlight: number;
  onDrop?: (label: string) => void;
}): BoundedDispatcher;
```

Semântica: incrementa `inFlight`, executa, decrementa em `finally`; acima de `maxInFlight`
chama `onDrop` e descarta (nunca enfileira). `fireAndForget` atual permanece com a mesma
assinatura `(label, fn, ctx?)` para não quebrar chamadores.

**5.2 Gauges de memória** (`packages/telemetry/src/metrics.ts`):

```ts
export function readMemorySnapshot(): {
  rssBytes: number; heapUsedBytes: number; heapTotalBytes: number; externalBytes: number;
};
export const processRss: ObservableGauge;        // nome "process.memory.rss"        (bytes)
export const processHeapUsed: ObservableGauge;   // nome "process.memory.heap_used"  (bytes)
export const processHeapTotal: ObservableGauge;  // nome "process.memory.heap_total" (bytes)
export const processExternal: ObservableGauge;   // nome "process.memory.external"   (bytes)
```

**5.3 Métrica de descarte** (`metrics.ts`): contador `redirect.analytics.dropped` com atributo
`reason` (`'inflight_limit'`).

**5.4 Diagnóstico** (`scripts/lib/memory-diagnostics.ts`):

```ts
export interface ContainerMemory {
  name: string; service: string; usageBytes: number; limitBytes: number | null;
  percent: number | null; anonBytes: number | null; fileBytes: number | null;
}
export function parseDockerStats(jsonLines: string[]): ContainerMemory[];
export function readCgroupMemory(pid: number, cgroupPath: string): { anon: number; file: number } | null;
export function formatMemoryReport(rows: ContainerMemory[], extras: Record<string, unknown>): string;
```

**5.5 Env novo**: `LOG_LEVEL` em `apps/{api,web,worker}/src/lib/env.ts`:
`z.enum(['debug','info','warning','error']).default('info')`.

## 6. Configuration

| Var | Default | Onde | Efeito |
|---|---|---|---|
| `API_MEM_LIMIT` | `512m` | compose `api` | `mem_limit`/`memswap_limit` |
| `WEB_MEM_LIMIT` | `1024m` | compose `web` | idem |
| `WORKER_MEM_LIMIT` | `512m` | compose `worker` | idem |
| `MIGRATE_MEM_LIMIT` | `384m` | compose `migrate` | idem |
| `GEOIP_MEM_LIMIT` | `128m` | compose `geoip-downloader` | idem |
| `LOG_LEVEL` | `info` | 3 apps + `turbo.json` + `.env.example` | nível mínimo dos loggers `urlfy` e `drizzle-orm` |
| `ANALYTICS_INFLIGHT_LIMIT` | `64` (constante TS, não env) | `apps/web/src/app/r/[code]/route.ts` | teto de promises |

## 7. Final gate

- [ ] Nenhum passo altera schema, migração ou contrato gerado.
- [ ] Toda referência `path:line` deste plano foi conferida no código atual.
- [ ] Cada requisito R1–R12 tem pelo menos um passo que o implementa e um que o prova.
- [ ] Cada linha do Review Focus tem teste nomeado em §15.
- [ ] Ordem executa com o sistema em produção em cada checkpoint (nada quebra entre tasks).
- [ ] Nenhuma decisão `default — vetoable` escondida: todas em §3.

## 8. Validate with plan-validator

Rodar a skill `plan-validator` sobre este arquivo e corrigir o que ela apontar antes de começar
a Task 1. Em especial: confirmar que `scripts/run-lint-pipeline.ts` aceita o novo step sem
quebrar `contracts:check`, e que `scripts/lib/deployment-env-contract.ts` não exige campos
novos no compose.

## 9. Security & Privacy

- O diagnóstico imprime apenas nomes de container, números e nomes de configuração; **nunca**
  `DATABASE_URL`/`REDIS_URL` completos (mascarar host/porta, omitir credenciais) e nunca
  payload de stream.
- O console sink herda `redactByField(getConsoleSink(), {fieldPatterns: URLFY_REDACT_PATTERNS})`
  (`packages/telemetry/src/init.ts:597-603`): senha, token, cookie, e-mail e IP continuam
  redigidos também fora de desenvolvimento.
- `boundedDispatch` reduz a retenção de `NextRequest` (que carrega headers e IP), o que é ganho
  de privacidade sob overload.
- Novos contêineres sem limite falham no lint — barreira contra regressão de disponibilidade.

## 10. Observability

- Antes: produção sem log (`init.ts:608-616`) e sem métrica de memória.
- Depois: log JSON em stdout em todos os ambientes; gauges `process.memory.*` a cada 60 s
  (intervalo de export já configurado em `init.ts:341-343`); contador de descarte de analytics;
  `/api/health/detailed` continua expondo `memory.{used,total,rss}` em MB
  (`apps/api/src/server/modules/internal/health.controller.ts:176-180`) como caminho sem OTel.
- Runbook (§16) define o que olhar: `docker stats`, `diagnose:memory`, log de linha de base.

## 11. Performance

- `mem_limit` não reserva memória: só age no teto (container em repouso não muda).
- Dispatcher: um contador e um `finally` por promise — custo desprezível frente a hash + Redis.
- Gauges: callback de leitura síncrona de `process.memoryUsage()` a cada 60 s.
- `SSCAN` em lotes de 500 pode fazer mais round-trips que um `SMEMBERS`, mas elimina picos de
  memória no worker; o caminho não é quente.
- Nenhuma mudança no tempo de redirect esperado (P50 < 30 ms, PRD §4.1).

## 12. Failure Modes & Resilience

| Falha | Comportamento esperado depois do plano |
|---|---|
| Container estoura o teto | OOMKill do container, `restart: unless-stopped` sobe de novo; host fica de pé |
| Collector OTel fora | Log continua em stdout; exportador descarta em lote (fila 2048) |
| Redis fora | `fireAndForget` rejeita rápido (`enableOfflineQueue:false`), contador sobe, log rate-limited |
| MMDB ausente/corrompido | `lookupGeoIP` devolve `null`, uma linha de log por 5 min, sem reler 60 MB por clique |
| Release de lock falha | token removido do `Map` no `finally` |
| Worker reinicia | um único loop de GC por grupo; `restartCount` zera após 60 s saudáveis |

## 13. Migration & Rollout

1. Deploy do commit da Task 3 (só validador) — invisível em runtime.
2. Deploy do commit da Task 4 (log) — aumenta volume de log; conferir `docker logs api | head`.
3. Deploy do commit da Task 2 (limites) **depois** de medir (Task 1) — se um container
   reiniciar, subir o limite daquele serviço via env no Dokploy, sem novo deploy.
4. Tasks 5–10 são código, sem migração: entram nos deploys seguintes.
5. Passos operacionais (não automatizáveis): `redis-cli CONFIG SET maxmemory 768mb` +
   `maxmemory-policy allkeys-lru` no template do Dokploy; revisar `shared_buffers` do Postgres;
   `docker builder prune` (ou build fora da VPS).

## 14. Implementation Steps

### Task 1 — Ferramenta de diagnóstico read-only

**Files:** `scripts/diagnose-memory.ts` (novo), `scripts/lib/memory-diagnostics.ts` (novo),
`package.json` (script `diagnose:memory`).

**Deliverable:** `bun run diagnose:memory [--json]` imprime, por container do projeto Compose,
memória usada, teto, % do teto e a separação anon/file lida do cgroup; e, à parte, Redis
(`used_memory`, `maxmemory`, `XLEN`/`XPENDING` por stream) e Postgres (`shared_buffers`,
`max_connections`, `work_mem`).

- [ ] Escrever `scripts/lib/memory-diagnostics.ts` com `parseDockerStats`, `readCgroupMemory`,
      `formatMemoryReport` (contratos em §5.4). `readCgroupMemory` lê
      `/proc/<pid>/cgroup` para achar o caminho do cgroup e depois `memory.current`,
      `memory.stat` (`anon`, `file`); retorna `null` quando o arquivo não existe (host não-Linux
      ou cgroup v1 sem `memory.stat`).
- [ ] Escrever `scripts/diagnose-memory.ts`: descobre containers com
      `docker ps --filter label=com.docker.compose.project=<projeto> --format '{{json .}}'`
      (projeto default = `urlfy`, override `--project`), pega `MemUsage` com
      `docker stats --no-stream --format '{{json .}}'`, o PID com
      `docker inspect -f '{{.State.Pid}}'`, e imprime a tabela. Redis via cliente do repo
      (`@urlfy/cache`) usando `REDIS_URL`; Postgres via `@urlfy/data` com `SELECT name, setting
      FROM pg_settings WHERE name IN ('shared_buffers','work_mem','max_connections')`.
      Mascarar host de URL em qualquer saída.
- [ ] Adicionar `"diagnose:memory": "bun run scripts/diagnose-memory.ts"` em `package.json`
      (junto de `validate:catalog`, :71).
- [ ] Rodar `bun run diagnose:memory` na máquina local e confirmar que imprime tabela sem
      erro quando não há containers do projeto (saída vazia + aviso).
- [ ] Rodar na VPS e anexar a saída ao relatório de investigação como evidência de baseline.
- [ ] Commit `feat(scripts): add read-only memory diagnostics`.

### Task 2 — Teto de memória no compose de produção

**Files:** `docker/docker-compose.prod.yml`, `.env.example`.

**Deliverable:** todo serviço de longa duração com `mem_limit` e `memswap_limit` iguais, via
interpolação com default; `migrate` incluído (é one-shot, mas pode explodir em backfill).

- [ ] Em `api` (bloco de `:52-129`, logo após `init: true`), adicionar:
      `mem_limit: ${API_MEM_LIMIT:-512m}` e `memswap_limit: ${API_MEM_LIMIT:-512m}`.
- [ ] Repetir em `web` (`:132-199`, `${WEB_MEM_LIMIT:-1024m}`), `worker` (`:202-248`,
      `${WORKER_MEM_LIMIT:-512m}`), `migrate` (`:30-49`, `${MIGRATE_MEM_LIMIT:-384m}`),
      `geoip-downloader` (`:251-266`, `${GEOIP_MEM_LIMIT:-128m}`).
- [ ] Documentar os cinco overrides em `.env.example`, em bloco próprio
      `# MEMORY LIMITS (Docker Compose)` após a seção de GeoIP, explicando que valores são
      teto e que aumentar exige `docker compose up -d` (não é hot-reload).
- [ ] Validar sintaxe: `docker compose -f docker/docker-compose.prod.yml config --quiet`
      (precisa das variáveis de env; usar `.env` local ou `--env-file .env.example`).
- [ ] Commit `feat(docker): cap per-service memory in production compose`.

### Task 3 — Validador que impede serviço sem limite

**Files:** `scripts/validate-compose-memory-limits.ts` (novo), `scripts/run-lint-pipeline.ts`,
`package.json`.

**Deliverable:** `bun run validate:compose-memory` sai 1 se qualquer serviço do compose não
tiver `mem_limit` e `memswap_limit` iguais; o pipeline de lint o executa.

- [ ] Escrever o validador: ler `docker/docker-compose.prod.yml` e obter o objeto de serviços com
      `Bun.YAML.parse` quando disponível (Bun 1.4.x expõe `Bun.YAML`; confirmar com
      `typeof Bun.YAML === 'object'`), caindo para varredura por indentação de 2 espaços sob
      `services:` caso o runtime não tenha. Para cada serviço exigir `mem_limit` e
      `memswap_limit` presentes e com o mesmo valor string (a interpolação `${X:-512m}` é
      comparada como texto). Serviços com `restart: 'no'` (o `migrate`) continuam obrigados.
      Emitir `error: <serviço>: missing mem_limit` / `memswap_limit must equal mem_limit`.
- [ ] Copiar o formato de saída de `scripts/validate-deployment-env-contract.ts` (relatório +
      `process.exit(1)` quando há erro).
- [ ] Adicionar `"validate:compose-memory": "bun run scripts/validate-compose-memory-limits.ts"`
      em `package.json`.
- [ ] Inserir o step em `scripts/run-lint-pipeline.ts` (`lintSteps`, :3-10) imediatamente após
      `scripts/validate-deployment-env-contract.ts`.
- [ ] Provar o vermelho: remover temporariamente `mem_limit` do `worker`, rodar
      `bun run validate:compose-memory`, confirmar exit 1 e a mensagem citando `worker`;
      restaurar.
- [ ] Rodar `bun run lint` completo e confirmar verde. O job `quality` de
      `.github/workflows/ci.yml` já executa `bun run lint`, então o validador entra no CI sem
      alteração de workflow.
- [ ] Commit `feat(scripts): fail lint when a compose service has no memory cap`.

### Task 4 — Log de produção sempre ativo + `LOG_LEVEL`

**Files:** `packages/telemetry/src/init.ts`, `packages/telemetry/src/__tests__/logging-sinks.test.ts`
(novo), `apps/api/src/lib/env.ts`, `apps/web/src/lib/env.ts`, `apps/worker/src/lib/env.ts`,
`apps/worker/tests/unit/env.test.ts`, `.env.example`, `turbo.json`,
`docker/docker-compose.prod.yml`.

**Deliverable:** com `TELEMETRY_ENABLED=false`, produção instala sink de console (JSON,
redigido) e loga em `LOG_LEVEL`.

- [ ] Escrever teste que, num processo com `NODE_ENV=production` e `TELEMETRY_ENABLED=false`,
      chama `configureLogging()` e afirma com `getConfig()` (exportado por `@logtape/logtape`)
      que o sink `console` está registrado e que o logger `['urlfy']` tem `lowestLevel` igual a
      `LOG_LEVEL`; usar `resetSync()`/`disposeSync()` entre casos. Rodar e ver falhar (hoje não
      há sink nenhum — `init.ts:608-616`).
- [ ] Em `configureLogging()`, construir `sinks.console` sempre (remover o `if (isDev)` de
      `:597-603`, mantendo `redactByField` + `URLFY_REDACT_PATTERNS`), usando
      `getJsonLinesFormatter()` quando `NODE_ENV === 'production'` e o formatador padrão em
      desenvolvimento; **remover** o early-return de `:608-616` e manter o bootstrap `warn`
      apenas quando nenhum sink existir por outro motivo.
- [ ] Trocar os níveis fixos de `:618-643` por `lowestLevel: logLevel` para `['urlfy']` e para
      `['drizzle-orm']` (este com `max('warning', logLevel)`), lendo `LOG_LEVEL` de
      `process.env` com default `'info'` e validação por lista fechada.
- [ ] Adicionar `LOG_LEVEL: z.enum(['debug','info','warning','error']).default('info')` nos três
      `env.ts` (bloco de telemetria, `:25-43`) e estender `apps/worker/tests/unit/env.test.ts`
      com default e valor inválido.
- [ ] Adicionar `LOG_LEVEL` em `turbo.json` (`start.env` :10-48 e `dev.env` :53-91) e em
      `.env.example` (seção de observabilidade).
- [ ] Adicionar `LOG_LEVEL=${LOG_LEVEL:-info}` nos envs de api (`:60-108`), web (`:144-181`) e
      worker (`:210-230`).
- [ ] Rodar `bun test packages/telemetry` e `bun run test:unit`; confirmar verde.
- [ ] Commit `fix(telemetry): always install a redacted console sink`.

### Task 5 — Gauges de memória do processo

**Files:** `packages/telemetry/src/metrics.ts`, `packages/telemetry/src/index.ts`,
`packages/telemetry/src/__tests__/memory-metrics.test.ts` (novo).

**Deliverable:** `readMemorySnapshot()` puro e quatro gauges observáveis registrados no meter
existente, exportados pelo barrel.

- [ ] Escrever teste de `readMemorySnapshot()`: retorna quatro números finitos, `rssBytes > 0`,
      `heapUsedBytes <= heapTotalBytes`.
- [ ] Implementar `readMemorySnapshot()` com **uma** chamada a `process.memoryUsage()`
      (mapeando `rss`, `heapUsed`, `heapTotal`, `external`).
- [ ] Criar os quatro gauges seguindo o padrão de `cacheHitRate` (`metrics.ts:186-197`):
      `meter.createObservableGauge(name, {description, unit: 'By'})` + `addCallback` que chama
      `result.observe(v, {})`.
- [ ] Exportar `readMemorySnapshot` e os quatro gauges em `packages/telemetry/src/index.ts`
      (bloco de métricas, `:25-42`).
- [ ] Rodar `bun test packages/telemetry` e `bun run type-check`.
- [ ] Commit `feat(telemetry): expose process memory gauges`.

### Task 6 — Teto de concorrência no fire-and-forget do redirect

**Files:** `packages/telemetry/src/fire-and-forget.ts`, `packages/telemetry/src/index.ts`,
`packages/telemetry/src/__tests__/fire-and-forget.test.ts` (novo),
`packages/telemetry/src/metrics.ts`, `apps/web/src/app/r/[code]/route.ts`.

**Deliverable:** no máximo 64 promises de analytics em voo por processo; excedente descartado,
contado em `redirect.analytics.dropped{reason="inflight_limit"}` e logado no máximo 1×/10 s.

- [ ] Escrever teste de `createBoundedDispatcher`: N chamadas concorrentes com
      `maxInFlight: 2` → `stats().inFlight` nunca passa de 2; `dropped` conta o excedente;
      `fn` rejeitando não vaza `inFlight`.
- [ ] Implementar `createBoundedDispatcher` (§5.1) preservando `fireAndForget` atual.
- [ ] Adicionar o contador `analyticsDropped` em `metrics.ts` (com atributo `reason`) e exportá-lo
      no barrel.
- [ ] Em `apps/web/src/app/r/[code]/route.ts`, criar um dispatcher de módulo
      `const analyticsDispatch = createBoundedDispatcher({ name: 'redirect-analytics',
      maxInFlight: 64, onDrop: () => analyticsDropped.add(1, { reason: 'inflight_limit' }) })`
      e substituir o `fireAndForget('analytics-emit', ...)` de `:189-209` (chamada em `:305`) e o
      de `:269-271` (`rps-metrics`) por `analyticsDispatch.dispatch(...)` — usar `maxInFlight`
      próprio para o `rps-metrics` se o executor julgar necessário, documentando no commit.
- [ ] Rodar `bun test packages/telemetry`, `bun run type-check`, `bun run test:unit`.
- [ ] Commit `fix(web): bound in-flight analytics promises on the redirect path`.

### Task 7 — GeoIP: falha memoizada e volume só onde é usado

**Files:** `packages/geoip/src/index.ts`, `packages/geoip/src/__tests__/geoip.test.ts`,
`docker/docker-compose.prod.yml`, `apps/api/tests/unit/geoip.test.ts` (só se necessário).

**Deliverable:** abrir o MMDB com caminho inválido não relê o arquivo por 5 min; api e worker
não montam mais `geoip_data`.

- [ ] Escrever teste: com `GEOIP_DB_PATH` apontando para arquivo inexistente, duas chamadas
      seguidas de `lookupGeoIP` resultam em **uma** tentativa de abertura (espionar `Reader.open`
      ou contar leituras); rodar e ver falhar.
- [ ] Em `packages/geoip/src/index.ts:37-47`, guardar `openFailedAt` e retornar `null` sem tentar
      de novo por `GEOIP_OPEN_RETRY_MS = 300_000`, logando uma vez por janela.
- [ ] Remover o bloco `volumes: - geoip_data:/app/geoip:ro` de `api` (`:110`) e de `worker`
      (`:232`), mantendo em `web` (`:183`); manter `GEOIP_DB_PATH` nos três (a leitura é lazy e
      `apps/api/src/server/lib/geoip.ts` / `apps/worker/src/server/lib/geoip.ts` só reexportam).
- [ ] Rodar `bun test apps/api/tests/unit/geoip.test.ts packages/geoip` e confirmar que a
      asserção `toContain('geoip_data:/app/geoip:ro')` (`:154-155`) segue verde porque `web`
      mantém o mount.
- [ ] Rodar `docker compose -f docker/docker-compose.prod.yml config --quiet`.
- [ ] Commit `fix(geoip): memoize open failures and mount the MMDB only in web`.

### Task 8 — Vazamento de `heldLockTokens`

**Files:** `packages/cache/src/distributed-lock.ts`,
`packages/cache/src/__tests__/distributed-lock.test.ts` (existente, estender).

**Deliverable:** token sempre removido do `Map`, mesmo quando o `EVAL` de release falha.

- [ ] Escrever teste: adquirir lock com mock cujo `EVAL` lança; após `releaseLock`, o `Map`
      interno não contém a chave (expor `__getHeldLockCount()` para teste, ou inspecionar via
      helper existente).
- [ ] Em `distributed-lock.ts:118-128`, envolver o `EVAL` em `try { ... } finally {
      heldLockTokens.delete(key); }`.
- [ ] Rodar `bun test packages/cache`.
- [ ] Commit `fix(cache): always clear held lock tokens on release`.

### Task 9 — Worker: um loop de GC por grupo e restart saudável

**Files:** `apps/worker/src/server/lib/worker-base.ts`, `apps/worker/src/index.ts`,
`apps/worker/src/server/lib/__tests__/worker-base.test.ts`.

**Deliverable:** `run()` não deixa `running` preso em `true`; `runGarbageCollector` de uma
geração antiga encerra; `restartCount` zera após 60 s sem crash.

- [ ] Escrever teste: `run()` cujo `initialize()` sempre lança → após `stop()`, `running` é
      `false`; e um teste de geração: iniciar GC, `stop()`, `run()` de novo, avançar timers e
      afirmar que só uma chamada de `autoClaim` ocorre por intervalo.
- [ ] Em `worker-base.ts`, adicionar `private runGeneration = 0`; `run()` incrementa e passa a
      geração para `runGarbageCollector(gen)`; envolver o corpo de `run()` em `try/finally` que
      seta `this.running = false`; `stop()` incrementa `runGeneration`; o loop de GC compara
      `gen !== this.runGeneration` além de `running`/`gcRunning` (`:388`).
- [ ] Em `apps/worker/src/index.ts:119-159`, registrar `startedAt` no início de cada tentativa e,
      no `catch`, zerar `restartCount` quando `Date.now() - startedAt > 60_000` antes de
      incrementar.
- [ ] Rodar `bun test apps/worker` e `bun run type-check`.
- [ ] Commit `fix(worker): stop duplicate GC loops and reset restart budget`.

### Task 10 — Cache de analytics: chave estável e invalidação em lotes

**Files:** `apps/api/src/server/modules/analytics/analytics.service.ts`,
`apps/worker/src/workers/analytics-click.worker.ts`,
`apps/api/src/server/modules/analytics/analytics.helpers.ts` (se o helper precisar do bucket),
`apps/api/tests/unit/analytics-cache.test.ts` (existente, estender) e
`apps/worker/tests/unit/analytics-click-idempotency.test.ts` (existente, só se a invalidação
mudar a transação).

**Deliverable:** `to` arredondado ao minuto nas três chamadas de cache e invalidação por
`SSCAN`/`DEL` em lotes de 500.

- [ ] Escrever teste em `apps/api/tests/unit/analytics-cache.test.ts`: duas requisições de
      timeseries no mesmo minuto produzem a **mesma** chave (hoje divergem por
      `new Date().toISOString()` em `analytics.service.ts:147-152`).
- [ ] Adicionar `bucketToMinute(date = new Date()): string` (ISO com segundos `00.000Z`) e usar
      em `analytics.service.ts:147-152`, `:257-262`, `:354-359`.
- [ ] Escrever teste do worker: `invalidateAnalyticsCache` com 1 200 chaves faz 3 `SSCAN` e
      `DEL` em lotes, nunca um `SMEMBERS` do set inteiro.
- [ ] Em `analytics-click.worker.ts:533-561`, trocar `SMEMBERS` por laço `SSCAN trackingKey
      <cursor> COUNT 500`, acumulando até 500 chaves e chamando `redis.del(...batch)`
      (+ `trackingKey` no fim), com laço limitado a `MAX_INVALIDATION_BATCHES = 20` e log de
      aviso quando estourar.
- [ ] Rodar `bun test apps/api apps/worker` e `bun run test:integration`.
- [ ] Commit `fix(analytics): stabilize cache keys and chunk invalidation`.

### Task 11 — Documentação operacional

**Files:** `docs/operations/memory-runbook.md` (novo), `docs/operations/dokploy-topology.md`,
`AGENTS.md`, `docs/reports/2026-12-08-memory-investigation.md` (novo, o relatório).

- [ ] Criar o relatório em `docs/reports/2026-12-08-memory-investigation.md` com as 5 seções
      produzidas na investigação (causa raiz, evidências, reprodução, impactos, caminhos).
- [ ] Criar `docs/operations/memory-runbook.md`: como rodar `bun run diagnose:memory`, tabela de
      limites e overrides, como interpretar anon vs file, procedimento em OOMKill, `CONFIG SET
      maxmemory`/`maxmemory-policy` no Redis do Dokploy, `shared_buffers`/`max_connections` do
      Postgres, `docker builder prune`, e limiares de alerta sugeridos (70% do `mem_limit` por
      30 min).
- [ ] Em `docs/operations/dokploy-topology.md`, adicionar logo após o título uma seção
      "Estado atual" dizendo que produção roda `docker/docker-compose.prod.yml` como serviço
      Compose (build no host) e que o restante do documento descreve o alvo GHCR/Swarm, ainda
      não ativo.
- [ ] Em `AGENTS.md` §10, corrigir a linha "Production deploys prebuilt GHCR images..." para
      apontar o compose como estado atual e o GHCR como alvo; citar o runbook no §6.
- [ ] Commit `docs: add memory runbook and correct deploy topology`.

### Task 12 — Verificação final e deploy

**Files:** nenhum (execução).

- [ ] `bun run lint` — inclui `validate:compose-memory` e `contracts:check`.
- [ ] `bun run type-check`.
- [ ] `bun run test:unit` e `bun run test:integration`.
- [ ] Build de produção do compose (`docker compose -f docker/docker-compose.prod.yml build`) e
      `up -d` no ambiente de staging, se existir.
- [ ] Após 24 h ociosas: `bun run diagnose:memory` deve mostrar todo container abaixo do teto e
      file cache identificado; `docker logs <api> --tail 20` deve mostrar JSON.
- [ ] Registrar no runbook os números medidos e ajustar os defaults se algum serviço passou de
      70% do teto.

## 15. Testing Strategy

- Unitários: `bun test packages/telemetry packages/geoip packages/cache` e
  `bun test apps/api apps/worker` (os pacotes já têm `__tests__/`).
- Integração: `bun run test:integration` (Postgres/Redis reais; `USE_REAL_REDIS=true` no CI).
- Gates de configuração: `bun run validate:compose-memory`, `bun run lint`,
  `docker compose config --quiet`.
- Regressões que o plano introduz, uma por linha do Review Focus:
  - `packages/telemetry/src/__tests__/logging-sinks.test.ts` → produção nunca fica sem sink e o
    nível segue `LOG_LEVEL` (volume de log sob controle).
  - `scripts/validate-compose-memory-limits.ts` executado no pipeline → serviço sem teto falha
    (o vermelho é provado manualmente na Task 3, sem teste automatizado).
  - `apps/worker/src/server/lib/__tests__/worker-base.test.ts` → restart não duplica loops.
  - `packages/telemetry/src/__tests__/fire-and-forget.test.ts` → descarte é contado, não silencioso.
  - `packages/geoip/src/__tests__/geoip.test.ts` → MMDB ausente devolve `null`, sem reler.
  - `apps/api/tests/unit/analytics-cache.test.ts` → chave estável por minuto.
  - Verificação operacional (não teste): `docker inspect -f '{{.RestartCount}}'` em §17 confirma
    que nenhum limite causou OOMKill.
- Nada de teste de carga novo; `k6/redirect-hot-path.js` continua sendo o gate de latência se a
  Task 6 for executada com mudanças no caminho quente.

## 16. Risks

| Risco | Prob. | Impacto | Mitigação |
|---|---|---|---|
| Limite apertado causa OOMKill em loop | média | alto (redirect fora) | medir antes (T1), defaults com folga, override por env sem rebuild |
| `web` com 1 GB não cabe picos do Next | média | alto | começar em 1 GB e monitorar 24 h; subir `WEB_MEM_LIMIT` |
| Log em produção enche disco | baixa | médio | rotação 100m×5 já existe; `LOG_LEVEL` |
| Descarte de analytics subestima cliques | média | médio | métrica `redirect.analytics.dropped` + teste do dispatcher |
| Bucket de minuto muda números do dashboard | média | baixo | TTL de 300 s já aceita defasagem; teste de chave estável |
| Validador com falso verde (YAML aninhado) | baixa | médio | teste de vermelho manual na Task 3 |
| Doc de topologia já divergente confunde operação | alta | baixo | Task 11 corrige o cabeçalho |

## 17. Acceptance Criteria

- [ ] `docker stats` na VPS, 24 h ociosas, mostra api/web/worker/migrate/geoip abaixo do teto e
      nenhum container reiniciado por OOM (`docker inspect -f '{{.RestartCount}}'`).
- [ ] `docker logs <api> --tail 5` mostra linhas JSON de `urlfy` com `TELEMETRY_ENABLED=false`.
- [ ] `LOG_LEVEL=debug` no env de um serviço faz o nível descer sem rebuild.
- [ ] Com telemetria ligada, `process.memory.rss` aparece no collector.
- [ ] `bun run validate:compose-memory` falha ao remover um `mem_limit` e passa no estado normal.
- [ ] `bun run lint`, `bun run type-check`, `bun run test:unit`, `bun run test:integration`
      verdes.
- [ ] `bun run diagnose:memory` explica o baseline com anon vs file separados.
- [ ] `docs/operations/memory-runbook.md` existe e cobre Redis/Postgres/build cache.
- [ ] Nenhuma migração, contrato gerado ou `openapi-spec.json` alterado no diff.

## 18. Open Questions

1. Os 4 GB medidos eram soma de pilha ou crescimento de um serviço? Só a Task 1 responde; se
   for crescimento, o container que subir na curva indica qual vazamento atacar primeiro (a
   lista da Task 6–10 é a cobertura conhecida).
2. O template Redis do Dokploy permite `CONFIG SET`? Se for gerenciado, `maxmemory` só via
   recriação do template — fica como passo do runbook.
3. Existe staging? Se não, a Task 12 valida direto em produção com janela de observação.

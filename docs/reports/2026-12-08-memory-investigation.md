# Memory Investigation — 2026-12-08

> Scope: the self-hosted `urlfy.cc` stack running on a single VPS (~4 GB RAM) with
> near-zero traffic. Symptom: roughly 4 GB of resident memory consumed while idle, with
> no application log line explaining it.
>
> Follow-up work: `docs/plans/2026-12-08-memory-guardrails-and-diagnostics.md` (guardrails,
> diagnostics tool, log sink) and `docs/operations/memory-runbook.md` (operating procedure).

## 1. Causa raiz

Quatro mecanismos independentes, nenhum dependente de volume de tráfego:

1. **Nenhum teto de memória em nenhum serviço.** `docker/docker-compose.prod.yml` não
   declarava `mem_limit` nem `deploy.resources.limits`; cada container podia crescer até
   consumir a VPS inteira, e o kernel não tinha como escolher a vítima.
2. **Nenhum log de aplicação em produção.** `packages/telemetry/src/init.ts` instalava o
   sink de console apenas quando `NODE_ENV === 'development'`. Com `TELEMETRY_ENABLED=false`
   (o default) o conjunto de sinks ficava vazio e `configureLogging()` retornava cedo com um
   único `warn` em stderr: `docker logs` era silencioso, então nenhuma investigação posterior
   conseguia ver o que o processo fazia.
3. **Quatro fontes de crescimento sem limite no código:**
   - promises fire-and-forget do caminho quente do redirect (`apps/web/src/app/r/[code]/route.ts`)
     acumulavam `NextRequest` (headers, IP) e a promise de enfileiramento sem teto de concorrência;
   - `packages/geoip/src/index.ts` reabria o MMDB (~60 MB) a cada falha, porque só o sucesso era
     memoizado;
   - `packages/cache/src/distributed-lock.ts` removia o token do `Map` local apenas no caminho
     feliz do `EVAL`, vazando uma entrada por release que falhava;
   - `apps/worker/src/server/lib/worker-base.ts` deixava `running` preso em `true` e iniciava um
     novo loop de GC por restart, duplicando `autoClaim`/`XREADGROUP` a cada ciclo.
4. **Redis sem `maxmemory`.** Sem política de eviction, o cache cresce até o OOM do host; a
   configuração vive no template do Dokploy, fora do compose deste repositório.

A ordem causal importa: (2) escondeu (1) e (3), porque sem log não havia como atribuir o
crescimento a um container ou a um caminho de código.

## 2. Evidências

| Evidência | Onde |
| --- | --- |
| Compose sem `mem_limit` nem `deploy.resources.limits` em nenhum serviço | `docker/docker-compose.prod.yml` |
| Sink de console restrito a `isDev` e early-return quando não há sink | `packages/telemetry/src/init.ts` (`configureLogging`) |
| `fireAndForget` sem contador de concorrência | `apps/web/src/app/r/[code]/route.ts:189-209`, `:269-271` |
| Falha de `Reader.open` não memoizada | `packages/geoip/src/index.ts:37-47` |
| `heldLockTokens.delete` só depois do `EVAL` | `packages/cache/src/distributed-lock.ts:118-128` |
| `running`/`gcRunning` sem geração; `run()` sem `finally` | `apps/worker/src/server/lib/worker-base.ts:135-205`, `:375-433`, `:493-505` |
| Loop de restart sem reset de `restartCount` | `apps/worker/src/index.ts:118-159` |

O baseline numérico por container é coletado com `bun run diagnose:memory` (ver
`docs/operations/memory-runbook.md`), que separa memória anônima de file cache e mostra
`used / limit / %`.

## 3. Reprodução

1. Subir a stack de produção em um host com pouca RAM e **sem tráfego**:
   `docker compose -f docker/docker-compose.prod.yml up -d`.
2. Observar `docker stats --no-stream` por algumas horas: `api`, `web` e `worker` crescem
   monotonicamente; nenhum deles reinicia, porque não há teto.
3. `docker logs <container> --tail 20` não mostra nada da aplicação (`TELEMETRY_ENABLED=false`).
4. Forçar os caminhos de código: apontar `GEOIP_DB_PATH` para um arquivo inexistente e gerar
   cliques (reabertura do MMDB por clique); derrubar o Redis durante um release de lock
   (token vazado); reiniciar o worker repetidamente (loops de GC duplicados).
5. `bun run diagnose:memory` no host confirma qual container concentra o crescimento e se a
   memória é anônima (heap) ou file cache (I/O de arquivos grandes, ex.: MMDB).

## 4. Impactos

- **Disponibilidade**: sem teto, qualquer vazamento vira OOM do host inteiro — o redirect
  (`/r/[code]`), a API e o worker caem juntos, não apenas o serviço culpado.
- **Operação**: sem log, um incidente exige reprodução local; não há linha de base nem
  histórico para comparar.
- **Custo**: ~4 GB de uma VPS pequena ficam presos em ociosidade, impedindo qualquer outro
  serviço no mesmo host.
- **Diagnóstico**: sem métrica de memória exportada e sem separação anon/file, a conclusão
  natural ("é o Next.js") não é verificável.

## 5. Caminhos de solução

| Caminho | O que resolve | Custo / trade-off |
| --- | --- | --- |
| `mem_limit`/`memswap_limit` por serviço, com override por env | contém o dano: OOM vira reinício de um container, não do host | limite apertado demais reinicia em loop; exige medir antes |
| Validador de lint que exige o teto | impede regressão ao adicionar serviço | mais um step no pipeline |
| Sink de console sempre instalado, JSON + redaction, `LOG_LEVEL` | devolve forense via `docker logs` sem depender de collector | volume de log; mitigado por rotação `json-file` e nível |
| Gauges `process.memory.*` no OTel | série temporal de RSS/heap quando a telemetria está ligada | depende de `TELEMETRY_ENABLED=true` e collector |
| Dispatcher com teto de concorrência + contador de descarte | elimina retenção de `NextRequest` sob overload | perde evento de analytics sob carga (best-effort por design) |
| Memoizar falha do MMDB por 300 s | impede reler 60 MB por clique quando o arquivo está corrompido | recuperação atrasada em até 5 min |
| Montar `geoip_data` só em `web` | não aloca cache de página do MMDB em api/worker | qualquer uso futuro lá devolve `null` + aviso |
| `heldLockTokens` limpo em `finally` | fecha o vazamento do `Map` | nenhum |
| Geração no `run()` do worker | um loop de GC por geração; restart conta como saudável após 60 s | nenhum |
| `maxmemory` + `allkeys-lru` no Redis do Dokploy | impede o cache de comer a RAM restante | passo operacional no template, não no repo |

Implementação: `docs/plans/2026-12-08-memory-guardrails-and-diagnostics.md`, Tasks 1–11.

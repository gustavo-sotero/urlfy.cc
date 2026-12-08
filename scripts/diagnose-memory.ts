import { getRedisClient, STREAM_NAMES } from '@urlfy/cache';
import { getSqlConnection } from '@urlfy/data';

import {
  type ContainerMemory,
  extractDockerMetrics,
  formatBytes,
  formatMemoryReport,
  maskConnectionUrl,
  scrubConnectionSecrets
} from './lib/memory-diagnostics';

interface CliOptions {
  json: boolean;
  project: string;
}

interface DockerPsLine {
  ID?: string;
  Names?: string;
  Service?: string;
  Labels?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { json: false, project: 'urlfy' };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === '--json') {
      options.json = true;
      continue;
    }

    if (arg === '--project' && argv[index + 1]) {
      options.project = argv[index + 1] as string;
      index += 1;
      continue;
    }

    if (arg?.startsWith('--project=')) {
      options.project = arg.slice('--project='.length);
    }
  }

  return options;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function run(command: string[]): string {
  const result = Bun.spawnSync(command, {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 15_000
  });

  if (result.exitCode !== 0) {
    throw new Error(
      `${command.join(' ')} failed: ${result.stderr.toString().trim() || 'unknown error'}`
    );
  }

  return result.stdout.toString();
}

function collectContainers(project: string): {
  names: string[];
  serviceByContainer: Record<string, string>;
  idsByContainer: Record<string, string>;
} {
  const raw = run([
    'docker',
    'ps',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '--format',
    '{{json .}}'
  ]);

  const serviceByContainer: Record<string, string> = {};
  const idsByContainer: Record<string, string> = {};
  const names: string[] = [];

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let parsed: DockerPsLine;
    try {
      parsed = JSON.parse(trimmed) as DockerPsLine;
    } catch {
      continue;
    }

    const name = parsed.Names?.split(',')[0];
    if (!name) continue;

    names.push(name);
    if (parsed.Service) serviceByContainer[name] = parsed.Service;
    if (parsed.ID) idsByContainer[name] = parsed.ID;
  }

  return { names, serviceByContainer, idsByContainer };
}

function collectPids(names: string[]): Record<string, number> {
  const pids: Record<string, number> = {};

  for (const name of names) {
    try {
      const raw = run([
        'docker',
        'inspect',
        '-f',
        '{{.State.Pid}}',
        name
      ]).trim();
      const pid = Number.parseInt(raw, 10);
      if (Number.isInteger(pid) && pid > 0) pids[name] = pid;
    } catch {
      // A stopped container has no host PID; leave it as null.
    }
  }

  return pids;
}

async function collectRedisDiagnostics(): Promise<Record<string, unknown>> {
  const diagnostics: Record<string, unknown> = {
    url: maskConnectionUrl(process.env.REDIS_URL ?? 'redis://localhost:6379')
  };

  let redis: ReturnType<typeof getRedisClient> | null = null;

  try {
    redis = getRedisClient();

    const info = await withTimeout(
      redis.send('INFO', ['memory']) as Promise<string>,
      5_000,
      'Redis INFO timed out'
    );
    const readMetric = (key: string): string | null => {
      const match = new RegExp(`^${key}:(.*)$`, 'm').exec(info);
      return match?.[1]?.trim() ?? null;
    };

    diagnostics.usedMemory = readMetric('used_memory_human');
    const maxMemory = readMetric('maxmemory_human');
    diagnostics.maxMemory = maxMemory ?? 'unset';
    diagnostics.maxMemoryPolicy = readMetric('maxmemory_policy');

    const streams: Record<string, { length: number; pending: number }> = {};
    for (const streamName of Object.values(STREAM_NAMES)) {
      const length = Number(
        await withTimeout(
          redis.send('XLEN', [streamName]) as Promise<number>,
          5_000,
          `Redis XLEN ${streamName} timed out`
        )
      );
      let pending = 0;

      try {
        const summary = (await withTimeout(
          redis.send('XPENDING', [streamName]) as Promise<unknown[]>,
          5_000,
          `Redis XPENDING ${streamName} timed out`
        )) as unknown[];
        pending = Number(summary?.[0] ?? 0);
      } catch {
        // Streams without a consumer group have no pending entries.
      }

      streams[streamName] = { length, pending };
    }

    diagnostics.streams = streams;
  } catch (error) {
    diagnostics.error = scrubConnectionSecrets(errorMessage(error));
  }

  return diagnostics;
}

async function collectPostgresDiagnostics(): Promise<Record<string, unknown>> {
  const diagnostics: Record<string, unknown> = {
    url: maskConnectionUrl(process.env.DATABASE_URL)
  };

  try {
    const sql = getSqlConnection();
    const rows = await withTimeout(
      sql<{ name: string; setting: string }[]>`
        SELECT name, setting
        FROM pg_settings
        WHERE name IN ('shared_buffers', 'work_mem', 'max_connections')
      `,
      10_000,
      'Postgres pg_settings query timed out'
    );

    diagnostics.settings = Object.fromEntries(
      rows.map((row) => [row.name, row.setting])
    );
  } catch (error) {
    diagnostics.error = scrubConnectionSecrets(errorMessage(error));
  }

  return diagnostics;
}

function printJson(
  rows: ContainerMemory[],
  extras: Record<string, unknown>,
  warning: string | null
): void {
  console.log(
    JSON.stringify(
      {
        containers: rows,
        support: {
          redis: extras.redis,
          postgres: extras.postgres
        },
        ...(warning ? { warning } : {})
      },
      null,
      2
    )
  );
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  let rows: ContainerMemory[] = [];
  let containerWarning: string | null = null;

  try {
    const containers = collectContainers(options.project);

    if (containers.names.length === 0) {
      containerWarning = `No running containers found for Compose project "${options.project}".`;
    } else {
      const stats = run([
        'docker',
        'stats',
        '--no-stream',
        '--format',
        '{{json .}}',
        ...containers.names
      ]);

      rows = extractDockerMetrics(
        stats.split('\n'),
        collectPids(containers.names)
      ).map((row) => ({
        ...row,
        service: containers.serviceByContainer[row.name] ?? row.service
      }));
    }
  } catch (error) {
    containerWarning = scrubConnectionSecrets(errorMessage(error));
  }

  const [redis, postgres] = await Promise.all([
    collectRedisDiagnostics(),
    collectPostgresDiagnostics()
  ]);

  const extras: Record<string, unknown> = {
    redis: redis.url,
    postgres: postgres.url
  };

  const redisDetails: Record<string, unknown> = { ...redis };
  delete redisDetails.url;
  const postgresDetails: Record<string, unknown> = { ...postgres };
  delete postgresDetails.url;

  if (options.json) {
    printJson(
      rows,
      { redis: redisDetails, postgres: postgresDetails },
      containerWarning
    );
    return;
  }

  if (containerWarning) {
    console.warn(`warning: ${containerWarning}`);
  }

  console.log(formatMemoryReport(rows, extras));
  console.log('');
  console.log('Redis:');
  console.log(
    `  ${JSON.stringify(redisDetails, null, 2).split('\n').join('\n  ')}`
  );
  console.log('');
  console.log('Postgres:');
  console.log(
    `  ${JSON.stringify(postgresDetails, null, 2).split('\n').join('\n  ')}`
  );

  const totalLimit = rows.reduce((sum, row) => sum + (row.limitBytes ?? 0), 0);
  const totalUsage = rows.reduce((sum, row) => sum + row.usageBytes, 0);

  if (rows.length > 0) {
    console.log('');
    console.log(
      `Total: ${formatBytes(totalUsage)} used${
        totalLimit > 0 ? ` of ${formatBytes(totalLimit)} configured cap` : ''
      }`
    );
  }
}

await main();
// Redis/Postgres clients keep reconnect handles open; the CLI is one-shot.
process.exit(0);

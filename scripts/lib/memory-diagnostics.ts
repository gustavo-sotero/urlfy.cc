import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BYTE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  tb: 1024 ** 4,
  tib: 1024 ** 4
};

export interface ContainerMemory {
  name: string;
  service: string;
  usageBytes: number;
  limitBytes: number | null;
  percent: number | null;
  anonBytes: number | null;
  fileBytes: number | null;
}

export interface DockerStatsLine {
  Name?: string;
  Service?: string;
  MemUsage?: string;
  MemPerc?: string;
  Labels?: string;
}

export function parseHumanBytes(
  value: string | undefined | null
): number | null {
  if (!value) return null;

  const match = /^\s*([\d.,]+)\s*([a-zA-Z]+)?\s*$/.exec(value);
  if (!match) return null;

  const amount = Number(match[1]?.replace(',', '.'));
  if (!Number.isFinite(amount)) return null;

  const unit = (match[2] ?? 'b').toLowerCase();
  const multiplier = BYTE_UNITS[unit];
  if (multiplier === undefined) return null;

  return Math.round(amount * multiplier);
}

function deriveService(name: string): string {
  const withoutProject = name.replace(/^urlfy[-_]/, '');
  return withoutProject.replace(/[-_]\d+$/, '');
}

/**
 * Parses `docker stats --no-stream --format '{{json .}}'` output lines into
 * container memory rows. `serviceByContainer` lets the caller pass the
 * `com.docker.compose.service` label collected from `docker ps`.
 */
export function parseDockerStats(
  jsonLines: string[],
  serviceByContainer: Record<string, string> = {}
): ContainerMemory[] {
  const rows: ContainerMemory[] = [];

  for (const line of jsonLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let parsed: DockerStatsLine;
    try {
      parsed = JSON.parse(trimmed) as DockerStatsLine;
    } catch {
      continue;
    }

    const name = parsed.Name ?? parsed.Service;
    if (!name) continue;

    const [usagePart, limitPart] = (parsed.MemUsage ?? '').split('/');
    const usageBytes = parseHumanBytes(usagePart) ?? 0;
    const limitBytes = parseHumanBytes(limitPart);
    const parsedPercent = Number.parseFloat(
      (parsed.MemPerc ?? '').replace('%', '')
    );

    rows.push({
      name,
      service:
        serviceByContainer[name] ?? parsed.Service ?? deriveService(name),
      usageBytes,
      limitBytes,
      percent: Number.isFinite(parsedPercent)
        ? parsedPercent
        : limitBytes
          ? Math.round((usageBytes / limitBytes) * 10_000) / 100
          : null,
      anonBytes: null,
      fileBytes: null
    });
  }

  return rows.sort((a, b) => b.usageBytes - a.usageBytes);
}

function readCgroupV2Path(pid: number): string | null {
  const path = `/proc/${pid}/cgroup`;
  if (!existsSync(path)) return null;

  try {
    const content = readFileSync(path, 'utf8');
    const currentLine = content
      .split('\n')
      .find((line) => line.startsWith('0::'));
    if (!currentLine) return null;

    return currentLine.slice('0::'.length).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Reads the anonymized (anon) and page-cache (file) split for a container PID.
 * Returns `null` when the host is not Linux, the process is gone, or the
 * cgroup does not expose cgroup v2 `memory.stat` (cgroup v1 hosts).
 */
export function readCgroupMemory(
  pid: number,
  cgroupPath = '/sys/fs/cgroup'
): { anon: number; file: number } | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;

  const relativeCgroup = readCgroupV2Path(pid);
  if (!relativeCgroup) return null;

  const statPath = join(cgroupPath, relativeCgroup, 'memory.stat');
  if (!existsSync(statPath)) return null;

  try {
    const content = readFileSync(statPath, 'utf8');
    let anon: number | null = null;
    let file: number | null = null;

    for (const line of content.split('\n')) {
      const [key, rawValue] = line.trim().split(' ');
      if (!key || rawValue === undefined) continue;

      if (key === 'anon') anon = Number(rawValue);
      if (key === 'file') file = Number(rawValue);
    }

    if (anon === null || file === null) return null;

    return { anon, file };
  } catch {
    return null;
  }
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return 'n/a';
  if (bytes < 1024) return `${bytes} B`;

  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value.padEnd(width, ' ');
}

function padStart(value: string, width: number): string {
  return value.length >= width ? value : value.padStart(width, ' ');
}

export function formatMemoryReport(
  rows: ContainerMemory[],
  extras: Record<string, unknown> = {}
): string {
  const lines: string[] = [];

  if (rows.length === 0) {
    lines.push('No containers found for this Compose project.');
  } else {
    const header = [
      pad('CONTAINER', 28),
      pad('SERVICE', 20),
      padStart('USAGE', 10),
      padStart('LIMIT', 10),
      padStart('USE%', 7),
      padStart('ANON', 10),
      padStart('FILE', 10)
    ].join('  ');

    lines.push(header);
    lines.push('-'.repeat(header.length));

    for (const row of rows) {
      lines.push(
        [
          pad(row.name, 28),
          pad(row.service, 20),
          padStart(formatBytes(row.usageBytes), 10),
          padStart(formatBytes(row.limitBytes), 10),
          padStart(
            row.percent === null ? 'n/a' : `${row.percent.toFixed(1)}%`,
            7
          ),
          padStart(formatBytes(row.anonBytes), 10),
          padStart(formatBytes(row.fileBytes), 10)
        ].join('  ')
      );
    }
  }

  const extraEntries = Object.entries(extras);
  if (extraEntries.length > 0) {
    lines.push('');
    lines.push('Support services:');
    for (const [name, value] of extraEntries) {
      lines.push(`  ${name}: ${formatExtraValue(value)}`);
    }
  }

  return lines.join('\n');
}

function formatExtraValue(value: unknown): string {
  if (value === null || value === undefined) return 'n/a';
  if (typeof value === 'string' || typeof value === 'number')
    return String(value);
  return JSON.stringify(value);
}

/**
 * Masks credentials and host/port in a connection URL so diagnostics never
 * print secrets. `redis://user:pass@host:6379/0` becomes `redis://host:***`.
 */
export function maskConnectionUrl(url: string | undefined): string {
  if (!url) return 'n/a';

  try {
    const parsed = new URL(url);
    const host = parsed.hostname || 'host';
    const port = parsed.port ? `:${parsed.port}` : '';
    const hasCredentials = Boolean(parsed.username || parsed.password);
    return `${parsed.protocol}//${hasCredentials ? '***@' : ''}${host}${port}`;
  } catch {
    return '***';
  }
}

/**
 * Masks credentials embedded in an arbitrary message (connection errors often
 * echo the DSN). `connect failed for redis://user:pass@host:6379` becomes
 * `connect failed for redis://***@host:6379`.
 */
export function scrubConnectionSecrets(message: string): string {
  return message.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi, '$1***@');
}

export function extractDockerMetrics(
  jsonLines: string[],
  pidsByContainer: Record<string, number>,
  cgroupPath?: string
): ContainerMemory[] {
  const rows = parseDockerStats(jsonLines);

  return rows.map((row) => {
    const pid = pidsByContainer[row.name];
    const cgroup = pid ? readCgroupMemory(pid, cgroupPath) : null;

    return {
      ...row,
      anonBytes: cgroup?.anon ?? null,
      fileBytes: cgroup?.file ?? null
    };
  });
}

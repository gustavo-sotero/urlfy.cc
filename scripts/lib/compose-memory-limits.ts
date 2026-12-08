export interface ComposeServiceLimits {
  service: string;
  memLimit: string | null;
  memswapLimit: string | null;
}

export interface ComposeMemoryViolation {
  service: string;
  message: string;
}

interface BunWithYaml {
  YAML?: {
    parse: (input: string) => unknown;
  };
}

function parseWithYamlParser(source: string): ComposeServiceLimits[] | null {
  const yaml = (Bun as unknown as BunWithYaml).YAML;
  if (!yaml || typeof yaml.parse !== 'function') return null;

  let document: unknown;
  try {
    document = yaml.parse(source);
  } catch {
    return null;
  }

  if (!document || typeof document !== 'object') return null;

  const services = (document as { services?: unknown }).services;
  if (!services || typeof services !== 'object') return null;

  const result: ComposeServiceLimits[] = [];

  for (const [service, definition] of Object.entries(
    services as Record<string, unknown>
  )) {
    if (!definition || typeof definition !== 'object') {
      result.push({ service, memLimit: null, memswapLimit: null });
      continue;
    }

    const entry = definition as Record<string, unknown>;
    result.push({
      service,
      memLimit: typeof entry.mem_limit === 'string' ? entry.mem_limit : null,
      memswapLimit:
        typeof entry.memswap_limit === 'string' ? entry.memswap_limit : null
    });
  }

  return result;
}

function parseByIndentation(source: string): ComposeServiceLimits[] {
  const lines = source.split('\n');
  const result: ComposeServiceLimits[] = [];
  let insideServices = false;
  let current: ComposeServiceLimits | null = null;

  const flush = () => {
    if (current) result.push(current);
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim() || line.trimStart().startsWith('#')) continue;

    const indentation = line.length - line.trimStart().length;

    if (indentation === 0) {
      flush();
      insideServices = /^services:\s*$/.test(line);
      continue;
    }

    if (!insideServices) continue;

    if (indentation === 2) {
      const match = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
      if (match?.[1]) {
        flush();
        current = { service: match[1], memLimit: null, memswapLimit: null };
      }
      continue;
    }

    if (!current || indentation !== 4) continue;

    const memLimit = /^ {4}mem_limit:\s*(.+?)\s*$/.exec(line);
    if (memLimit?.[1]) {
      current.memLimit = stripQuotes(memLimit[1]);
      continue;
    }

    const memswapLimit = /^ {4}memswap_limit:\s*(.+?)\s*$/.exec(line);
    if (memswapLimit?.[1]) {
      current.memswapLimit = stripQuotes(memswapLimit[1]);
    }
  }

  flush();
  return result;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

export function parseComposeServices(source: string): ComposeServiceLimits[] {
  return parseWithYamlParser(source) ?? parseByIndentation(source);
}

export function validateComposeMemoryLimits(
  services: ComposeServiceLimits[]
): ComposeMemoryViolation[] {
  const violations: ComposeMemoryViolation[] = [];

  if (services.length === 0) {
    violations.push({
      service: 'compose',
      message: 'no services found; expected a top-level "services:" mapping'
    });
    return violations;
  }

  for (const service of services) {
    if (!service.memLimit) {
      violations.push({
        service: service.service,
        message: 'missing mem_limit'
      });
    }

    if (!service.memswapLimit) {
      violations.push({
        service: service.service,
        message: 'missing memswap_limit'
      });
      continue;
    }

    if (service.memLimit && service.memswapLimit !== service.memLimit) {
      violations.push({
        service: service.service,
        message: `memswap_limit must equal mem_limit (${service.memswapLimit} !== ${service.memLimit})`
      });
    }
  }

  return violations;
}

export function formatComposeMemoryReport(
  composePath: string,
  services: ComposeServiceLimits[],
  violations: ComposeMemoryViolation[]
): string {
  const lines: string[] = [
    `Compose memory limits: ${composePath}`,
    `Services checked: ${services.length}`
  ];

  if (violations.length === 0) {
    for (const service of services) {
      lines.push(`  ok: ${service.service} (${service.memLimit})`);
    }
    lines.push('Result: PASS');
    return lines.join('\n');
  }

  for (const violation of violations) {
    lines.push(`  error: ${violation.service}: ${violation.message}`);
  }

  lines.push(`Result: FAIL (${violations.length} error(s))`);
  return lines.join('\n');
}

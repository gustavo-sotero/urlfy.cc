import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { getConfig, resetSync } from '@logtape/logtape';

import { acquireTelemetryTestLock } from './test-lock';

type InitModule = typeof import('../init');

const ENV_KEYS = ['NODE_ENV', 'TELEMETRY_ENABLED', 'LOG_LEVEL'] as const;

let releaseTelemetryTestLock: (() => void) | null = null;
const originalEnv: Record<string, string | undefined> = {};

async function loadInitModule(scope: string): Promise<InitModule> {
  return (await import(`../init?${scope}`)) as InitModule;
}

function getLoggerConfig(category: string) {
  const config = getConfig();
  if (!config) {
    throw new Error('LogTape configuration is missing');
  }

  const entry = config.loggers.find((logger) => {
    const loggerCategory = Array.isArray(logger.category)
      ? logger.category.join('.')
      : logger.category;

    return loggerCategory === category;
  });

  if (!entry) {
    throw new Error(`Logger category "${category}" is not configured`);
  }

  return entry;
}

beforeEach(async () => {
  releaseTelemetryTestLock = await acquireTelemetryTestLock();

  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key];
  }

  resetSync();
});

afterEach(() => {
  resetSync();

  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalEnv[key];
    }
  }

  releaseTelemetryTestLock?.();
  releaseTelemetryTestLock = null;
});

describe('logging sinks', () => {
  it('installs a console sink in production when telemetry is disabled', async () => {
    process.env.NODE_ENV = 'production';
    process.env.TELEMETRY_ENABLED = 'false';

    const initModule = await loadInitModule('logging-sinks-sink');
    await initModule.configureLogging();

    const config = getConfig();
    expect(config).not.toBeNull();
    expect(Object.keys(config?.sinks ?? {})).toContain('console');

    const urlfyLogger = getLoggerConfig('urlfy');
    expect(urlfyLogger.sinks).toHaveLength(1);
    expect(urlfyLogger.lowestLevel).toBe('info');

    const drizzleLogger = getLoggerConfig('drizzle-orm');
    expect(drizzleLogger.lowestLevel).toBe('warning');
  }, 10_000);

  it('applies LOG_LEVEL to the urlfy logger without lowering drizzle below warning', async () => {
    process.env.NODE_ENV = 'production';
    process.env.TELEMETRY_ENABLED = 'false';
    process.env.LOG_LEVEL = 'debug';

    const initModule = await loadInitModule('logging-sinks-debug');
    await initModule.configureLogging();

    expect(getLoggerConfig('urlfy').lowestLevel).toBe('debug');
    expect(getLoggerConfig('drizzle-orm').lowestLevel).toBe('warning');
  }, 10_000);

  it('falls back to info for an invalid LOG_LEVEL', async () => {
    process.env.NODE_ENV = 'production';
    process.env.TELEMETRY_ENABLED = 'false';
    process.env.LOG_LEVEL = 'verbose';

    const initModule = await loadInitModule('logging-sinks-invalid');
    await initModule.configureLogging();

    expect(getLoggerConfig('urlfy').lowestLevel).toBe('info');
  }, 10_000);

  it('redacts sensitive fields in the production console sink', async () => {
    process.env.NODE_ENV = 'production';
    process.env.TELEMETRY_ENABLED = 'false';

    const lines: string[] = [];
    const originalInfo = console.info;
    const originalWarn = console.warn;

    const capture = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(' '));
    };

    console.info = capture;
    console.warn = capture;

    try {
      const initModule = await loadInitModule('logging-sinks-redaction');
      await initModule.configureLogging();

      const { getLogger } = await import('@logtape/logtape');
      getLogger(['urlfy', 'logging-sinks-test']).info('redaction probe', {
        password: 'super-secret-value',
        linkId: 'link_123'
      });

      const output = lines.join('\n');
      expect(output).toContain('redaction probe');
      expect(output).toContain('link_123');
      expect(output).not.toContain('super-secret-value');
      expect(output).toContain('[REDACTED]');
    } finally {
      console.info = originalInfo;
      console.warn = originalWarn;
    }
  }, 10_000);
});

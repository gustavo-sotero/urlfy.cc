import { afterEach, describe, expect, test } from 'bun:test';
import { validateEnv } from '../../src/lib/env';

const mutableEnv = process.env as Record<string, string | undefined>;
const originalEnv = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) {
      delete mutableEnv[key];
    }
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    mutableEnv[key] = value;
  }
}

afterEach(() => {
  restoreEnv();
});

describe('worker env validation', () => {
  test('rejects leaked build-time sentinel secrets at runtime', () => {
    mutableEnv.NODE_ENV = 'production';
    mutableEnv.DATABASE_URL =
      'postgresql://urlfy_test:urlfy_test_pass@localhost:5432/urlfy_test';
    mutableEnv.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    mutableEnv.INTERNAL_API_SECRET = 'build-time-placeholder-internal-secret';
    mutableEnv.INTERNAL_ANALYTICS_SECRET =
      'build-time-placeholder-analytics-secret';
    delete mutableEnv.SKIP_ENV_VALIDATION;

    expect(() => validateEnv()).toThrow(
      'INTERNAL_API_SECRET contains a build-time placeholder value'
    );
  });

  test('defaults LOG_LEVEL to info', async () => {
    mutableEnv.NODE_ENV = 'test';
    mutableEnv.DATABASE_URL =
      'postgresql://urlfy_test:urlfy_test_pass@localhost:5432/urlfy_test';
    delete mutableEnv.LOG_LEVEL;

    const { validateEnv: validateFreshEnv } = await import(
      '../../src/lib/env?log-level-default'
    );

    expect(validateFreshEnv().LOG_LEVEL).toBe('info');
  });

  test('rejects an invalid LOG_LEVEL', async () => {
    mutableEnv.NODE_ENV = 'test';
    mutableEnv.DATABASE_URL =
      'postgresql://urlfy_test:urlfy_test_pass@localhost:5432/urlfy_test';
    mutableEnv.LOG_LEVEL = 'verbose';

    const { validateEnv: validateFreshEnv } = await import(
      '../../src/lib/env?log-level-invalid'
    );

    expect(() => validateFreshEnv()).toThrow();
  });
});

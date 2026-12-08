import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  formatComposeMemoryReport,
  parseComposeServices,
  validateComposeMemoryLimits
} from './lib/compose-memory-limits';

const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, '..');
const composePath = 'docker/docker-compose.prod.yml';
const absoluteComposePath = resolve(repoRoot, composePath);

const source = readFileSync(absoluteComposePath, 'utf8');
const services = parseComposeServices(source);
const violations = validateComposeMemoryLimits(services);
const output = formatComposeMemoryReport(composePath, services, violations);

if (violations.length > 0) {
  console.error(output);
  process.exit(1);
}

console.log(output);

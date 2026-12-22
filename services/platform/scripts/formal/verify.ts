/** `npm run verify:lean`: the proofs in formal/ over the source as it is now. */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Flow } from './flow.js';
import { check } from './lean.js';
import { readService } from './service.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
try {
  const { lean, routes, statements } = readService(root), { theorems, seconds } = await check(root, { Source: lean, Graph: new Flow(root).lean() }, join(root, 'node_modules/.cache/platform-lean'));
  console.log(`${statements.found.length} statements and ${routes.length} routes read, ${theorems.length} theorems hold (${seconds.toFixed(1)} s).`);
} catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }

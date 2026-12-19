import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A capture snapshots the web's node_modules. Vitest's default config loader writes and removes
// node_modules/.vite-temp/*.mjs on every start, so every web vitest the re-capture starts must use the runner loader.
const recapture = readFileSync(join(__dirname, 'recapture/recapture.ts'), 'utf8');
const starts = recapture.match(/vitest\/vitest\.mjs/g) ?? [];
assert.equal(starts.length, 1, 'recapture.ts names the web vitest entry once, in WEB_VITEST');
assert.match(recapture, /const WEB_VITEST = \['node_modules\/vitest\/vitest\.mjs', '--configLoader', 'runner'\];/);
assert.equal((recapture.match(/\.\.\.WEB_VITEST, 'run'/g) ?? []).length, 2, 'producers and consumers both start vitest through WEB_VITEST');

const runner = readFileSync(join(__dirname, 'recapture/producer-runner.py'), 'utf8');
for (const line of runner.split('\n').filter(l => l.includes('vitest.mjs'))) assert.match(line, /'--configLoader', 'runner'/, line);
console.log('recapture web vitest uses the runner config loader');

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../..');
const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/proxy-config-test.ts'], {
  cwd: root, env: { ...process.env, PATH: '' }, encoding: 'utf8',
});
if (child.error) throw child.error;
assert.equal(child.status, 1, child.stdout + child.stderr);
assert.match(child.stderr, /nginx is required/);

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const workflow = readFileSync(resolve(__dirname, '../.github/workflows/branch-flow.yml'), 'utf8');
const step = workflow.split(/^      - /m).find(part => part.startsWith('name: Validate PR target\n'));
const body = step?.match(/^        run: \|\n((?:          [^\n]*\n|\n)+)/m)?.[1];
assert.ok(body, 'Expected the Branch Flow step that validates the PR target');

const release = 'release/indexer-20261208';
const candidate = 'fix/indexer-mainnet-ops-20261208';
for (const [head, base, expected] of [
  [candidate, 'develop', 0],
  [release, 'master', 0],
  [candidate, 'master', 1],
  [candidate, release, 0],
]) {
  const result = spawnSync('bash', ['-c', body.replace(/^          /gm, '')], {
    env: { HEAD_BRANCH: head, BASE_BRANCH: base, PATH: process.env.PATH },
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, result.stdout + result.stderr);
}

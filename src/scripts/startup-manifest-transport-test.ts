import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../..');
const failure = 'fixture manifest lookup failed';
const preload = 'data:text/javascript,' + encodeURIComponent(
  `globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: new Error('${failure}') }); };`
);
const child = spawnSync(process.execPath, ['--import', 'tsx', '--import', preload, 'src/index.ts'], {
  cwd: root,
  env: {
    PATH: process.env.PATH,
    TON_NETWORK: 'testnet',
    INDEXER_RELEASE_MANIFEST: 'https://manifest.example/release.json',
  },
  encoding: 'utf8',
  timeout: 120_000,
});
if (child.error) throw child.error;
const diagnostic = child.stderr + child.stdout;
assert.equal(child.status, 1, diagnostic);
assert.ok(diagnostic.includes(failure), `missing manifest transport cause in startup diagnostic: ${diagnostic}`);
assert.doesNotMatch(diagnostic, /indexer configuration refused/i);

/** A stored replay generation is bound to the compiled code it is derived
 * with. Changing that code (or a package it requires) must select an empty
 * generation; changing unrelated modules must not discard derived state. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { authenticateLedgerBuild } from '../ledger/buildIdentity';
import { REPLAY_CODE_ROOTS, replayCodeIdentity } from '../runtime/replayCodeIdentity';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function fakeBuild() {
  const scratch = resolve('.local'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'replay-code-')), files: Record<string, string> = {};
  const write = (file: string, text: string, authenticated = true) => {
    mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text);
    if (authenticated) files[file] = sha(text);
  };
  write('dist/runtime/replay.js', '"use strict";\nconst a = require("./page");\nconst b = require("@ton/core");\nconst c = require("node:crypto");\nconst d = require("crypto");\n');
  write('dist/runtime/page.js', '"use strict";\nconst e = require("../ledger/tree");\n');
  write('dist/ledger/tree.js', '"use strict";\nmodule.exports = 1;\n');
  write('dist/api/routes.js', '"use strict";\nconst r = require("../runtime/replay");\n');
  write('node_modules/@ton/core/package.json', JSON.stringify({ name: '@ton/core', version: '1', dependencies: { decoder: '1' } }), false);
  write('node_modules/@ton/core/node_modules/decoder/package.json', JSON.stringify({ name: 'decoder', version: '1' }), false);
  return { root, files, write };
}

function main() {
  const { root, files, write } = fakeBuild();
  try {
    const roots = ['dist/runtime/replay.js'], first = replayCodeIdentity(root, files, roots);
    assert.deepEqual(first.modules, ['dist/ledger/tree.js', 'dist/runtime/page.js', 'dist/runtime/replay.js']);
    assert.deepEqual(Object.keys(first.packages), ['node_modules/@ton/core', 'node_modules/@ton/core/node_modules/decoder']);
    write('node_modules/@ton/core/node_modules/decoder/package.json', JSON.stringify({ name: 'decoder', version: '2' }), false);
    assert.notEqual(replayCodeIdentity(root, files, roots).sha256, first.sha256, 'an installed nested dependency changed under an unchanged parent');
    write('node_modules/@ton/core/node_modules/decoder/package.json', JSON.stringify({ name: 'decoder', version: '1' }), false);
    const decoderPath = 'node_modules/@ton/core/node_modules/decoder/package.json';
    write(decoderPath, JSON.stringify({ name: 'decoder', version: '1', peerDependencies: { '@ton/core': '1' },
      optionalDependencies: { addon: '1' } }), false);
    const absent = replayCodeIdentity(root, files, roots);
    write('node_modules/addon/package.json', JSON.stringify({ name: 'addon', version: '1' }), false);
    assert.notEqual(replayCodeIdentity(root, files, roots).sha256, absent.sha256, 'installed optional dependency changes identity through a peer cycle');
    write(decoderPath, JSON.stringify({ name: 'decoder', version: '1' }), false);
    write('dist/api/routes.js', '"use strict";\nconst r = require("../runtime/replay");\nconsole.log(r);\n');
    assert.equal(replayCodeIdentity(root, files, roots).sha256, first.sha256, 'a module outside the replay code keeps the generation');
    write('dist/ledger/tree.js', '"use strict";\nmodule.exports = 2;\n');
    const changed = replayCodeIdentity(root, files, roots);
    assert.notEqual(changed.sha256, first.sha256, 'a transitively required module selects a new generation');
    write('dist/ledger/tree.js', '"use strict";\nmodule.exports = 3;\n', false);
    assert.throws(() => replayCodeIdentity(root, files, roots), /differs from the authenticated build/);
    write('dist/ledger/tree.js', '"use strict";\nmodule.exports = 2;\n');
    write('dist/runtime/page.js', '"use strict";\nconst e = require("../ledger/tree");\nconst f = require("./absent");\n');
    assert.throws(() => replayCodeIdentity(root, files, roots), /outside the authenticated build/);
    write('dist/runtime/page.js', '"use strict";\nconst e = require("../ledger/tree");\n');
    assert.equal(replayCodeIdentity(root, files, roots).sha256, changed.sha256);
    // The nearest installed package wins, as Node resolves it.
    write('node_modules/@ton/core/package.json', JSON.stringify({ name: '@ton/core', version: '0.0.0-replay-test' }), false);
    const upgraded = replayCodeIdentity(root, files, roots);
    assert.equal(upgraded.packages['node_modules/@ton/core'], '@ton/core@0.0.0-replay-test');
    assert.notEqual(upgraded.sha256, changed.sha256, 'a package version change selects a new generation');
    assert.throws(() => replayCodeIdentity(root, files, ['dist/runtime/absent.js']), /not part of the authenticated build/);
  } finally { rmSync(root, { recursive: true, force: true }); }

  // The compiled worker: when this checkout has a build, its replay code is a
  // proper subset of it that holds every replay class and none of the server.
  const repository = resolve(__dirname, '../..');
  if (!existsSync(join(repository, 'dist/build-id.json'))) { console.log('Compiled build absent: run npm run build to check the real replay code set.'); return; }
  const build = authenticateLedgerBuild(repository), identity = replayCodeIdentity(repository, build.identity.files);
  for (const file of [...REPLAY_CODE_ROOTS, 'dist/runtime/replayPage.js', 'dist/runtime/replayStore.js', 'dist/runtime/physicalEvidence.js',
    'dist/data/shardBoc.js', 'dist/data/replayCell.js', 'dist/ledger/currentT3Wire.js', 'dist/orders/evidence.js'])
    assert(identity.modules.includes(file), 'replay code includes ' + file);
  for (const file of ['dist/index.js', 'dist/server.js', 'dist/runtime/ordersRuntime.js'])
    assert(!identity.modules.includes(file), 'replay code excludes ' + file);
  assert(identity.packages['node_modules/@ton/core']);
  console.log(`Replay code identity: ${identity.modules.length} of ${Object.keys(build.identity.files).length - 1} compiled modules, packages ${JSON.stringify(identity.packages)}.`);
}
main();
console.log('Replay generations follow their own compiled code and packages, not unrelated modules; tampered or missing code is refused.');

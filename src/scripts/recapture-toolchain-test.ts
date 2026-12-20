import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CURRENT_CAPTURE_RUNTIME } from './current-capture-build';
import { assertCaptureToolchain, captureToolchain } from './recapture/toolchain';

// A re-capture whose captures record another toolchain than the capture verifier pins (a package manager moved the
// machine's Node) used to run every capture and then fail while packing; it stops at the capture build instead.
const contracts = mkdtempSync(join(tmpdir(), 'recapture-toolchain-'));
try {
  mkdirSync(join(contracts, 'node_modules/@ton/sandbox'), { recursive: true });
  writeFileSync(join(contracts, 'node_modules/@ton/sandbox/package.json'), JSON.stringify({ name: '@ton/sandbox', version: CURRENT_CAPTURE_RUNTIME.sandbox }));
  const pinned = captureToolchain(contracts, CURRENT_CAPTURE_RUNTIME.tolk, CURRENT_CAPTURE_RUNTIME.node);
  assert.deepEqual(pinned, CURRENT_CAPTURE_RUNTIME);
  assertCaptureToolchain(pinned);
  assert.throws(() => assertCaptureToolchain({ ...pinned, node: 'v0.0.0' }), /would record its captures on Node v0\.0\.0.*move the pin first; nothing was recorded/s);
  assert.throws(() => assertCaptureToolchain({ ...pinned, sandbox: '0.0.0' }), /@ton\/sandbox 0\.0\.0/);
  assert.throws(() => assertCaptureToolchain({ ...pinned, tolk: '0.0.0' }), /Tolk 0\.0\.0/);
  assert.equal(captureToolchain(contracts, 'x').node, process.version, 'the captures run on the Node of the re-capture');
} finally { rmSync(contracts, { recursive: true, force: true }); }

// The re-capture checks it in step 1, before the capture build replaces the fixture and before any capture runs.
const recapture = readFileSync(join(__dirname, 'recapture/recapture.ts'), 'utf8');
const build = recapture.slice(recapture.indexOf('async function captureBuild()'), recapture.indexOf('\n}\n', recapture.indexOf('async function captureBuild()')));
const check = build.indexOf('assertCaptureToolchain(captureToolchain(contracts, tolkVersion));');
assert(check > 0, 'captureBuild checks the toolchain');
assert(check < build.indexOf('rmSync(fixture'), 'the toolchain is checked before the capture build fixture is replaced');
assert(recapture.indexOf('await captureBuild()') < recapture.indexOf('await pool('), 'the capture build (and its check) comes before every capture');
console.log(`recapture toolchain: captures record Node ${CURRENT_CAPTURE_RUNTIME.node}, Tolk ${CURRENT_CAPTURE_RUNTIME.tolk}, @ton/sandbox ${CURRENT_CAPTURE_RUNTIME.sandbox} or the run stops first`);

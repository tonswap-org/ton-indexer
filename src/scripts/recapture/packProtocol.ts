import assert from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertCurrentCaptureProducer, readCurrentCaptureManifest } from '../current-capture-build';
import { sha256 } from './pool';
import { json, resetFixture } from './packRun';
import { repin } from './pins';

const GEOMETRY = 'contracts/generated/t3_wallet_geometry.tolk', VENDORED = 'contracts/vendor/jetton-v2.1/PROVENANCE.json';

/** One contracts `npm run capture -- <producer> <dir>` run: the capture directory and the `<dir>.log` next to it. */
export function readCapture(runs: string, producer: string) {
  const directory = join(runs, producer), receiptBytes = readFileSync(join(directory, 'producer-receipt.json'));
  const receipt = JSON.parse(receiptBytes.toString('utf8')), bindingBytes = readFileSync(join(directory, 'build-binding.json'));
  assert.equal(receipt.producer, producer); assert.equal(receipt.exitCode, 0);
  return { directory, log: readFileSync(`${directory}.log`), receipt, receiptSha256: sha256(receiptBytes), bindingSha256: sha256(bindingBytes),
    targets: Object.keys(JSON.parse(bindingBytes.toString('utf8')).targets) };
}

/**
 * The retained source closure of a set of capture producers: the capture build's manifest, the artifacts of every bound
 * target (and of T3Wallet when a bound target's closure imports the wallet's generated code geometry), every physical
 * compiler input of those targets, contracts/targets.ts, config/opcodes.json and the vendored jetton sources and cells.
 * The vendored jetton targets are always included: the verifier compiles their artifacts into every closure as virtual
 * sources (current-capture-build.ts virtualSources), whichever targets the producers bound.
 */
export function writeSourceClosure(build: string, closure: string, roles: string[]) {
  const manifest = JSON.parse(readFileSync(join(build, 'manifest.json'), 'utf8')), selected = new Set<string>();
  const vendored = Object.keys(JSON.parse(readFileSync(join(build, 'source', VENDORED), 'utf8')).targets), pending = [...roles, ...vendored];
  while (pending.length) {
    const role = pending.shift()!; if (selected.has(role)) continue; selected.add(role);
    assert(manifest.targets[role], role); if (Object.hasOwn(manifest.targets[role].inputs, GEOMETRY)) pending.push('T3Wallet');
  }
  const copy = (from: string, to: string) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); };
  copy(join(build, 'manifest.json'), join(closure, 'manifest.json'));
  for (const role of selected) {
    copy(join(build, 'artifacts', `${role}.boc`), join(closure, 'artifacts', `${role}.boc`));
    for (const input of Object.keys(manifest.targets[role].inputs)) if (existsSync(join(build, 'source', input))) copy(join(build, 'source', input), join(closure, 'source', input));
  }
  for (const file of ['contracts/targets.ts', 'config/opcodes.json']) copy(join(build, 'source', file), join(closure, 'source', file));
  cpSync(join(build, 'source/contracts/vendor'), join(closure, 'source/contracts/vendor'), { recursive: true });
  return [...selected].sort();
}

function verify(fixture: string, closure: string, manifestSha256: string, producer: string, meta: { suite: string; tests: number; receiptSha256: string; bindingSha256: string }, directory: string, log: string) {
  const snapshot = readCurrentCaptureManifest({ nativeRoot: join(closure, 'source'), artifactRoot: join(closure, 'artifacts'),
    manifestPath: join(closure, 'manifest.json'), expectedManifestSha256: manifestSha256 });
  assertCurrentCaptureProducer(snapshot, { ...meta, producer, directory: join(fixture, directory), log: readFileSync(join(fixture, log)) });
}

/**
 * current-protocol: the contracts' lifecycle producers (claims, remint, route, gasVault, owed), each kept unchanged with
 * its log; packages.json pins each receipt and binding; one shared source closure.
 */
export function packProtocol(runs: string, fixture: string, build: string, manifestSha256: string, producers = ['claims', 'remint', 'route', 'gasVault', 'owed']) {
  resetFixture(fixture);
  const packages: Record<string, { suite: string; tests: number; receiptSha256: string; bindingSha256: string }> = {}, roles = new Set<string>();
  for (const producer of producers) {
    const c = readCapture(runs, producer);
    cpSync(c.directory, join(fixture, producer), { recursive: true }); writeFileSync(join(fixture, `${producer}.log`), c.log);
    packages[producer] = { suite: c.receipt.suite, tests: c.receipt.tests, receiptSha256: c.receiptSha256, bindingSha256: c.bindingSha256 };
    c.targets.forEach(t => roles.add(t));
  }
  const closureRoles = writeSourceClosure(build, join(fixture, 'source-closure'), [...roles]);
  const metadata = Buffer.from(json(packages)); writeFileSync(join(fixture, 'packages.json'), metadata);
  for (const [producer, meta] of Object.entries(packages)) verify(fixture, join(fixture, 'source-closure'), manifestSha256, producer, meta, producer, `${producer}.log`);
  repin('support/currentProtocolFixture.ts', /assert\.equal\(currentCaptureSha256\(metadata\), '[0-9a-f]{64}'\);/, `assert.equal(currentCaptureSha256(metadata), '${sha256(metadata)}');`);
  return { packagesSha256: sha256(metadata), producers: Object.fromEntries(Object.entries(packages).map(([p, m]) => [p, m.tests])), closureRoles };
}

/**
 * current-governance: the contracts' governance producer (tests/system/ReleaseGovernance.spec.ts), its source closure,
 * and the native getter probe (`probe/`), which reads get_params/get_proposal on the captured Governance states.
 */
export function packGovernance(runs: string, probe: string, fixture: string, build: string, manifestSha256: string) {
  resetFixture(fixture);
  const c = readCapture(runs, 'governance');
  cpSync(c.directory, join(fixture, 'producer'), { recursive: true }); writeFileSync(join(fixture, 'producer.log'), c.log);
  writeSourceClosure(build, join(fixture, 'source-closure'), c.targets);
  const meta = { suite: c.receipt.suite, tests: c.receipt.tests, receiptSha256: c.receiptSha256, bindingSha256: c.bindingSha256 };
  verify(fixture, join(fixture, 'source-closure'), manifestSha256, 'governance', meta, 'producer', 'producer.log');
  const probes: Record<string, string> = {};
  for (const file of ['native-getters.ts.txt', 'native-getters.json', 'native-getters.log']) {
    mkdirSync(join(fixture, 'probe'), { recursive: true }); copyFileSync(join(probe, file), join(fixture, 'probe', file));
    probes[file] = sha256(readFileSync(join(probe, file)));
  }
  const probeResult = JSON.parse(readFileSync(join(probe, 'native-getters.json'), 'utf8'));
  assert.equal(probeResult.transactions, 0); assert.equal(probeResult.node, process.version);
  const loader = 'support/currentGovernanceFixture.ts';
  repin(loader, /tests: \d+,/, `tests: ${meta.tests},`);
  repin(loader, /receiptSha256: '[0-9a-f]{64}',/, `receiptSha256: '${meta.receiptSha256}',`);
  repin(loader, /bindingSha256: '[0-9a-f]{64}' \}\);/, `bindingSha256: '${meta.bindingSha256}' });`);
  repin(loader, /\{'native-getters\.ts\.txt': '[0-9a-f]{64}', 'native-getters\.json': '[0-9a-f]{64}', 'native-getters\.log': '[0-9a-f]{64}'\}/,
    `{'native-getters.ts.txt': '${probes['native-getters.ts.txt']}', 'native-getters.json': '${probes['native-getters.json']}', 'native-getters.log': '${probes['native-getters.log']}'}`);
  return { tests: meta.tests, receiptSha256: meta.receiptSha256, probeRows: probeResult.rows.length, files: readdirSync(join(fixture, 'producer')).length };
}

/**
 * current-route-refund: the contracts' routeRefund producer (tests/dex/RouteRefundCapture.spec.ts: SwapCoordinator
 * refusing a real route's second hop on deadline, value and address) and its source closure.
 */
export function packRouteRefund(runs: string, fixture: string, build: string, manifestSha256: string) {
  resetFixture(fixture);
  const c = readCapture(runs, 'routeRefund');
  cpSync(c.directory, join(fixture, 'producer'), { recursive: true }); writeFileSync(join(fixture, 'producer.log'), c.log);
  writeSourceClosure(build, join(fixture, 'source-closure'), c.targets);
  const meta = { suite: c.receipt.suite, tests: c.receipt.tests, receiptSha256: c.receiptSha256, bindingSha256: c.bindingSha256 };
  verify(fixture, join(fixture, 'source-closure'), manifestSha256, 'routeRefund', meta, 'producer', 'producer.log');
  const loader = 'support/currentRouteRefundFixture.ts';
  repin(loader, /manifestSha256 = '[0-9a-f]{64}'/, `manifestSha256 = '${manifestSha256}'`);
  repin(loader, /tests: \d+,/, `tests: ${meta.tests},`);
  repin(loader, /receiptSha256: '[0-9a-f]{64}',/, `receiptSha256: '${meta.receiptSha256}',`);
  repin(loader, /bindingSha256: '[0-9a-f]{64}' \}\);/, `bindingSha256: '${meta.bindingSha256}' });`);
  return { tests: meta.tests, receiptSha256: meta.receiptSha256, cases: readdirSync(join(fixture, 'producer')).filter(f => /^case-\d+\.json$/.test(f)).length };
}

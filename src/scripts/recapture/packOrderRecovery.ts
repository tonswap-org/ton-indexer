import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertCurrentCaptureTargets, readCurrentCaptureManifest } from '../current-capture-build';
import { poolStrings, sha256, writeGzipJson } from './pool';
import { RUNNER, closureFiles, json, readRun, resetFixture, writeSourceArchive } from './packRun';
import { repin } from './pins';

const LOADER = 'support/currentOrderRecoveryCapture.ts';
const TARGETS = { nativeRoot: 'source/contracts', manifestPath: 'source/contracts/build/manifest.json', artifactRoot: 'source/contracts/build' };

/**
 * current-order-recovery-native (`tonswap-current-order-recovery-fixture-v1`): the run's receipt, lock and log, the
 * runner, a verification of the capture build the run snapshotted, every source/virtual byte in
 * `source-bytes.json.gz`, and the captures pooled so that `JSON.stringify(capture, null, 2) + '\n'` reconstructs each
 * original file byte for byte. `inventory.json` digests every one of them.
 */
export function packOrderRecovery(run: string, fixture: string, manifestSha256: string, producerCommit: string) {
  const r = readRun(run);
  assert.equal(r.logName, 'native.log');
  assert.equal(r.lock.schema, 'order-ledger-source-lock-v1'); assert.equal(r.receipt.schema, 'order-ledger-native-run-v1');
  const captures: { file: string; path: string; bytes: Buffer; capture: Record<string, unknown> }[] = r.receipt.outputs.map((o: any) => {
    assert.match(o.path, /^captures\/[^/]+\.json$/);
    const bytes = readFileSync(join(run, o.path)), capture = JSON.parse(bytes.toString('utf8'));
    assert(Buffer.from(json(capture)).equals(bytes), `${o.path}: capture bytes are JSON.stringify(value, null, 2) + newline`);
    assert(!Object.hasOwn(capture, 'file'));
    return { file: o.path.slice('captures/'.length), path: o.path, bytes, capture };
  });
  // The verification the loader repeats on the materialized archive, made here on the run's own snapshot.
  const snapshot = readCurrentCaptureManifest({ nativeRoot: join(run, TARGETS.nativeRoot), artifactRoot: join(run, TARGETS.artifactRoot),
    manifestPath: join(run, TARGETS.manifestPath), expectedManifestSha256: manifestSha256 });
  assertCurrentCaptureTargets(snapshot, Object.keys(snapshot.manifest.targets));
  const verifier = join(__dirname, '..', 'current-capture-build.ts');

  resetFixture(fixture);
  for (const name of ['completion.json', 'native.log', 'source-lock.json']) copyFileSync(join(run, name), join(fixture, name));
  copyFileSync(RUNNER, join(fixture, 'producer-runner.py'));
  writeFileSync(join(fixture, 'target-verification.json'), json({ time: new Date().toISOString(),
    verifier: 'ton-indexer/src/scripts/current-capture-build.ts readCurrentCaptureManifest + assertCurrentCaptureTargets',
    targets: Object.keys(snapshot.manifest.targets).length, manifestSha256: snapshot.sha256, exitCode: 0, nodeVersion: process.version,
    verifierSourceSha256: sha256(readFileSync(verifier)) }));
  const { strings, pooled } = poolStrings(captures.map(c => ({ file: c.file, ...c.capture })));
  writeGzipJson(join(fixture, 'originals.json.gz'), { schema: 'tonswap-current-order-recovery-originals-pooled-v1', strings, cases: pooled });
  const archive = writeSourceArchive(run, 'tonswap-original-source-bytes-v1', {}, join(fixture, 'source-bytes.json.gz'));

  const files: Record<string, string> = {};
  for (const file of closureFiles(run)) files[file] = sha256(readFileSync(join(run, file)));
  for (const name of ['completion.json', 'native.log', 'originals.json.gz', 'producer-runner.py', 'source-lock.json', 'target-verification.json'])
    files[name] = sha256(readFileSync(join(fixture, name)));
  const inventory = { schema: 'tonswap-order-recovery-portable-v1',
    scope: `Original native sandbox producer; no consensus/deployment attestation. Pooled strings reconstruct all ${captures.length} original capture JSON files byte-for-byte using JSON.stringify(value,null,2)+newline.`,
    sourceLockSha256: sha256(r.lockBytes), completionSha256: sha256(r.receiptBytes),
    files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
    captures: Object.fromEntries(captures.map(c => [c.file, { bytes: c.bytes.length, sha256: sha256(c.bytes), originalRelativePath: c.path }])),
    currentCaptureTargets: { ...TARGETS, expectedManifestSha256: manifestSha256 },
    producerLogFormat: 'Vitest, with original exit receipt; not the Jest-only assertCurrentCaptureProducer format.',
    capturePool: { file: 'originals.json.gz', schema: 'tonswap-current-order-recovery-originals-pooled-v1', originalFiles: captures.length,
      strings: strings.length, byteIdenticalOriginalReconstruction: true } };
  const inventoryBytes = Buffer.from(json(inventory)); writeFileSync(join(fixture, 'inventory.json'), inventoryBytes);
  const index = { schema: 'tonswap-current-order-recovery-fixture-v1', inventorySha256: sha256(inventoryBytes),
    sourceArchive: { file: 'source-bytes.json.gz', sha256: archive.sha256, files: archive.files }, producerCommit,
    scope: 'Original production-Hub native sandbox evidence. No public consensus, deployment, or installed dependency byte qualification is claimed.' };
  const indexBytes = Buffer.from(json(index)); writeFileSync(join(fixture, 'index.json'), indexBytes);

  const tests = Number(/^\s+Tests\s+(\d+) passed \(\d+\)$/m.exec(r.log.toString())?.[1]); assert(tests > 0);
  repin(LOADER, /assert\.equal\(sha\(indexBytes\), '[0-9a-f]{64}'\);/, `assert.equal(sha(indexBytes), '${sha256(indexBytes)}');`);
  repin(LOADER, /assert\.equal\(lock\.files\.length, \d+\); assert\.equal\(Object\.keys\(lock\.compilerInputs\)\.length, \d+\);/,
    `assert.equal(lock.files.length, ${r.lock.files.length}); assert.equal(Object.keys(lock.compilerInputs).length, ${Object.keys(r.lock.compilerInputs).length});`);
  repin(LOADER, /\^\\s\+Tests\\s\+\d+ passed \\\(\d+\\\)\$/, `^\\s+Tests\\s+${tests} passed \\(${tests}\\)$`);
  repin(LOADER, /assert\.equal\(receipt\.outputs\.length, \d+\); assert\.equal\(Object\.keys\(inventory\.captures\)\.length, \d+\);/,
    `assert.equal(receipt.outputs.length, ${captures.length}); assert.equal(Object.keys(inventory.captures).length, ${captures.length});`);
  repin(LOADER, /assert\.equal\(pool\.strings\.length, \d+\); assert\.equal\(pool\.cases\.length, \d+\);/,
    `assert.equal(pool.strings.length, ${strings.length}); assert.equal(pool.cases.length, ${captures.length});`);
  return { indexSha256: sha256(indexBytes), captures: captures.length, strings: strings.length, lockFiles: r.lock.files.length, archiveFiles: archive.files, tests };
}

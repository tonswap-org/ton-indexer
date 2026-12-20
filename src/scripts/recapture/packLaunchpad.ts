import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants, gunzipSync, gzipSync } from 'node:zlib';
import { sha256 } from './pool';
import { RUNNER, copyInto, json, readRun, resetFixture, writeSourceTar } from './packRun';
import { repin } from './pins';
import { verifyLaunchpadTransaction, type CurrentLaunchpadTransaction } from '../../ledger/currentLaunchpadProof';
import { recordedPath } from '../support/recordedPath';

/** current-launchpad-native: tests/wire/currentLaunchpad.test.ts + launchpadRecovery.wire.test.ts (captures, complete, refund). */
export function packLaunchpadNative(run: string, fixture: string, capture: { manifestSha256: string; targets: string[] }) {
  const r = readRun(run);
  assert.equal(r.receipt.schema, 'launchpad-ledger-native-run-v1');
  resetFixture(fixture, ['README.md', 'recovery-accounting-originals.json.gz']);
  writeFileSync(join(fixture, 'producer-receipt.json'), r.receiptBytes);
  writeFileSync(join(fixture, 'source-inventory.json'), r.lockBytes);
  writeFileSync(join(fixture, 'producer.log'), r.log);
  const runner = copyInto(RUNNER, join(fixture, 'producer-runner.py'));
  const archive = writeSourceTar(run, join(fixture, 'producer-source.tar.gz'));
  const files = r.receipt.outputs.map((output: any) => {
    const kind = output.path.split('/')[0]; assert(['captures', 'complete', 'refund'].includes(kind), output.path);
    const original = readFileSync(join(run, output.path)), zipped = gzipSync(original, { level: 9 }), file = `${output.path}.gz`;
    copyBytes(join(fixture, file), zipped);
    return { kind, file, sha256: sha256(zipped), originalFile: output.path, originalBytes: original.length, originalSha256: sha256(original) };
  });
  const tree = sha256(r.lock.files.filter((f: any) => f.snapshot).map((f: any) => `${f.snapshot}\t${f.sha256}\n`).join('') + r.lock.virtualFiles.map((f: any) => `${f.snapshot}\t${f.sha256}\n`).join(''));
  const index = { schema: 'tonswap-current-launchpad-fixtures-v1',
    qualification: 'Unmodified original native capture JSON compressed losslessly. The producer completion receipt, its source lock and the whole locked source closure are retained portably; installed npm dependency bytes are not reconstructed from lockfiles. Source/head envelopes are synthetic sandbox evidence, not public consensus/deployment authority. The capture build is the retained current-capture-build.',
    manifestSha256: capture.manifestSha256, buildFixture: '../current-capture-build', producerReceiptSha256: sha256(r.receiptBytes),
    sourceInventorySha256: sha256(r.lockBytes), sourceTreeSha256: tree, logSha256: sha256(r.log), producerRunnerSha256: runner,
    producerSourceArchive: { file: 'producer-source.tar.gz', ...archive }, buildTargets: capture.targets, files };
  writeFileSync(join(fixture, 'index.json'), json(index));
  const tests = Number(/^\s+Tests\s+(\d+) passed \(\d+\)$/m.exec(r.log.toString())?.[1]); assert(tests > 0);
  return { indexSha256: sha256(Buffer.from(json(index))), files: files.length, lockFiles: r.lock.files.length, tests };
}

/**
 * current-launchpad-holder-native (`tonswap-current-launchpad-holder-fixtures-v1`): the holder capture run
 * (tests/wire/launchpadHolderCapture.wire.test.ts), the indexer's holder recovery collector over its captures
 * (current-launchpad-holder-native-test.ts), and the proof run (tests/wire/launchpadHolderProof.native.test.ts)
 * that read that collector. Each run keeps its receipt, lock (as source-inventory.json), log, runner and source tar.
 */
export function packLaunchpadHolder(captureRun: string, collector: string, proofRun: string, fixture: string) {
  resetFixture(fixture);
  const files: any[] = [], tests: number[] = [];
  const gz = (file: string, original: Buffer) => {
    const zipped = gzipSync(original, { level: 9 }); copyBytes(join(fixture, file), zipped);
    files.push({ file, sha256: sha256(zipped), originalSha256: sha256(original), originalBytes: original.length });
  };
  for (const [kind, run] of [['capture', captureRun], ['proof', proofRun]] as const) {
    const r = readRun(run); assert.equal(r.receipt.schema, 'launchpad-ledger-native-run-v1'); assert.equal(r.logName, 'producer.log');
    tests.push(Number(/^\s+Tests\s+(\d+) passed \(\d+\)$/m.exec(r.log.toString())?.[1]));
    const plain = (name: string, bytes: Buffer) => { copyBytes(join(fixture, kind, name), bytes); files.push({ file: `${kind}/${name}`, sha256: sha256(bytes) }); };
    plain('producer-receipt.json', r.receiptBytes); plain('source-inventory.json', r.lockBytes); plain('producer.log', r.log);
    plain('producer-runner.py', readFileSync(RUNNER));
    const archive = writeSourceTar(run, join(fixture, kind, 'producer-source.tar.gz'));
    files.push({ file: `${kind}/producer-source.tar.gz`, sha256: archive.sha256, sourceFiles: archive.files });
    for (const output of r.receipt.outputs) gz(`${kind}/${output.path}.gz`, readFileSync(join(run, output.path)));
  }
  assert(tests[0] > 0 && tests[0] === tests[1], 'both holder suites pass the same pinned number of tests');
  gz('collector.json.gz', readFileSync(collector));
  const index = { schema: 'tonswap-current-launchpad-holder-fixtures-v1',
    qualification: 'Exact native production Hub source/target histories, native certificate and treasury-dispatched JRCM. Synthetic proof block/head wrappers are not consensus or deployment authority. Retained source and original bytes are immutable; installed npm dependencies are not reconstructed from locks.',
    files };
  const indexBytes = Buffer.from(json(index)); writeFileSync(join(fixture, 'index.json'), indexBytes);
  const loader = 'ledger-current-launchpad-holder-test.ts';
  repin(loader, /assert\.equal\(sha\(indexBytes\), '[0-9a-f]{64}'\);/, `assert.equal(sha(indexBytes), '${sha256(indexBytes)}');`);
  repin(loader, /\^\\s\+Tests\\s\+\d+ passed \\\(\d+\\\)\$/, `^\\s+Tests\\s+${tests[0]} passed \\(${tests[0]}\\)$`);
  return { indexSha256: sha256(indexBytes), files: files.length, tests: tests[0] };
}

/** Templates the automatic-liquidity test binds (build.json `templates`): the capture build's code hash of each. */
const LP_TEMPLATES = ['SaleFixed', 'SaleBonding', 'SaleAuction', 'LpVault', 'VestingVault', 'DlmmPool', 'JettonOwedAccount', 'T3Wallet', 'T3RecoveryProof', 'JettonV21Minter', 'JettonV21Wallet'];

/**
 * current-launchpad-lp-v2: the contracts suite tests/launchpad/LaunchpadSettlementActivity.spec.ts with
 * TONSWAP_LP_INDEX_CAPTURE writes one gzip snapshot (`tonswap.native-lp-seed.v1`). The fixture keeps its JSON
 * losslessly as brotli plus build.json, the contracts commit and the capture build's hashes the snapshot ran against.
 */
export function packLaunchpadLp(run: string, fixture: string, build: { contractsCommit: string; manifest: { buildHash: string; targets: Record<string, { codeHash: string }> } }) {
  const r = readRun(run); assert.equal(r.receipt.outputs.length, 1);
  const original = gunzipSync(readFileSync(join(run, r.receipt.outputs[0].path)));
  assert.equal(JSON.parse(original.toString('utf8')).schema, 'tonswap.native-lp-seed.v1');
  resetFixture(fixture);
  writeFileSync(join(fixture, 'ordinary.json.br'), brotliCompressSync(original, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: original.length } }));
  writeFileSync(join(fixture, 'build.json'), json({ source: build.contractsCommit, buildHash: build.manifest.buildHash,
    templates: Object.fromEntries(LP_TEMPLATES.map(t => [t, build.manifest.targets[t].codeHash])) }));
  repin('support/currentLaunchpadAutomaticFixture.ts', /digest\('hex'\),'[0-9a-f]{64}'\);/, `digest('hex'),'${sha256(original)}');`);
  return { originalSha256: sha256(original), bytes: original.length };
}

const JRCM = 0x4a52434d;
type Row = { account: string; transactionBoc: string; beforeShardAccountBoc: string; afterShardAccountBoc: string };
const inOp = (t: CurrentLaunchpadTransaction) => { const m = t.tx.inMessage; return m && m.body.bits.length >= 32 ? m.body.beginParse().preloadUint(32) : null; };
const one = <T>(items: T[], what: string) => { assert.equal(items.length, 1, what); return items[0]; };
type Output = { path: string; sha256: string };

/**
 * recovery-accounting-originals.json.gz (`tonswap-launchpad-recovery-accounting-originals-v1`), kept beside
 * current-launchpad-native: the treasury-dispatched JRCM transaction of each holder proof capture (web
 * tests/wire/launchpadHolderProof.native.test.ts), with its exact before/after accounts.
 */
export function packLaunchpadRecovery(holderRun: string, fixture: string) {
  const holder = readRun(holderRun);
  const producer = { receiptSchema: holder.receipt.schema, completionSha256: sha256(holder.receiptBytes), sourceLockSha256: sha256(holder.lockBytes), logSha256: sha256(holder.log) };
  const cases: unknown[] = [];
  for (const name of ['notification-default', 'notification-x6', 'lost-bounce-default', 'lost-bounce-x6']) {
    const output: Output = one(holder.receipt.outputs.filter((o: Output) => o.path === `captures/${name}.json`), name);
    const file = join(holderRun, output.path), bytes = readFileSync(file), rows: Row[] = JSON.parse(bytes.toString('utf8')).transactions;
    assert.equal(sha256(bytes), output.sha256);
    const txs = rows.map(row => verifyLaunchpadTransaction(row)), claim = one(txs.filter(t => t.succeeded && inOp(t) === JRCM), `${name} JRCM`);
    // The case names its capture under <run> (support/recordedPath.ts), never by this machine's directory.
    cases.push({ file: recordedPath(file), sourceSha256: sha256(bytes), kind: 'holder', evidence: rows[txs.indexOf(claim)] });
  }
  const zipped = gzipSync(Buffer.from(JSON.stringify({ schema: 'tonswap-launchpad-recovery-accounting-originals-v1',
    qualification: 'Exact selected original transaction and before/after account cells from production-holder JRCM. Helper-only accounting qualification; source heads and proof masterchain wrappers remain sandbox mocks. No cash qualification.',
    producers: { holder: producer }, cases })), { level: 9 });
  writeFileSync(join(fixture, 'recovery-accounting-originals.json.gz'), zipped);
  const recoverySha256 = sha256(zipped);
  repin('ledger-current-launchpad-recovery-test.ts', /assert\.equal\(createHash\('sha256'\)\.update\(bytes\)\.digest\('hex'\), '[0-9a-f]{64}'\);/,
    `assert.equal(createHash('sha256').update(bytes).digest('hex'), '${recoverySha256}');`);
  return { recoverySha256, cases: cases.length };
}

function copyBytes(path: string, bytes: Buffer) {
  const { mkdirSync } = require('node:fs') as typeof import('node:fs');
  mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, bytes);
}

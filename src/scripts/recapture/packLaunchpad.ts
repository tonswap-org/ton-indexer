import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants, gunzipSync, gzipSync } from 'node:zlib';
import { sha256 } from './pool';
import { RUNNER, copyInto, json, readRun, resetFixture, writeSourceTar } from './packRun';
import { repin } from './pins';
import { Cell, loadTransaction } from '@ton/core';
import { descendants, linked, verifyLaunchpadTransaction, type CurrentLaunchpadTransaction } from '../../ledger/currentLaunchpadProof';

/** current-launchpad-native: tests/wire/currentLaunchpad.test.ts + launchpadRecovery.wire.test.ts (captures, complete, refund). */
export function packLaunchpadNative(run: string, fixture: string, capture: { manifestSha256: string; targets: string[] }) {
  const r = readRun(run);
  assert.equal(r.receipt.schema, 'launchpad-ledger-native-run-v1');
  resetFixture(fixture, ['README.md', 'archive-business-originals.json.gz', 'recovery-accounting-originals.json.gz']);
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
  const tree = sha256(r.lock.files.map((f: any) => `${f.snapshot}\t${f.sha256}\n`).join('') + r.lock.virtualFiles.map((f: any) => `${f.snapshot}\t${f.sha256}\n`).join(''));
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
const LP_TEMPLATES = ['SaleFixed', 'SaleBonding', 'SaleAuction', 'LpVault', 'VestingVault', 'DlmmPool', 'T3Wallet', 'T3RecoveryProof', 'JettonV21Minter', 'JettonV21Wallet'];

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

const CLMA = 0x434c4d41, JRCM = 0x4a52434d;
type Row = { account: string; transactionBoc: string; beforeShardAccountBoc: string; afterShardAccountBoc: string };
const inOp = (t: CurrentLaunchpadTransaction) => { const m = t.tx.inMessage; return m && m.body.bits.length >= 32 ? m.body.beginParse().preloadUint(32) : null; };
const byLt = (a: CurrentLaunchpadTransaction, b: CurrentLaunchpadTransaction) => a.tx.lt < b.tx.lt ? -1 : a.tx.lt > b.tx.lt ? 1 : a.hash.localeCompare(b.hash);
/** Account, logical time and inbound opcode/source of a row from its transaction BOC alone (a complete capture holds
 * thousands of rows with large account states; only the selected rows are verified in full). */
const glance = (row: Row) => {
  const tx = loadTransaction(Cell.fromBase64(row.transactionBoc).beginParse()), m = tx.inMessage;
  return { account: row.account, lt: tx.lt, op: m && m.body.bits.length >= 32 ? m.body.beginParse().preloadUint(32) : null,
    src: m?.info.type === 'internal' ? m.info.src.toRawString() : null };
};
const one = <T>(items: T[], what: string) => { assert.equal(items.length, 1, what); return items[0]; };
type Output = { path: string; sha256: string };

/**
 * The launchpad recovery originals kept beside current-launchpad-native:
 * - archive-business-originals.json.gz (`tonswap-launchpad-archive-business-originals-v1`), from the overflow archive
 *   producer (web tests/wire/launchpadArchive.native.test.ts with TONSWAP_LAUNCHPAD_ARCHIVE_CAPTURE_DIR): per config, the
 *   `consumed` stage's complete capture, reduced to unchanged original transactions: the claim initiator's CLMA dispatch
 *   and its whole trace (CLMA, debit, credit, notification, excess), the last SaleFactory transaction and the last
 *   transaction of the T3 and project roots before the claim.
 * - recovery-accounting-originals.json.gz (`tonswap-launchpad-recovery-accounting-originals-v1`): the treasury-dispatched
 *   JRCM transaction of each holder proof capture (web tests/wire/launchpadHolderProof.native.test.ts) and the CLMA
 *   transaction of each archive capture, each with its exact before/after accounts.
 */
export function packLaunchpadOriginals(archiveRun: string, holderRun: string, fixture: string) {
  const archive = readRun(archiveRun), holder = readRun(holderRun), producers = Object.fromEntries([['archive', archive], ['holder', holder]].map(([name, r]: any) =>
    [name, { receiptSchema: r.receipt.schema, completionSha256: sha256(r.receiptBytes), sourceLockSha256: sha256(r.lockBytes), logSha256: sha256(r.log) }]));
  const business: unknown[] = [], recovery: { holder: unknown[]; archive: unknown[] } = { holder: [], archive: [] };
  for (const config of ['default', 'x6']) {
    const output: Output = one(archive.receipt.outputs.filter((o: Output) => new RegExp(`^captures/${config}/consumed/\\d+-${config}-complete\\.json$`).test(o.path)), `${config} consumed capture`);
    const file = join(archiveRun, output.path), bytes = readFileSync(file), capture = JSON.parse(bytes.toString('utf8'));
    assert.equal(sha256(bytes), output.sha256);
    const rows: Row[] = capture.completeTransactions, light = rows.map(glance), verified = new Map<number, CurrentLaunchpadTransaction>();
    const verify = (i: number) => { if (!verified.has(i)) verified.set(i, verifyLaunchpadTransaction(rows[i])); return verified.get(i)!; };
    const indices = (keep: (g: ReturnType<typeof glance>) => boolean) => light.flatMap((g, i) => keep(g) ? [i] : []);
    const sale = JSON.parse(readFileSync(join(archiveRun, 'captures', config, 'consumed', 'archive.json'), 'utf8')).request.sale;
    const claimIndex = one(indices(g => g.account === sale && g.op === CLMA).filter(i => verify(i).succeeded), `${config} CLMA`), claim = verify(claimIndex);
    const initiator = light[claimIndex].src; assert(initiator, `${config}: the CLMA is an internal message`);
    const dispatch = one(indices(g => g.account === initiator && g.lt < claim.tx.lt).map(verify).filter(t => t.succeeded && linked(t, claim)), `${config} CLMA dispatch`);
    // The trace is causal, so every descendant is a later transaction.
    const trace = descendants(dispatch, indices(g => g.lt >= dispatch.tx.lt).map(verify).sort(byLt));
    const boundaries = [capture.release.contracts.SaleFactory.address, capture.bindings.t3Root, capture.bindings.projectRoot].map(address => {
      const last = indices(g => g.account === address && g.lt < claim.tx.lt).sort((a, b) => light[a].lt < light[b].lt ? -1 : 1).at(-1);
      assert(last !== undefined, `${config}: a transaction of ${address} before the claim`); return verify(last).hash; });
    const selected = new Set([...trace, ...boundaries]);
    business.push({ file, sourceSha256: sha256(bytes), schema: capture.schema, release: capture.release, fixtureAuthorityHash: capture.fixtureAuthority.codeHash,
      owner: dispatch.account, transactions: [...verified].filter(([, t]) => selected.has(t.hash)).sort(([a], [b]) => a - b).map(([i]) => rows[i]) });
    recovery.archive.push({ file, sourceSha256: sha256(bytes), kind: 'archive', evidence: rows[claimIndex] });
  }
  for (const name of ['notification-default', 'notification-x6', 'lost-bounce-default', 'lost-bounce-x6']) {
    const output: Output = one(holder.receipt.outputs.filter((o: Output) => o.path === `captures/${name}.json`), name);
    const file = join(holderRun, output.path), bytes = readFileSync(file), rows: Row[] = JSON.parse(bytes.toString('utf8')).transactions;
    const txs = rows.map(row => verifyLaunchpadTransaction(row)), claim = one(txs.filter(t => t.succeeded && inOp(t) === JRCM), `${name} JRCM`);
    recovery.holder.push({ file, sourceSha256: sha256(bytes), kind: 'holder', evidence: rows[txs.indexOf(claim)] });
  }
  const write = (name: string, value: unknown) => { const zipped = gzipSync(Buffer.from(JSON.stringify(value)), { level: 9 }); writeFileSync(join(fixture, name), zipped); return sha256(zipped); };
  const businessSha256 = write('archive-business-originals.json.gz', { schema: 'tonswap-launchpad-archive-business-originals-v1',
    qualification: 'Selected unchanged original native transactions: the claim initiator\'s CLMA dispatch and its whole trace (CLMA, debit, credit, notification, excess), and the last SaleFactory, T3 root and project root transactions before the claim. Producer completion, source lock and log digests retained; no complete history or public consensus claim.',
    producers: { archive: producers.archive }, cases: business });
  const recoverySha256 = write('recovery-accounting-originals.json.gz', { schema: 'tonswap-launchpad-recovery-accounting-originals-v1',
    qualification: 'Exact selected original transaction and before/after account cells from production-holder JRCM and native overflow CLMA. Helper-only accounting qualification; source heads and proof masterchain wrappers remain sandbox mocks. No cash qualification.',
    producers, cases: [...recovery.holder, ...recovery.archive] });
  repin('ledger-current-launchpad-archive-test.ts', /assert\.equal\(sha\(bytes\), '[0-9a-f]{64}'\);/, `assert.equal(sha(bytes), '${businessSha256}');`);
  repin('ledger-current-launchpad-recovery-test.ts', /assert\.equal\(createHash\('sha256'\)\.update\(bytes\)\.digest\('hex'\), '[0-9a-f]{64}'\);/,
    `assert.equal(createHash('sha256').update(bytes).digest('hex'), '${recoverySha256}');`);
  return { businessSha256, recoverySha256, businessTransactions: business.map((c: any) => c.transactions.length) };
}

function copyBytes(path: string, bytes: Buffer) {
  const { mkdirSync } = require('node:fs') as typeof import('node:fs');
  mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, bytes);
}

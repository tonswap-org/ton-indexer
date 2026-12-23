import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';
import { poolStrings, sha256, writeGzipJson } from './pool';
import { json, readRun, resetFixture } from './packRun';

/**
 * The capture-producer corpora (current-perps-native, current-options-native) retain a producer receipt
 * `tonswap-current-<name>-capture-producer-v1` and a source inventory `tonswap-current-<name>-producer-source-v1`.
 * Both are derived here from the generic runner's completion receipt and source lock, which hold the same facts:
 * the suites, the exit code, the unchanged source closure, every capture digest and the log digest.
 */
export function captureProducerReceipt(run: string, name: string, manifestSha256: string, qualification: string) {
  const r = readRun(run);
  const captures = r.receipt.outputs.filter((o: any) => /^captures\/[^/]+\.json$/.test(o.path));
  assert.equal(captures.length, r.receipt.outputs.length, 'every output is a capture');
  const inventory = Buffer.from(json({ schema: `tonswap-current-${name}-producer-source-v1`,
    qualification: 'Pre-run static local source closure, package locks, the contracts build and its compiler inputs, and the pinned native executor. Installed node_modules are reused and are not independently locked. Source paths are retained as identity only.',
    files: r.lock.files.map((f: any) => ({ path: f.path, retained: f.snapshot, sha256: f.sha256, bytes: f.bytes })) }));
  const suites = r.receipt.command.filter((arg: string) => /^tests\/.+\.test\.ts$/.test(arg));
  const tests = Number(/^\s+Tests\s+(\d+) passed \(\d+\)$/m.exec(r.log.toString())?.[1]);
  assert(suites.length > 0 && tests > 0, 'producer suites and passed test count');
  const artifacts: Record<string, string> = { 'producer.log': sha256(r.log), 'source-inventory.json': sha256(inventory) };
  // Every retained copy (the pinned worker executable is locked by identity only, without a copy).
  for (const f of r.lock.files) if (f.snapshot) artifacts[f.snapshot] = f.sha256;
  for (const o of captures) artifacts[o.path] = o.sha256;
  const receipt = Buffer.from(json({ schema: `tonswap-current-${name}-capture-producer-v1`, completed: r.receipt.exitCode === 0, exitCode: r.receipt.exitCode,
    suites, tests, sourcePrePostEqual: r.receipt.changedSources.length === 0, manifestSha256, captureCount: captures.length, qualification,
    runnerReceiptSha256: sha256(r.receiptBytes), sourceLockSha256: r.receipt.sourceLockSha256, startedAt: r.receipt.startedAt, completedAt: r.receipt.completedAt,
    artifacts: Object.fromEntries(Object.entries(artifacts).sort(([a], [b]) => a.localeCompare(b))) }));
  return { r, captures, receipt, inventory, tests };
}

const QUALIFICATION = 'Original transactions and account boundaries produced by the pinned native executor; same-head observations and release ID are explicit sandbox mocks. The source closure was locked before execution and unchanged after. No public deployment or consensus proof. The source inventory records its installed-module limitation.';

/** current-options-native: one brotli file per capture plus index.json (tonswap-current-options-fixtures-v1). */
export function packOptions(run: string, fixture: string, manifestSha256: string) {
  const p = captureProducerReceipt(run, 'options', manifestSha256, QUALIFICATION);
  resetFixture(fixture);
  writeFileSync(join(fixture, 'producer-receipt.json'), p.receipt); writeFileSync(join(fixture, 'source-inventory.json'), p.inventory);
  writeFileSync(join(fixture, 'producer.log'), p.r.log);
  const files = p.captures.map((o: any) => {
    const original = readFileSync(join(run, o.path)), originalFile = o.path.slice('captures/'.length), file = `${originalFile}.br`;
    const compressed = brotliCompressSync(original, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: original.length } });
    writeFileSync(join(fixture, file), compressed);
    return { file, sha256: sha256(compressed), originalFile, originalSha256: sha256(original), originalBytes: original.length };
  });
  const index = { schema: 'tonswap-current-options-fixtures-v1',
    qualification: 'Unmodified original native capture JSON compressed losslessly. The producer receipt and the static source inventory are retained separately. Head/release envelopes are explicit sandbox mocks, not consensus proof. Contract source closures and compiler BOCs are portable in current-capture-build.',
    manifestSha256, producerReceiptSha256: sha256(p.receipt), sourceInventorySha256: sha256(p.inventory), logSha256: sha256(p.r.log), files };
  writeFileSync(join(fixture, 'index.json'), json(index));
  return { indexSha256: sha256(Buffer.from(json(index))), tests: p.tests, captures: files.length };
}

/** current-perps-native: pooled originals.json.gz plus index.json (tonswap-current-perps-fixtures-v1). The loader re-serializes compactly. */
export function packPerps(run: string, fixture: string, manifestSha256: string) {
  const p = captureProducerReceipt(run, 'perps', manifestSha256, QUALIFICATION);
  resetFixture(fixture);
  writeFileSync(join(fixture, 'producer-receipt.json'), p.receipt); writeFileSync(join(fixture, 'source-inventory.json'), p.inventory);
  writeFileSync(join(fixture, 'producer.log'), p.r.log);
  const rows: { file: string; bytes: Buffer; capture: unknown }[] = p.captures.map((o: any) => {
    const bytes = readFileSync(join(run, o.path)), capture = JSON.parse(bytes.toString('utf8'));
    assert(Buffer.from(JSON.stringify(capture)).equals(bytes), `${o.path}: capture bytes are the compact JSON the loader re-serializes`);
    return { file: o.path.slice('captures/'.length), bytes, capture };
  });
  const { strings, pooled } = poolStrings(rows.map(row => row.capture));
  const pooledSha256 = writeGzipJson(join(fixture, 'originals.json.gz'), { schema: 'tonswap-current-perps-originals-pooled-v1', strings,
    cases: rows.map((row, i) => ({ file: row.file, capture: pooled[i] })) });
  const index = { schema: 'tonswap-current-perps-fixtures-v1', manifestSha256, producerReceiptSha256: sha256(p.receipt), logSha256: sha256(p.r.log),
    sourceInventorySha256: sha256(p.inventory), files: rows.map(row => ({ originalFile: row.file, originalBytes: row.bytes.length, originalSha256: sha256(row.bytes) })),
    pooledFile: 'originals.json.gz', pooledSha256 };
  writeFileSync(join(fixture, 'index.json'), json(index));
  return { indexSha256: sha256(Buffer.from(json(index))), tests: p.tests, captures: rows.length };
}

/** current-wallet-transfer (`current-native-wallet-transfer-fixtures-v1`): web tests/wire/parity.wallet.test.ts. The index
 * embeds the runner's completion receipt and source lock; each capture is kept losslessly as brotli. */
export function packWalletTransfer(run: string, fixture: string) {
  const r = readRun(run);
  assert.equal(r.receipt.schema, 'wallet-transfer-native-run-v1'); assert.equal(r.lock.schema, 'wallet-transfer-source-lock-v1');
  resetFixture(fixture);
  const files = r.receipt.outputs.map((o: any) => {
    assert.match(o.path, /^captures\/wallet-transfer-[^/]+\.json$/);
    const original = readFileSync(join(run, o.path)), file = `${o.path.slice('captures/'.length)}.br`;
    const compressed = brotliCompressSync(original, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: original.length } });
    writeFileSync(join(fixture, file), compressed);
    return { file, sha256: sha256(compressed), bytes: compressed.length, originalSha256: sha256(original), originalBytes: original.length };
  });
  const index = { schema: 'current-native-wallet-transfer-fixtures-v1',
    scope: 'Lossless original current native VM captures. Sandbox release/head adapter; no public deployment, ordinary business ledger or live wallet qualification. Current treasury setup replacements are excluded from graph acceptance.',
    completion: r.receipt, completionSha256: sha256(r.receiptBytes), sourceLockSha256: sha256(r.lockBytes), sourceLock: r.lock, files };
  writeFileSync(join(fixture, 'index.json'), json(index));
  return { indexSha256: sha256(Buffer.from(json(index))), captures: files.length };
}

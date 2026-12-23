import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { poolStrings, readCaptures, sha256, writeGzipJson } from './pool';
import { recordedPath } from '../support/recordedPath';

/** A producer run directory: captures in `captures/` (or the directory itself), `completion.json` and `source-lock.json` when the runner wrote them. */
export function runReceipt(run: string) {
  const completion = join(run, 'completion.json'), lock = join(run, 'source-lock.json');
  return {
    sourceReceiptPath: existsSync(completion) ? recordedPath(completion) : null,
    sourceReceiptSha256: existsSync(completion) ? sha256(readFileSync(completion)) : null,
    sourceLockSha256: existsSync(lock) ? sha256(readFileSync(lock)) : null,
    receipt: existsSync(completion) ? JSON.parse(readFileSync(completion, 'utf8')) : null,
  };
}

const capturesOf = (run: string) => existsSync(join(run, 'captures')) ? join(run, 'captures') : run;

/** spot-originals.json.gz: the eight direct Spot captures of tests/wire/parity.spot.test.ts. */
export function packSpotOriginals(run: string, output: string) {
  const r = runReceipt(run), rows = readCaptures(capturesOf(run), f => f.startsWith('spot-'));
  assert.equal(rows.length, 8, 'eight Spot captures');
  const { strings, pooled } = poolStrings(rows.map(x => ({ file: x.file, sourceSha256: x.sha256, ...x.capture })));
  return writeGzipJson(output, { schema: 'tonswap-current-dlmm-spot-originals-pooled-v1', sourceReceiptPath: r.sourceReceiptPath,
    sourceReceiptSha256: r.sourceReceiptSha256, sourceLockSha256: r.sourceLockSha256, strings, cases: pooled });
}

/** order-originals.json.gz: the twelve Order/TWAP captures of tests/wire/currentOrderLedger.native.test.ts. */
export function packOrderOriginals(run: string, output: string) {
  const r = runReceipt(run), rows = readCaptures(capturesOf(run), f => f.startsWith('order-'));
  assert.equal(rows.length, 12, 'twelve Order captures');
  const { strings, pooled } = poolStrings(rows.map(x => ({ ...x.capture, file: x.file, sourcePath: recordedPath(x.path), sourceSha256: x.sha256 })));
  return writeGzipJson(output, { schema: 'tonswap-current-dlmm-order-originals-pooled-v1', sourceReceiptSha256: r.sourceReceiptSha256,
    sourceLockSha256: r.sourceLockSha256, strings, cases: pooled });
}

/** order-bounce-originals.json.gz: the Orders of the same suite whose own input wallet refused a slice transfer, X side
 * (bounced-order-1-bounced) and T3 side, the bounce heard (bounced-order-0-t3-bounced) or never sent (bounced-order-0-t3-unheard),
 * and the T3-side Order a pool answered after it closed (bounced-order-0-late-executed), default and x6; kept apart so the
 * twelve ordinary Orders stay the market and bucket inputs. */
export function packOrderBounceOriginals(run: string, output: string) {
  const r = runReceipt(run), rows = readCaptures(capturesOf(run), f => f.startsWith('bounced-order-'));
  assert.deepEqual(rows.map(x => x.file).sort(), ['t3-bounced', 't3-unheard', 'late-executed', 'bounced'].flatMap(mode =>
    ['default', 'x6'].map(config => `bounced-order-${mode === 'bounced' ? 1 : 0}-${mode}-${config}.json`)).sort(), 'the eight refused or late Order captures');
  const { strings, pooled } = poolStrings(rows.map(x => ({ ...x.capture, file: x.file, sourcePath: recordedPath(x.path), sourceSha256: x.sha256 })));
  return writeGzipJson(output, { schema: 'tonswap-current-dlmm-order-originals-pooled-v1', sourceReceiptSha256: r.sourceReceiptSha256,
    sourceLockSha256: r.sourceLockSha256, strings, cases: pooled });
}

/** market-originals.json.gz: the Order and Spot captures of one deployment (explicit on-chain T3 decimals). */
export function packMarketOriginals(orderRun: string, spotRun: string, output: string) {
  const rows = [...readCaptures(capturesOf(orderRun), f => f.startsWith('order-')), ...readCaptures(capturesOf(spotRun), f => f.startsWith('spot-'))];
  assert.equal(rows.length, 20, 'twelve Order and eight Spot captures');
  const receipts = [runReceipt(orderRun), runReceipt(spotRun)];
  const { strings, pooled } = poolStrings(rows.map(x => ({ ...x.capture, file: x.file, sourcePath: recordedPath(x.path), sourceSha256: x.sha256 })), 40);
  return writeGzipJson(output, { schema: 'tonswap-current-dlmm-market-originals-pooled-v1',
    scope: 'Original production native execution cells. T3 decimals as the deployment writes them on chain. Mock archive block brackets remain synthetic, not public consensus.',
    producerReceipt: receipts.map(x => x.receipt), sourceLockSha256: receipts.map(x => x.sourceLockSha256), strings, cases: pooled });
}

/** pool-recovery-originals.json.gz: the default/x6 withdrawals whose T3 payout a frozen owner wallet refused into a
 * T3WalletRecord account, before (failed) and after (delivered) the record's retry. */
export function packPoolRecoveryOriginals(run: string, output: string) {
  const rows = readCaptures(capturesOf(run), f => f.startsWith('remove-retry-'));
  assert.deepEqual(rows.map(x => x.file).sort(), ['delivered', 'failed'].flatMap(stage => ['default', 'x6'].map(fee => `remove-retry-record-${stage}-${fee}.json`)),
    'the record retry withdrawals, failed and delivered');
  const { strings, pooled } = poolStrings(rows.map(x => ({ file: x.file, sourceSha256: x.sha256, sourcePath: recordedPath(x.path), ...x.capture })), 100);
  return writeGzipJson(output, { schema: 'tonswap-current-dlmm-recovery-originals-pooled-v1',
    scope: 'Unchanged original native capture fields; synthetic consensus adapter, production Hub/wallet bytecode. Full original setup boundaries retained.', cases: pooled, strings });
}

/** The plain withdrawal and both refused adds whose full original histories pool-history-originals.json.gz keeps. */
export const POOL_HISTORY_CASES = ['remove-default.json', 'add-refused-0-default.json', 'add-refused-1-default.json'];

/**
 * pool-history-originals.json.gz: the complete original native histories (owner, wallets, pool, Hub and setup) of a
 * plain withdrawal and of a refused add on each side; pool-operations keeps only each operation's own evidence.
 */
export function packPoolHistoryOriginals(run: string, output: string) {
  const r = runReceipt(run), rows = readCaptures(capturesOf(run), f => POOL_HISTORY_CASES.includes(f));
  assert.deepEqual(rows.map(x => x.file).sort(), [...POOL_HISTORY_CASES].sort(), 'the plain withdrawal and both refused adds');
  const { strings, pooled } = poolStrings(rows.map(x => ({ file: x.file, sourceSha256: x.sha256, sourcePath: recordedPath(x.path), ...x.capture })), 100);
  return writeGzipJson(output, { schema: 'tonswap-current-dlmm-history-originals-pooled-v1', sourceReceiptSha256: r.sourceReceiptSha256,
    sourceLockSha256: r.sourceLockSha256,
    scope: 'Unchanged original native capture fields with complete setup and operation histories; synthetic consensus adapter, production Hub/wallet bytecode.',
    cases: pooled, strings });
}

/** pool-operations.json.gz: the 26 pool cases of the collector (current-pool-operation-evidence-test.ts <captures> <output>). */
export function packPoolOperations(collectors: string[], output: string) {
  const cases: any[] = [], sources: any[] = [];
  for (const path of collectors) {
    const bytes = readFileSync(path), c = JSON.parse(bytes.toString('utf8'));
    assert.equal(c.schema, 'tonswap-native-pool-collector-test-v1');
    sources.push({ path: recordedPath(path), sha256: sha256(bytes), qualification: c.qualification });
    for (const x of c.cases) cases.push({ file: x.file, sourceSha256: x.sourceSha256, request: x.request, binding: x.binding, nativeHead: x.nativeHead, response: x.response });
  }
  const order = ['add-0', 'add-1', 'add-refused-0', 'add-refused-1', 'farm-claim', 'farm-create', 'farm-refund', 'remove', 'remove-retry-record-failed', 'remove-retry-record-delivered', 'public-outside-add-0', 'public-outside-add-1', 'public-outside-remove-0'];
  const rank = (file: string) => order.indexOf(file.replace(/-(default|x6)\.json$/, ''));
  cases.sort((a, b) => rank(a.file) - rank(b.file) || a.file.localeCompare(b.file));
  assert(cases.every(c => rank(c.file) >= 0), 'only the maintained pool cases');
  assert.equal(cases.length, 2 * order.length, 'every maintained pool case in both fee profiles');
  const { strings, pooled } = poolStrings(cases, 100);
  return writeGzipJson(output, { schema: 'tonswap-native-pool-claims-pooled-v1', sources, strings, cases: pooled });
}

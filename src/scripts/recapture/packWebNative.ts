import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants as zlib, gzipSync } from 'node:zlib';
import { Cell, loadShardAccount, loadTransaction } from '@ton/core';
import { decodeSwap } from '../../ledger/currentDlmmState';
import { decodeJettonTransfer } from '../../utils/txClassifier';
import { poolStrings, sha256, writeGzipJson } from './pool';
import { recordedPath } from '../support/recordedPath';
import { validateCurrentDlmmMarketProjection } from '../../ledger/currentDlmmMarketProjection';
import { marketProjectionFingerprint, validateMarketProjection } from '../../ledger/marketStore';
import { projectOwnerLedger } from '../../ledger/project';
import { currentDlmmFixtureBinding } from '../support/currentDlmmFixture';
import { currentDlmmLedgerInput } from '../support/currentDlmmLedger';
import { currentDlmmMarketFixture } from '../support/currentDlmmMarketFixture';

/**
 * Web fixtures packed from this run's producer captures and indexer collector exports (tonswap_web tests/fixtures and
 * e2e/fixtures): the coordinator routes, the native wallet transfers, the Options native and backend evidence, and the
 * release manifests the unit and browser suites install. The web loaders define the formats; every case is an
 * unchanged capture or collector record, reduced only by dropping fields the web never reads.
 */
export type WebNativePack = { web: string; root: string; runs: (name: string) => string };

const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const completed = (run: string) => {
  const completion = json(join(run, 'completion.json'));
  assert.equal(completion.exitCode, 0, `${run}: completed`); assert.deepEqual(completion.changedSources, [], `${run}: unchanged sources`);
  return completion;
};
const output = (completion: any, run: string, file: string) => {
  const bytes = readFileSync(join(run, 'captures', file)), digest = sha256(bytes);
  assert.equal(completion.outputs.find((o: { path: string }) => o.path === `captures/${file}`)?.sha256, digest, `${file}: completion receipt`);
  return { bytes, digest, capture: JSON.parse(bytes.toString('utf8')) };
};

/** t3-burn-record: the record-account burn recovery captures of tests/wire/t3BurnRecord.native.test.ts, byte for byte. */
export function packWebT3BurnRecord(o: WebNativePack) {
  const run = o.runs('t3-burn-record'), completion = completed(run), dir = join(o.web, 'tests/fixtures/t3-burn-record');
  const files = readdirSync(join(run, 'captures')).sort();
  assert.deepEqual(files, ['failed-default.json.gz', 'failed-x6.json.gz', 'restored-default.json.gz', 'restored-x6.json.gz']);
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  const digests: Record<string, string> = {};
  for (const file of files) {
    const bytes = readFileSync(join(run, 'captures', file)); digests[file] = sha256(bytes);
    assert.equal(completion.outputs.find((x: { path: string }) => x.path === `captures/${file}`)?.sha256, digests[file], `${file}: completion receipt`);
    writeFileSync(join(dir, file), bytes);
  }
  return digests;
}

/** Preserve the case order used by the web's native Perps evidence tests. */
export function packWebPerps(o: WebNativePack, producerCommit: string) {
  const run = o.runs('perps');
  const receipt = completed(run);
  const modes = ['open', 'increase', 'addMargin', 'removeMargin', 'close', 'refund', 'refusal', 'funding',
    'retry-failed', 'retry-paid', 'owed-before-claim', 'owed-paid', 'profit-paid',
    'profit-riskOwed-close', 'profit-riskOwed-paid', 'profit-settleRetry-close', 'profit-settleRetry-paid',
    'incoming-failed', 'incoming-refunded', 'profit-riskRetry-close',
    'profit-riskRetry-failed-records', 'profit-riskRetry-paid'];
  const rows = modes.flatMap(kind => ['default', 'x6'].map(config => {
    const source = kind === 'profit-paid' ? 'profit-plain-paid' : kind;
    const { capture } = output(receipt, run, `${source}-${config}.json`);
    const { request, binding, scope, transactions } = capture;
    assert(request && binding.activityRelay && Array.isArray(transactions) && transactions.length, `${kind}-${config}: release-bound originals`);
    return { request, binding, scope, transactions, kind, config };
  }));
  const { strings, pooled } = poolStrings(rows);
  const file = join(o.web, 'tests/fixtures/fresh-perps/native-operation-evidence.json.gz');
  return writeGzipJson(file, { schema: 'tonswap-native-perps-originals-v1',
    scope: 'Original execution cells with synthetic sandbox block identities. Full account and getter snapshots are in the producer package.',
    producer: producerCommit, strings, entries: pooled });
}

/** e2e/fixtures/perps-native-transport (e2e/fixtures/perps-transport.ts): the Perps producer's default-configuration open
 * and close captures, unchanged and brotli-compressed, and index.json with the digest of each file and of its original. */
export function packWebPerpsTransport(o: WebNativePack) {
  const run = o.runs('perps'), completion = completed(run), dir = join(o.web, 'e2e/fixtures/perps-native-transport');
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  const files = ['open-default', 'close-default'].map(name => {
    const { bytes, digest } = output(completion, run, `${name}.json`);
    const compressed = brotliCompressSync(bytes, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: bytes.length } });
    writeFileSync(join(dir, `${name}.json.br`), compressed);
    return { name: `${name}.json.br`, sha256: sha256(compressed), originalSha256: digest };
  });
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ scope: 'Unchanged native original captures. Browser HTTP tests use a declared synthetic head/time and release adapter, not public deployment proof.', files }, null, 2) + '\n');
  return { files };
}

/** The pool operations tests/helpers/currentLiquidity.ts reads, as liquidity producer capture names (tests/wire/parity.liquidity.test.ts). */
export const POOL_EVIDENCE_CAPTURE = /^((add|add-refused)-[01]|farm-(claim|create|refund)|remove)-(default|x6)\.json$/;
type PoolTransaction = { account: string; transactionBoc: string; beforeShardAccountBoc: string; afterShardAccountBoc: string };

/** fresh-pools/native-evidence.json.gz: every add, refused add, farm and remove capture of the liquidity producer with the
 * request, binding and time the web reads; each original transaction with its boundaries is stored once, under the
 * sha256 of its BOC text. */
export function packWebPoolEvidence(o: WebNativePack) {
  const run = o.runs('liquidity'), completion = completed(run);
  const files = readdirSync(join(run, 'captures')).filter(file => POOL_EVIDENCE_CAPTURE.test(file)).sort();
  assert.equal(files.length, 16, 'every pool operation in both configurations');
  const transactions: Record<string, PoolTransaction> = {};
  const cases = files.map(file => {
    const { capture } = output(completion, run, file);
    assert.equal(capture.schema, 'tonswap-browser-pools-native-evidence-v1', `${file}: a pool evidence capture`);
    return { name: file.slice(0, -'.json'.length), request: capture.request, binding: capture.binding, unixTime: capture.unixTime,
      transactions: capture.transactions.map(({ account, transactionBoc, beforeShardAccountBoc, afterShardAccountBoc }: PoolTransaction) => {
        const id = sha256(transactionBoc), row = { account, transactionBoc, beforeShardAccountBoc, afterShardAccountBoc };
        if (transactions[id]) assert.deepEqual(transactions[id], row, `${file}: one transaction, one set of boundaries`);
        transactions[id] = row;
        return id;
      }) };
  });
  const file = join(o.web, 'tests/fixtures/fresh-pools/native-evidence.json.gz');
  mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, gzipSync(Buffer.from(JSON.stringify({ cases, transactions })), { level: 9 }));
  return { cases: cases.length, transactions: Object.keys(transactions).length, sha256: sha256(readFileSync(file)) };
}

/** The generation tests/fixtures/currentTaxMarket.json.gz assigns its single synthetic publication. */
export const TAX_MARKET_GENERATION = '11111111-2222-3333-4444-555555555555';

/**
 * The tax corpus of one delivered market swap, the market producer's spot-0-success-default capture:
 * - tests/fixtures/currentTaxMarket.json.gz: the page the indexer's market store serves for it, from the projection of
 *   currentDlmmMarketFixture (synthetic archive transport over the unchanged original ShardAccounts) with the coverage
 *   PostgresMarketStore.publish records, published under TAX_MARKET_GENERATION once its last dependency was checked;
 * - the marketSwapDelivered case of tests/fixtures/currentTaxDlmm.json: the owner's ledger event of the same swap
 *   (projectOwnerLedger over currentDlmmLedgerInput), so the market valuation tests bind one execution to its own event.
 */
export async function packWebTaxMarket(o: WebNativePack) {
  const run = o.runs('market'), completion = completed(run), file = 'spot-0-success-default.json';
  const { digest, capture } = output(completion, run, file), source = `market/captures/${file}`;
  const indexer = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { cwd: __dirname }).toString().trim();
  const projection = currentDlmmMarketFixture({ ...capture, file }).projection;
  validateCurrentDlmmMarketProjection(projection); validateMarketProjection(projection);
  const { observations, candidates, ...rest } = projection;
  assert(observations.length > 0, `${source}: a market observation`);
  const candidateCounts = { settled: 0, refunded: 0, unresolved: 0 };
  for (const c of candidates) candidateCounts[c.status]++;
  const publishedAt = new Date(Math.max(...rest.dependencies.map(d => Date.parse(d.checkedThrough)))).toISOString();
  const page = { network: rest.binding.network, pool: rest.binding.pool, nextCursor: null,
    coverage: { ...rest, generation: TAX_MARKET_GENERATION, fingerprint: marketProjectionFingerprint(projection), publishedAt, candidateCounts, totalObservations: observations.length },
    observations: [...observations].sort((a, b) => a.executionUtime - b.executionUtime || a.id.localeCompare(b.id)) };
  const market = join(o.web, 'tests/fixtures/currentTaxMarket.json.gz');
  writeFileSync(market, gzipSync(Buffer.from(JSON.stringify({ source: { indexer, file: source, sha256: digest,
    scope: 'Original projected localnet observation, synthetic block archive transport and publication generation.' }, page })), { level: 9 }));
  const ledger = await projectOwnerLedger(currentDlmmLedgerInput(currentDlmmFixtureBinding(capture), capture.request.owner, capture.completeTransactions));
  const swaps = ledger.events.filter(e => e.kind === 'swap' && e.settlement?.currentDlmm?.kind === 'swap' && e.settlement.currentDlmm.outcome === 'delivered');
  assert.equal(swaps.length, 1, `${source}: one delivered swap in the owner's ledger`);
  const event = JSON.parse(JSON.stringify(swaps[0], (_key, value) => typeof value === 'bigint' ? value.toString() : value));
  const debit = page.observations[0].input.debit;
  assert(event.movements.some((m: any) => m.evidence.transactions?.some((t: any) => t.account === debit.account && String(t.lt) === String(debit.lt))),
    `${source}: the event moves the observation's input debit`);
  const dlmm = join(o.web, 'tests/fixtures/currentTaxDlmm.json'), cases = JSON.parse(readFileSync(dlmm, 'utf8'));
  cases.cases.marketSwapDelivered = { file: source, sha256: digest, indexer, source: `recapture run ${source}`,
    generator: 'currentDlmmFixtureBinding(capture) + currentDlmmLedgerInput(binding, owner, completeTransactions) + projectOwnerLedger; the one delivered swap event',
    command: 'ton-indexer npm run recapture (src/scripts/recapture/packWebNative.ts packWebTaxMarket)', event };
  writeFileSync(dlmm, JSON.stringify(cases));
  return { observations: observations.length, market: sha256(readFileSync(market)), dlmm: sha256(readFileSync(dlmm)) };
}

/** The route modes in the order the web tests index them (currentSpotRouteFixture(3) is second-refund default,
 * currentSpotRouteFixture(6) success default); the coordinator refund comes last so those indices hold. */
export const ROUTE_MODES = ['first-refund', 'second-refund', 'success', 'coordinator-refund'] as const;
const ROUTE_CONFIGS = ['default', 'stress', 'x6'] as const;
const ROUTE_WEB_FIELDS = ['mode', 'config', 'manifest', 'pending', 'binding', 'unixTime', 'transactions', 'currentAccounts', 'expected', 'outcome'];

/** current-route/physical.json.gz: every capture of the route producer (tests/wire/currentSpotRoute.native.test.ts), with
 * the fields tests/helpers/currentSpotRouteFixture.ts reads, and the run's source lock, completion and original digests. */
export function packWebRoute(o: WebNativePack) {
  const run = o.runs('route'), completion = completed(run);
  const files = readdirSync(join(run, 'captures')).filter(file => /^route-.*\.json$/.test(file));
  const order = (file: string) => { const m = /^route-(.+)-(default|stress|x6)\.json$/.exec(file); assert(m, file);
    const mode = ROUTE_MODES.indexOf(m[1] as typeof ROUTE_MODES[number]), config = ROUTE_CONFIGS.indexOf(m[2] as typeof ROUTE_CONFIGS[number]);
    assert(mode >= 0 && config >= 0, file); return mode * ROUTE_CONFIGS.length + config; };
  assert.equal(files.length, ROUTE_MODES.length * ROUTE_CONFIGS.length, 'every route mode in every configuration');
  const cases = files.map(file => ({ file, ...output(completion, run, file) })).sort((a, b) => order(a.file) - order(b.file));
  const physical = { schema: 'tonswap-current-route-physical-v1',
    producer: { sourceLockSha256: sha256(readFileSync(join(run, 'source-lock.json'))), completionSha256: sha256(readFileSync(join(run, 'completion.json'))),
      originals: [...cases].sort((a, b) => a.file.localeCompare(b.file)).map(c => ({ file: c.file, sha256: c.digest })) },
    cases: cases.map(({ file, capture }) => Object.fromEntries(ROUTE_WEB_FIELDS.map(field => { assert(Object.hasOwn(capture, field), `${file}: ${field}`); return [field, capture[field]]; }))) };
  const file = join(o.web, 'tests/fixtures/current-route/physical.json.gz');
  mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, gzipSync(Buffer.from(JSON.stringify(physical)), { level: 9 }));
  return { cases: cases.length, order: cases.map(c => c.file), sha256: sha256(readFileSync(file)) };
}

/** current-wallet-transfer: the indexer wallet-transfer collector's export over the wallet producer's two captures
 * (tests/wire/parity.wallet.test.ts), brotli-compressed, and index.json with its digests and the run's receipts. */
export function packWebWalletTransfer(o: WebNativePack) {
  const run = o.runs('wallet'), completion = completed(run), dir = join(o.web, 'tests/fixtures/current-wallet-transfer');
  const original = readFileSync(join(o.root, 'collectors', 'wallet-transfer.json')), exported = JSON.parse(original.toString('utf8'));
  assert.equal(exported.schema, 'current-wallet-transfer-collector-native-v1');
  const files = readdirSync(join(run, 'captures')).filter(file => /^wallet-transfer-.*\.json$/.test(file)).sort();
  assert.deepEqual(files, ['wallet-transfer-default.json', 'wallet-transfer-x6.json']);
  const captures = files.map(file => ({ file, sha256: output(completion, run, file).digest }));
  for (const c of exported.cases) assert.equal(c.sourceSha256, captures.find(x => x.file === c.file)?.sha256, `${c.file}: collector source`);
  const compressed = brotliCompressSync(original, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: original.length } });
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'collector.json.br'), compressed);
  const index = { schema: 'current-native-wallet-transfer-browser-fixture-v1', file: 'collector.json.br', sha256: sha256(compressed), bytes: compressed.length,
    originalSha256: sha256(original), originalBytes: original.length, completionSha256: sha256(readFileSync(join(run, 'completion.json'))),
    sourceLockSha256: sha256(readFileSync(join(run, 'source-lock.json'))), captures };
  writeFileSync(join(dir, 'index.json'), JSON.stringify(index, null, 2) + '\n');
  return { cases: exported.cases.length, sha256: index.sha256 };
}

/**
 * fresh-options: native-evidence.json.gz holds each Options operation capture (tests/wire/parity.options*.test.ts) without
 * its account-complete history, named by its source digest; backend-evidence.json.gz the operation collector's exact
 * operation-evidence response over each of them, with the capture's binding, request, transactions and time.
 */
export function packWebOptions(o: WebNativePack) {
  const run = o.runs('options'), completion = completed(run), dir = join(o.web, 'tests/fixtures/fresh-options');
  const files = readdirSync(join(run, 'captures')).filter(file => file.endsWith('.json')).sort();
  const captures = new Map(files.map(file => [file, output(completion, run, file)]));
  const native = files.map(file => {
    const { capture, digest } = captures.get(file)!, { completeTransactions: _complete, ...kept } = capture;
    assert.equal(capture.schema, 'tonswap-browser-options-native-evidence-v1', file); assert.equal(`${capture.name}.json`, file);
    return { ...kept, source: `runs/options/captures/${file}`, sourceSha256: digest };
  });
  const exported = json(join(o.root, 'collectors', 'options-operations.json'));
  assert.equal(exported.schema, 'tonswap-native-options-collector-test-v1', 'options-operations.json');
  const operationCases = exported.cases as any[];
  const backend = files.map(file => {
    const c = operationCases.filter(x => x.file === file), { capture, digest } = captures.get(file)!;
    assert.equal(c.length, 1, `${file}: one operation response`);
    assert.equal(c[0].sourceSha256, digest); assert.equal(c[0].response.schema, 'tonswap-options-operation-evidence-v1');
    return { file, source: `runs/options/captures/${file}`, sourceSha256: digest, binding: capture.binding, request: capture.request, unixTime: capture.unixTime,
      transactions: capture.transactions, response: c[0].response };
  });
  assert.equal(operationCases.length, files.length, 'the operation collector read every Options capture');
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'native-evidence.json.gz'), gzipSync(Buffer.from(JSON.stringify(native)), { level: 9 }));
  writeFileSync(join(dir, 'backend-evidence.json.gz'), gzipSync(Buffer.from(JSON.stringify(backend)), { level: 9 }));
  return { native: native.length, backend: backend.length, names: native.map(n => n.name) };
}

/** fresh-prices/current-twap.json.gz: the platform DexPrices answers over the platform's native DEX fixtures (webPrices.mts),
 * read from the indexer corpora this run packed. */
export function packWebPrices(o: WebNativePack) {
  const platform = join(__dirname, '../../../services/platform'), file = join(o.web, 'tests/fixtures/fresh-prices/current-twap.json.gz');
  mkdirSync(join(file, '..'), { recursive: true }); rmSync(file, { force: true });
  execFileSync(join(platform, 'node_modules/.bin/tsx'), [join(__dirname, 'webPrices.mts'), file], { cwd: platform, stdio: 'inherit' });
  return { sha256: sha256(readFileSync(file)) };
}

/** The Governance, MerkleClaim and Remint contracts' captures (contracts producers `governance`, `claims`, `remint`). */
export const GOVERNANCE_FAMILIES = { governance: 'Governance', claims: 'MerkleClaim', remint: 'Remint' } as const;
/** The message ops tests/freshGovernanceContracts.test.ts rebuilds (GPRO, GVTE, GADV, MCLM, RMDY, RMRT) or reads as events
 * (GPEV, GVEV, GLEV, MCEV, RMEV). */
const GOVERNANCE_WIRE_OPS = new Set([0x4750524f, 0x47565445, 0x47414456, 0x4d434c4d, 0x524d4459, 0x524d5254, 0x47504556, 0x47564556, 0x474c4556, 0x4d434556, 0x524d4556]);
/** The inbound op whose transaction's storage before and after is a state row: a proposal, a claim, a remint day. */
const GOVERNANCE_STATE_OPS: Record<keyof typeof GOVERNANCE_FAMILIES, number> = { governance: 0x4750524f, claims: 0x4d434c4d, remint: 0x524d4459 };
const bodyOp = (boc: string) => { const s = Cell.fromBase64(boc).beginParse(); return s.remainingBits >= 32 ? s.loadUint(32) : null; };

/**
 * fresh-governance/captured-wires.json: from every case of the three contracts captures, in case and transaction order,
 * each inbound or outbound message body of the family contract (the account running the release code) whose op the web
 * rebuilds or reads as an event, once per body hash; and the family contract's storage before and after each
 * proposal, claim and remint-day transaction.
 */
export function packWebGovernance(o: WebNativePack, codeHash: (target: string) => string) {
  const records: Record<string, unknown>[] = [], states: Record<string, unknown>[] = [], seen = new Set<string>();
  for (const [family, target] of Object.entries(GOVERNANCE_FAMILIES) as [keyof typeof GOVERNANCE_FAMILIES, string][]) {
    const dir = join(o.root, 'contracts', family), cases = readdirSync(dir).filter(file => /^case-\d+\.json$/.test(file)).sort();
    assert(cases.length > 0, `${family}: captures`);
    for (const file of cases) {
      const bytes = readFileSync(join(dir, file)), capture = JSON.parse(bytes.toString('utf8')), source = `contracts/${family}/${file}`, digest = sha256(bytes);
      assert.equal(capture.schema, 'tonswap.factory-original-boundaries.v1', source);
      const mine = (capture.transactions as any[]).filter(t => Cell.fromBase64(t.codeBoc).hash().toString('hex') === codeHash(target));
      assert(mine.length > 0, `${source}: ${target} transactions`); assert.equal(new Set(mine.map(t => t.account)).size, 1, `${source}: one ${target}`);
      for (const t of mine) {
        for (const m of [...(t.incoming ? [t.incoming] : []), ...t.outgoing]) {
          const op = bodyOp(m.bodyBoc);
          if (op === null || !GOVERNANCE_WIRE_OPS.has(op) || seen.has(m.bodyHash)) continue;
          seen.add(m.bodyHash);
          records.push({ family, source, sha256: digest, transactionHash: t.hash, op: op.toString(16).padStart(8, '0'), hash: m.bodyHash, boc: m.bodyBoc });
        }
        if (t.incoming && bodyOp(t.incoming.bodyBoc) === GOVERNANCE_STATE_OPS[family])
          states.push({ family, source, sha256: digest, transactionHash: t.hash, address: t.account, before: t.beforeDataBoc, after: t.afterDataBoc });
      }
    }
    assert(states.some(s => s.family === family), `${family}: state rows`);
  }
  const file = join(o.web, 'tests/fixtures/fresh-governance/captured-wires.json');
  mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, JSON.stringify({ records, states }, null, 2) + '\n');
  return { records: records.length, states: states.length, sha256: sha256(readFileSync(file)) };
}

/** The spot, route and order wire cells the web codecs rebuild or read (services/spotContracts.ts,
 * services/spotOrderContracts.ts): SWP3, SWR3, SWO3, SWE3, RCT3, RTE3, OCRT, OEXE, OCNL, OKPD, OCLD. */
const SPOT_WIRE_OPS = new Set([0x53575033, 0x53575233, 0x53574f33, 0x53574533, 0x52435433, 0x52544533,
  0x4f435254, 0x4f455845, 0x4f434e4c, 0x4f4b5044, 0x4f434c44]);
const SPOT_WIRES_PER_OP = 3;

/**
 * fresh-spot/captured-wires.json: per family, in source, file and transaction order, every cell of every internal inbound
 * and every outbound message body (the body and the cells it references, so a swap payload forwarded inside a jetton
 * transfer counts) whose op the web codecs handle, the first three distinct cells per family and op. An external-in body
 * is never sampled: it is a wallet envelope, not a protocol wire, and carries whole messages, StateInit and contract code
 * included, while each internal message it sends is an out message of the same transaction, whose body is visited. No
 * sampled cell may occur in the code of any capture-build artifact (asserted), so contract code is never taken for a wire. Families: direct spot swaps
 * (the web spot producer), routes (the contracts route capture), immutable orders (the web order producer's lifecycles,
 * then the order-physical producer, whose 'permissionless' corpus is the named-executor TWAP: a keeper, the owner, a keeper) and owed claims (the
 * contracts owed capture). The rule is reconstructed from the October file, whose (family, op) counts it reproduces in
 * shape; a family's record names its file relative to the run directory.
 */
export function packWebSpotWires(o: WebNativePack, buildHash: string) {
  type Row = { hash: string; cell: Cell };
  type Source = { file: string; bytes: Buffer; rows: Row[] };
  const row = (boc: string) => { const cell = Cell.fromBase64(boc); return { hash: cell.hash().toString('hex'), cell }; };
  /** Every transaction a web capture carries (operation, complete history, per case), once, in document order. */
  const transactions = (capture: unknown) => {
    const rows: Row[] = [], seen = new Set<string>();
    const find = (v: any): void => {
      if (Array.isArray(v)) v.forEach(find);
      else if (v && typeof v === 'object') {
        if (typeof v.transactionBoc === 'string') { if (!seen.has(v.transactionBoc)) { seen.add(v.transactionBoc); rows.push(row(v.transactionBoc)); } }
        else Object.values(v).forEach(find);
      }
    };
    find(capture); return rows;
  };
  const webRuns = (...runs: [string, RegExp][]) => (): Source[] => runs.flatMap(([run, pattern]) => {
    const dir = o.runs(run), completion = completed(dir);
    return readdirSync(join(dir, 'captures')).filter(file => pattern.test(file)).sort().map(file => {
      const { bytes, capture } = output(completion, dir, file);
      return { file: `runs/${run}/captures/${file}`, bytes, rows: transactions(capture) };
    });
  });
  const contractsRun = (name: string) => (): Source[] => {
    const dir = join(o.root, 'contracts', name);
    return readdirSync(dir).filter(file => /^case-\d+\.json$/.test(file)).sort().map(file => {
      const bytes = readFileSync(join(dir, file)), capture = JSON.parse(bytes.toString('utf8'));
      assert.equal(capture.schema, 'tonswap.factory-original-boundaries.v1', `${name}/${file}`);
      return { file: `contracts/${name}/${file}`, bytes, rows: (capture.transactions as { boc: string; hash: string }[]).map(t => {
        const r = row(t.boc); assert.equal(r.hash, t.hash, `${name}/${file}: transaction hash`); return r;
      }) };
    });
  };
  const families: { family: string; roots: string[]; files: () => Source[] }[] = [
    { family: 'directSpot', roots: ['runs/spot/captures'], files: webRuns(['spot', /^spot-.*\.json$/]) },
    { family: 'route', roots: ['contracts/route'], files: contractsRun('route') },
    { family: 'orders', roots: ['runs/order/captures', 'runs/order-physical/captures'], files: webRuns(['order', /^order-.*\.json$/], ['order-physical', /\.json$/]) },
    { family: 'owed', roots: ['contracts/owed'], files: contractsRun('owed') },
  ];
  // Every cell of every capture-build artifact's code.
  const code = new Set<string>(), artifacts = join(o.root, 'capture-build', 'artifacts');
  const codeCell = (cell: Cell): void => { const hash = cell.hash().toString('hex'); if (code.has(hash)) return; code.add(hash); cell.refs.forEach(codeCell); };
  for (const file of readdirSync(artifacts).filter(file => file.endsWith('.boc'))) Cell.fromBoc(readFileSync(join(artifacts, file))).forEach(codeCell);
  assert(code.size > 0, 'capture-build artifacts');
  const records: Record<string, unknown>[] = [];
  for (const { family, files } of families) {
    const seen = new Set<string>(), count = new Map<number, number>();
    for (const { file, bytes, rows } of files()) {
      const digest = sha256(bytes);
      for (const row of rows) {
        const tx = loadTransaction(row.cell.beginParse()), bodies = [...(tx.inMessage?.info.type === 'internal' ? [tx.inMessage.body] : []), ...[...tx.outMessages.values()].map(m => m.body)];
        const visit = (cell: Cell) => {
          const op = cell.bits.length >= 32 ? cell.beginParse().preloadUint(32) : null, hash = cell.hash().toString('hex');
          if (op !== null && SPOT_WIRE_OPS.has(op) && !seen.has(hash) && (count.get(op) ?? 0) < SPOT_WIRES_PER_OP) {
            assert(!code.has(hash), `${file}: ${op.toString(16)} cell ${hash} is contract code, not a wire`);
            seen.add(hash); count.set(op, (count.get(op) ?? 0) + 1);
            records.push({ family, sourceFile: file, sourceSha256: digest, transactionHash: row.hash, op: op.toString(16).padStart(8, '0'), hash, boc: cell.toBoc().toString('base64') });
          }
          cell.refs.forEach(visit);
        };
        bodies.forEach(visit);
      }
    }
  }
  const file = join(o.web, 'tests/fixtures/fresh-spot/captured-wires.json');
  writeFileSync(file, JSON.stringify({ buildHash, sourceRoots: families.flatMap(f => f.roots), records }, null, 2) + '\n');
  const ops = (family: string) => [...new Set(records.filter(r => r.family === family).map(r => r.op as string))].sort();
  return { records: records.length, ops: Object.fromEntries(families.map(f => [f.family, ops(f.family)])), sha256: sha256(readFileSync(file)) };
}

/** The web spot producer's cases in the order the web tests index them: per fee profile, the side-0 swap, its refund,
 * the side-1 swap, its refund (currentSpotProofFixture(1) is the side-0 refund of the default profile). */
const SPOT_CASES = ['default', 'x6'].flatMap(config => [0, 1].flatMap(side => ['success', 'refund'].map(mode => `spot-${side}-${mode}-${config}.json`)));
/** Release artifacts a direct-spot physical capture names: the code its accounts run. */
const SPOT_ARTIFACTS = ['DlmmPool', 'DlmmPoolFactory', 'JettonV21Minter', 'JettonV21Wallet', 'T3Hub', 'T3RecoveryProof', 'T3Wallet'];

/**
 * The direct-spot physical capture (web tests/fixtures/fresh-spot/physical.json; the input of the indexer's spot
 * collector test, current-spot-operation-evidence-test.ts) from the web spot producer's captures: per case its
 * operation transactions unchanged, every account's latest state in the complete run as the current accounts, the pool,
 * tokens, market and wallets of the producer's own binding, the swap's minimum from the original request body, the
 * operation's last transaction time as the head time, and the time the producer made the request (submittedAt, ms; a
 * refund case runs after the request's deadline, so its head time is later than the deadline). No native getter answer is carried: the collector test then
 * answers getters from the original storage (its synthetic getter adapter). Artifacts are the capture build's, named
 * relative to the indexer's fixtures directory.
 */
export function spotPhysical(spotRun: string, fixtures: string) {
  const build = JSON.parse(readFileSync(join(fixtures, 'current-capture-build/manifest.json'), 'utf8'));
  const completion = completed(spotRun);
  const now = (rows: { transactionBoc: string }[]) => Math.max(...rows.map(row => loadTransaction(Cell.fromBase64(row.transactionBoc).beginParse()).now));
  let nativeTransactions = 0;
  const cases = SPOT_CASES.map(file => {
    const { capture: c } = output(completion, spotRun, file), side = c.request.side as 0 | 1, identity = c.binding.identity, w = c.binding.wallets;
    assert.equal(file, `spot-${side}-${c.refund ? 'refund' : 'success'}-${c.config}.json`, `${file}: request side, outcome and profile`);
    assert.equal(identity.release.source.build, build.buildHash, `${file}: producer and artifact build`);
    const latest = new Map<string, { lt: bigint; shardAccountBoc: string }>();
    for (const row of c.completeTransactions as { account: string; transactionBoc: string; afterShardAccountBoc: string }[]) {
      const lt = loadTransaction(Cell.fromBase64(row.transactionBoc).beginParse()).lt;
      if (!latest.has(row.account) || latest.get(row.account)!.lt < lt) latest.set(row.account, { lt, shardAccountBoc: row.afterShardAccountBoc });
    }
    nativeTransactions += c.completeTransactions.length;
    const wallets = { owner: side === 0 ? [w.pay.address, w.receive.address] : [w.receive.address, w.pay.address],
      pool: side === 0 ? [w.poolPay.address, w.poolReceive.address] : [w.poolReceive.address, w.poolPay.address] };
    const required = [c.request.pool, identity.t3.root, identity.x.root, c.request.owner, ...wallets.owner, ...wallets.pool];
    for (const address of required) assert(latest.has(address), `${file}: current ${address}`);
    const pool = loadShardAccount(Cell.fromBase64(latest.get(c.request.pool)!.shardAccountBoc).beginParse()).account!.storage.state;
    assert(pool.type === 'active' && pool.state.code && pool.state.data, `${file}: active pool`);
    assert.equal(pool.state.code.hash().toString('hex'), build.targets.DlmmPool.codeHash, `${file}: original pool code`);
    const transfer = decodeJettonTransfer(c.request.bodyBoc), swap = transfer?.forwardPayload && decodeSwap(transfer.forwardPayload);
    assert(swap, `${file}: the request carries SWP3`);
    const token = (t: any, symbol: string) => ({ symbol, root: t.root, decimals: t.decimals, masterCodeHash: t.masterCodeHash, walletCodeHash: t.walletCodeHash });
    const { symbol: _symbol, pool: _pool, ...market } = identity.market, release = identity.release;
    return { side, refund: c.refund, config: c.config, source: `runs/spot/captures/${file}`,
      currentAccounts: [...new Set(required)].map(address => ({ address, shardAccountBoc: latest.get(address)!.shardAccountBoc })), getters: [],
      now: now(c.transactions), submittedAt: c.request.createdAt, owner: c.request.owner,
      pool: { address: c.request.pool, codeBoc: pool.state.code.toBoc().toString('base64'), dataBoc: pool.state.data.toBoc().toString('base64') },
      factory: release.contracts.DlmmPoolFactory.address, feeSink: release.contracts.FeeRouter.address, treasury: release.contracts.Treasury.address,
      tokens: [token(identity.t3, 'T3'), token(identity.x, 'X')], market: { ...market, xMaster: identity.x.root }, wallets,
      minimum: swap.minOut.toString(), expectedOutput: c.expectedOutput, transactions: c.transactions };
  });
  const children = ['T3WalletRecord', 'T3HubRecord', 'JettonOwedAccount'];
  return { schema: 'tonswap-direct-spot-physical-sandbox-v1',
    qualification: 'Release pool, T3Hub and wallets of the web spot producer (tests/wire/parity.spot.test.ts) in the sandbox; complete original boundaries for each requested swap; synthetic consensus labels and getter answers from original storage. No claim of public release or full account history.',
    nativeTransactions, artifacts: Object.fromEntries([...SPOT_ARTIFACTS, ...children].map(target => {
      const file = `current-capture-build/artifacts/${target}.boc`, bytes = readFileSync(join(fixtures, file));
      assert.equal(Cell.fromBoc(bytes)[0].hash().toString('hex'), build.targets[target].codeHash, `${target}: capture build artifact`);
      return [target, { file, sha256: sha256(bytes), codeHash: build.targets[target].codeHash }];
    })), cases };
}

/**
 * The web's direct-spot corpus (tests/fixtures/fresh-spot): physical.json, the run's direct-spot physical capture
 * (spotPhysical above), and collector.json, the indexer spot collector's export over it and the contracts orders capture,
 * both as the recapture spot-collector task wrote them.
 */
export function packWebSpot(o: WebNativePack) {
  const physical = join(o.root, 'web', 'fresh-spot-physical.json'), collector = join(o.root, 'collectors', 'spot-collector.json');
  const exported = json(collector);
  assert.equal(exported.capturePath, recordedPath(physical), 'the spot collector read this run\'s physical capture');
  assert.equal(exported.captureSha256, sha256(readFileSync(physical)), 'the spot collector read the physical capture as written');
  copyFileSync(physical, join(o.web, 'tests/fixtures/fresh-spot/physical.json'));
  copyFileSync(collector, join(o.web, 'tests/fixtures/fresh-spot/collector.json'));
  return { physical: exported.captureSha256, collector: sha256(readFileSync(collector)), cases: exported.cases.length };
}

/**
 * The browser's signed-V5 direct swap (e2e/support/currentSpotOriginal.ts): e2e/fixtures/spot-signed-v5.json is the
 * spot-signed-v5 producer's capture (tonswap_web tests/wire/currentSpotSignedV5.native.test.ts) with the run that made it,
 * and e2e/fixtures/spot-signed-v5-release.testnet.json the testnet-named release it binds, the producer's bytes after
 * the web's own codec checked its hash and validated it again.
 */
export function packWebSpotSignedV5(o: WebNativePack, producerCommit: string) {
  const run = o.runs('spot-signed-v5'), completion = completed(run);
  assert.deepEqual(completion.outputs.map((x: { path: string }) => x.path).sort(), ['captures/release.testnet.json', 'captures/signed-v5.json'], 'spot-signed-v5 outputs');
  const signed = output(completion, run, 'signed-v5.json'), release = output(completion, run, 'release.testnet.json');
  assert.equal(signed.capture.schema, 'tonswap-signed-v5-spot-browser-sandbox-v2');
  assert.deepEqual(signed.capture.release, { releaseId: release.capture.releaseId, manifestHash: release.capture.manifestHash }, 'the capture names its release');
  assert.equal(signed.capture.buildHash, release.capture.source.build, 'the capture and its release name one build');
  const script = `import { manifestHash, validateReleaseManifest } from ${JSON.stringify(join(o.web, 'releaseManifestCodec.mjs'))};
const m = JSON.parse(process.argv[1]);
if (manifestHash(m) !== m.manifestHash) throw Error('the signed-V5 release hash');
const checked = validateReleaseManifest(m, 'ton:testnet'); if (!checked.ok) throw Error(JSON.stringify(checked));`;
  execFileSync('node', ['--input-type=module', '-e', script, release.bytes.toString('utf8')], { cwd: o.web, stdio: 'inherit' });
  const file = (name: string) => join(o.web, 'e2e/fixtures', name);
  writeFileSync(file('spot-signed-v5-release.testnet.json'), release.bytes);
  writeFileSync(file('spot-signed-v5.json'), JSON.stringify({ ...signed.capture, run: { producer: 'spot-signed-v5', producerCommit,
    sourceLockSha256: sha256(readFileSync(join(run, 'source-lock.json'))), completionSha256: sha256(readFileSync(join(run, 'completion.json'))),
    originalSha256: signed.digest } }, null, 2) + '\n');
  return { releaseId: release.capture.releaseId, manifestHash: release.capture.manifestHash, capture: sha256(readFileSync(file('spot-signed-v5.json'))),
    transactions: signed.capture.transactions.length };
}

/**
 * The browser suite's degraded Swap, Get T3 and Earn reads (e2e/fixtures/chain-degraded-spot-earn-native.json): the
 * recapture chain-degraded probe's native getter answers over the latest Governance and T3Hub accounts of the contracts
 * governance and hub captures and the pool of the direct-spot physical capture, with the three inputs named by digest.
 */
export function packWebChainDegraded(o: WebNativePack) {
  const probe = json(join(o.root, 'chain-degraded', 'chain-degraded.json'));
  const source = (name: string, file: string) => ({ path: name, sha256: sha256(readFileSync(file)) });
  const sources = [source('contracts/hub/case-01.json', join(o.root, 'contracts', 'hub', 'case-01.json')),
    source('contracts/governance/case-01.json', join(o.root, 'contracts', 'governance', 'case-01.json')),
    source('tests/fixtures/fresh-spot/physical.json', join(o.root, 'web', 'fresh-spot-physical.json'))];
  const { schema, qualification, ...reads } = probe, file = join(o.web, 'e2e/fixtures/chain-degraded-spot-earn-native.json');
  writeFileSync(file, JSON.stringify({ schema, qualification, sources, ...reads }, null, 2) + '\n');
  return { sha256: sha256(readFileSync(file)), accounts: reads.accounts.length, getters: reads.getters.length };
}

/**
 * The release manifests the web installs: tests/fixtures/release-manifest.localnet.json is the exact localnet release the
 * release producer's in-process sandbox apply wrote (the same bytes as the indexer's nativeLocalnetManifestText);
 * e2e/fixtures/release-manifest.testnet.json, which the Playwright suite serves, is that release named for testnet
 * (network ton:testnet, releaseId testnet-browser-fixture-<build>), rehashed and validated by the web's own codec.
 */
export function packWebRelease(o: WebNativePack) {
  const bytes = readFileSync(join(o.runs('release'), 'captures/deployment-default/manifest.json')), local = JSON.parse(bytes.toString('utf8'));
  writeFileSync(join(o.web, 'tests/fixtures/release-manifest.localnet.json'), bytes);
  const script = `import { manifestHash, validateReleaseManifest } from ${JSON.stringify(join(o.web, 'releaseManifestCodec.mjs'))};
const m = JSON.parse(process.argv[1]), local = JSON.parse(process.argv[2]);
if (manifestHash(local) !== local.manifestHash) throw Error('the localnet release hash');
const { manifestHash: _hash, ...rest } = m; const named = { ...rest, manifestHash: manifestHash(rest) };
const checked = validateReleaseManifest(named, 'ton:testnet'); if (!checked.ok) throw Error(JSON.stringify(checked));
process.stdout.write(JSON.stringify(named, null, 2) + '\\n');`;
  const testnet = { ...local, network: 'ton:testnet', releaseId: `testnet-browser-fixture-${String(local.source.build).slice(0, 12)}` };
  const named = execFileSync('node', ['--input-type=module', '-e', script, JSON.stringify(testnet), bytes.toString('utf8')], { cwd: o.web, encoding: 'utf8' });
  writeFileSync(join(o.web, 'e2e/fixtures/release-manifest.testnet.json'), named);
  return { localnet: { releaseId: local.releaseId, schema: local.schema, manifestHash: local.manifestHash }, testnet: { releaseId: testnet.releaseId, manifestHash: JSON.parse(named).manifestHash } };
}

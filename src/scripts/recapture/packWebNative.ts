import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants as zlib, gunzipSync, gzipSync } from 'node:zlib';
import { Cell, loadShardAccount, loadTransaction } from '@ton/core';
import { decodeSwap } from '../../ledger/currentDlmmState';
import { decodeJettonTransfer } from '../../utils/txClassifier';
import { verifyOrderTransaction } from '../../orders/evidence';
import { poolStrings, sha256, writeGzipJson } from './pool';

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

/** Preserve the case order used by the web's native Perps evidence tests. */
export function packWebPerps(o: WebNativePack, producerCommit: string) {
  const run = o.runs('perps');
  const receipt = completed(run);
  const modes = ['open', 'increase', 'addMargin', 'removeMargin', 'close', 'refund', 'refusal', 'funding',
    'retry-before-mark', 'retry-marked', 'retry-paid', 'owed-before-claim', 'owed-paid', 'profit-paid',
    'profit-riskOwed-close', 'profit-riskOwed-paid', 'profit-settleRetry-close', 'profit-settleRetry-paid',
    'incoming-before-mark', 'incoming-marked', 'incoming-refunded', 'profit-riskRetry-close',
    'profit-riskRetry-marked', 'profit-riskRetry-paid'];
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

/** The Options producer's retry-flow stage captures; the web reads them only through the wallet-claim collector. */
export const OPTIONS_RETRY_STAGE = /^retry-(?:before-mark|marked)-(?:default|x6)\.json$/;
/** The captures the Options wallet-claim collector reads (it asserts per retry stage, so only these). */
export const OPTIONS_WALLET_CLAIM = /^retry(?:-before-mark|-marked)?-(?:default|x6)\.json$/;

/**
 * fresh-options: native-evidence.json.gz holds each Options operation capture (tests/wire/parity.options*.test.ts) without
 * its account-complete history, named by its source digest; backend-evidence.json.gz the indexer collectors' exact
 * responses over them: the operation-evidence response of every operation capture, and the wallet-claim response of the
 * retry flow's captures, each with the capture's binding, request, transactions and time.
 */
export function packWebOptions(o: WebNativePack) {
  const run = o.runs('options'), completion = completed(run), dir = join(o.web, 'tests/fixtures/fresh-options');
  const files = readdirSync(join(run, 'captures')).filter(file => file.endsWith('.json')).sort();
  const captures = new Map(files.map(file => [file, output(completion, run, file)]));
  const operations = files.filter(file => !OPTIONS_RETRY_STAGE.test(file));
  const native = operations.map(file => {
    const { capture, digest } = captures.get(file)!, { completeTransactions: _complete, ...kept } = capture;
    assert.equal(capture.schema, 'tonswap-browser-options-native-evidence-v1', file); assert.equal(`${capture.name}.json`, file);
    return { ...kept, source: `runs/options/captures/${file}`, sourceSha256: digest };
  });
  const row = (file: string, response: unknown) => {
    const { capture, digest } = captures.get(file)!;
    return { file, source: `runs/options/captures/${file}`, sourceSha256: digest, binding: capture.binding, request: capture.request, unixTime: capture.unixTime, transactions: capture.transactions, response };
  };
  const exported = (name: string, schema: string) => { const e = json(join(o.root, 'collectors', name)); assert.equal(e.schema, schema, name); return e.cases as any[]; };
  const operationCases = exported('options-operations.json', 'tonswap-native-options-collector-test-v1');
  const claimCases = exported('options-wallet-claims.json', 'tonswap-native-options-wallet-claim-test-v1');
  const backend = [
    ...operations.map(file => { const c = operationCases.filter(x => x.file === file); assert.equal(c.length, 1, `${file}: one operation response`);
      assert.equal(c[0].sourceSha256, captures.get(file)!.digest); assert.equal(c[0].response.schema, 'tonswap-options-operation-evidence-v1'); return row(file, c[0].response); }),
    ...files.filter(file => OPTIONS_WALLET_CLAIM.test(file)).map(file => { const c = claimCases.filter(x => x.file === file); assert.equal(c.length, 1, `${file}: one wallet-claim response`);
      assert.equal(c[0].sourceSha256, captures.get(file)!.digest); assert.equal(c[0].response.schema, 'tonswap-options-wallet-claim-evidence-v1'); return row(file, c[0].response); })];
  assert.equal(claimCases.length, files.filter(file => OPTIONS_WALLET_CLAIM.test(file)).length, 'the wallet-claim collector read only the retry flow');
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'native-evidence.json.gz'), gzipSync(Buffer.from(JSON.stringify(native)), { level: 9 }));
  writeFileSync(join(dir, 'backend-evidence.json.gz'), gzipSync(Buffer.from(JSON.stringify(backend)), { level: 9 }));
  return { native: native.length, backend: backend.length, names: native.map(n => n.name) };
}
/** The retry-flow captures the wallet-claim collector reads, copied into their own directory. */
export function optionsWalletClaimInputs(run: string, into: string) {
  rmSync(into, { recursive: true, force: true }); mkdirSync(into, { recursive: true });
  const files = readdirSync(join(run, 'captures')).filter(file => OPTIONS_WALLET_CLAIM.test(file)).sort();
  assert.equal(files.length, 6, 'retry, retry-before-mark and retry-marked in both fee profiles');
  for (const file of files) copyFileSync(join(run, 'captures', file), join(into, file));
  return into;
}

/** fresh-prices/current-twap.json.gz: the platform DexPrices answers over the platform's native DEX fixtures (webPrices.mts),
 * read from the indexer corpora this run packed. */
export function packWebPrices(o: WebNativePack) {
  const platform = join(__dirname, '../../../services/platform'), file = join(o.web, 'tests/fixtures/fresh-prices/current-twap.json.gz');
  mkdirSync(join(file, '..'), { recursive: true }); rmSync(file, { force: true });
  execFileSync(join(platform, 'node_modules/.bin/tsx'), [join(__dirname, 'webPrices.mts'), file], { cwd: platform, stdio: 'inherit' });
  return { sha256: sha256(readFileSync(file)) };
}

/** The contracts t3Recovery capture's cases, each read by the indexer T3 collector (collectors/t3/<name>.json). */
export const T3_OPERATION_CASES = [['case-01.json', 'cancelled'], ['case-02.json', 'case-02']] as const;

/**
 * fresh-t3/operation-evidence.json.gz: the indexer T3 collector's operation responses (every original mint and the first
 * redeem) over both t3Recovery cases, unchanged, each with the collector's request and release binding, and named
 * <case>-<kind>-<query id>-<receipt phase> (phase 2 credited, 3 refunded, null for a burn).
 */
export function packWebT3Operations(o: WebNativePack) {
  const cases = T3_OPERATION_CASES.flatMap(([file, name]) => {
    const exported = json(join(o.root, 'collectors', 't3', `${name}.json`));
    assert.equal(exported.schema, 'tonswap-t3-collector-test-v1'); assert.equal(exported.case, file); assert.equal(exported.originalPrefixBeforeLt, null, `${name}: complete history`);
    const operations = (exported.cases as any[]).filter(c => c.request);
    assert(operations.some(c => c.request.kind === 'mint') && operations.filter(c => c.request.kind === 'redeem').length === 1, `${name}: mints and one redeem`);
    return operations.map(c => { assert.equal(c.response.receipts.length, 1, `${name}: one receipt per operation`);
      return { name: `${file}-${c.request.kind}-${c.request.queryId}-${c.response.receipts[0].phase}`, binding: c.binding, request: c.request, bundle: c.response }; });
  });
  const file = join(o.web, 'tests/fixtures/fresh-t3/operation-evidence.json.gz');
  const value = { schema: 'tonswap-t3-operation-evidence-fixture-v1',
    note: 'ton-indexer src/scripts/current-t3-operation-evidence-test.ts over the contracts t3Recovery capture (tests/system/T3RecoveryCapture.spec.ts), both cases: original native transaction and shard-account cells; synthetic consensus head and getter adapter.',
    cases };
  mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, gzipSync(Buffer.from(JSON.stringify(value)), { level: 9 }));
  return { cases: cases.map(c => c.name), sha256: sha256(readFileSync(file)) };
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

/** The spot, route, order and owed-claim wire cells the web codecs rebuild or read (services/spotContracts.ts,
 * services/spotOrderContracts.ts): SWP3, SWR3, SWO3, SWE3, RCT3, RTE3, OCRT, OEXE, OCNL, OKPD, OCLD, CLMJ. */
const SPOT_WIRE_OPS = new Set([0x53575033, 0x53575233, 0x53574f33, 0x53574533, 0x52435433, 0x52544533,
  0x4f435254, 0x4f455845, 0x4f434e4c, 0x4f4b5044, 0x4f434c44, 0x434c4d4a]);
const SPOT_WIRES_PER_OP = 3;

/**
 * fresh-spot/captured-wires.json: per family, in source, file and transaction order, every cell of every inbound and
 * outbound message body (the body and the cells it references, so a swap payload forwarded inside a jetton transfer
 * counts) whose op the web codecs handle, the first three distinct cells per family and op. Families: direct spot swaps
 * (the web spot producer), routes (the contracts route capture), immutable orders (the web order producer's lifecycles,
 * then the order-physical producer, whose permissionless TWAP is the one keeper execution) and owed claims (the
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
  const records: Record<string, unknown>[] = [];
  for (const { family, files } of families) {
    const seen = new Set<string>(), count = new Map<number, number>();
    for (const { file, bytes, rows } of files()) {
      const digest = sha256(bytes);
      for (const row of rows) {
        const tx = loadTransaction(row.cell.beginParse()), bodies = [...(tx.inMessage ? [tx.inMessage.body] : []), ...[...tx.outMessages.values()].map(m => m.body)];
        const visit = (cell: Cell) => {
          const op = cell.bits.length >= 32 ? cell.beginParse().preloadUint(32) : null, hash = cell.hash().toString('hex');
          if (op !== null && SPOT_WIRE_OPS.has(op) && !seen.has(hash) && (count.get(op) ?? 0) < SPOT_WIRES_PER_OP) {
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
  const children = ['T3WalletRecord', 'T3HubRecord', 'JettonOwedAccount'].filter(name => build.targets[name]);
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
  assert.equal(exported.capturePath, physical, 'the spot collector read this run\'s physical capture');
  assert.equal(exported.captureSha256, sha256(readFileSync(physical)), 'the spot collector read the physical capture as written');
  copyFileSync(physical, join(o.web, 'tests/fixtures/fresh-spot/physical.json'));
  copyFileSync(collector, join(o.web, 'tests/fixtures/fresh-spot/collector.json'));
  return { physical: exported.captureSha256, collector: sha256(readFileSync(collector)), cases: exported.cases.length };
}

/** T3 wallet recovery commands an owner sends to a wallet holding a failed transfer (T3_WALLET_MARK, T3_WALLET_RETRY). */
const T3_WALLET_CONTROLS = new Set([0x5433574b, 0x54335759]);
type CaptureRow = { account: string; transactionBoc: string; beforeShardAccountBoc: string; afterShardAccountBoc: string };
/** The original control transactions of one capture: each successful transaction on `wallet` whose incoming internal
 * message is a T3 wallet recovery command from `sender`, unchanged and in logical-time order. */
function walletControls(rows: CaptureRow[], wallet: string | null, sender: string) {
  return rows.filter(row => {
    if (wallet !== null && row.account !== wallet) return false;
    const { tx, succeeded } = verifyOrderTransaction(row), m = tx.inMessage;
    return succeeded && m?.info.type === 'internal' && m.info.src.toRawString() === sender
      && m.body.bits.length >= 32 && T3_WALLET_CONTROLS.has(m.body.beginParse().preloadUint(32));
  }).sort((x, y) => Number(verifyOrderTransaction(x).tx.lt - verifyOrderTransaction(y).tx.lt))
    .map(({ account, transactionBoc, beforeShardAccountBoc, afterShardAccountBoc }) => ({ account, transactionBoc, beforeShardAccountBoc, afterShardAccountBoc }));
}
/**
 * The original wallet recovery commands of the pool withdrawal and Launchpad wallet-recovery captures (web
 * tests/fixtures/fresh-pools/wallet-controls.json.gz and fresh-launchpad/wallet-controls.json.gz): per capture, the mark
 * and retry transactions its owner sent to the wallet holding the failed transfer. The indexer's operation evidence
 * follows an operation's own messages, and a mark is a separate command to the wallet (contracts/t3/wallet.tolk:179-188), so the web's
 * recovery-plan tests compare their prepared control with these originals.
 */
export function packWebWalletControls(o: WebNativePack) {
  const write = (file: string, sources: { path: string; sha256: string }[], cases: Record<string, ReturnType<typeof walletControls>>) => {
    writeFileSync(file, gzipSync(JSON.stringify({ schema: 'tonswap-native-wallet-controls-v1',
      scope: 'Original native transactions of the owner\'s T3 wallet recovery commands, unchanged from the producer captures.', sources, cases }) + '\n', { level: 9 }));
    return sha256(readFileSync(file));
  };
  const liquidity = join(o.runs('liquidity'), 'captures'), poolSources: { path: string; sha256: string }[] = [], pools: Record<string, ReturnType<typeof walletControls>> = {};
  for (const file of readdirSync(liquidity).filter(name => /^remove-retry-(?:marked|delivered)-.*\.json$/.test(name)).sort()) {
    const bytes = readFileSync(join(liquidity, file)), c = JSON.parse(bytes.toString('utf8'));
    poolSources.push({ path: `runs/liquidity/captures/${file}`, sha256: sha256(bytes) });
    pools[file] = walletControls(c.completeTransactions, null, c.request.owner);
    assert.equal(pools[file].length, file.includes('-marked-') ? 1 : 2, `${file}: the mark, then the retry`);
  }
  const launchpad = join(o.runs('launchpad-wallet'), 'captures'), launchpadSources: { path: string; sha256: string }[] = [], launches: Record<string, ReturnType<typeof walletControls>> = {};
  for (const folder of readdirSync(launchpad).filter(name => /-(?:marked|delivered)$/.test(name)).sort()) {
    const dir = join(launchpad, folder), complete = readdirSync(dir).filter(name => name.endsWith('-complete.json'));
    assert.equal(complete.length, 1, `${folder}: one complete capture`);
    const bytes = readFileSync(join(dir, complete[0])), originalBytes = readFileSync(join(dir, 'original.json'));
    const c = JSON.parse(bytes.toString('utf8')), original = JSON.parse(originalBytes.toString('utf8'));
    launchpadSources.push({ path: `runs/launchpad-wallet/captures/${folder}/${complete[0]}`, sha256: sha256(bytes) },
      { path: `runs/launchpad-wallet/captures/${folder}/original.json`, sha256: sha256(originalBytes) });
    // The wallet's owner sends its commands (a holder's own wallet for a payout, the contributor's for a contribution).
    const senders = new Set<string>(c.completeTransactions.filter((row: CaptureRow) => row.account === original.wallet).flatMap((row: CaptureRow) => {
      const m = verifyOrderTransaction(row).tx.inMessage; return m?.info.type === 'internal' && m.body.bits.length >= 32
        && T3_WALLET_CONTROLS.has(m.body.beginParse().preloadUint(32)) ? [m.info.src.toRawString()] : []; }));
    assert.equal(senders.size, 1, `${folder}: one sender of wallet commands`);
    launches[folder] = walletControls(c.completeTransactions, original.wallet, [...senders][0]);
    assert.equal(launches[folder].length, folder.endsWith('-marked') ? 1 : 2, `${folder}: the mark, then the retry`);
  }
  return { pools: write(join(o.web, 'tests/fixtures/fresh-pools/wallet-controls.json.gz'), poolSources, pools),
    launchpad: write(join(o.web, 'tests/fixtures/fresh-launchpad/wallet-controls.json.gz'), launchpadSources, launches) };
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
 * The web's owed archive appends (tests/fixtures/owed-archive-appends.json): the `owed` cells of the indexer's
 * contract-layouts fixture, which this run's contract-layouts-native-test.ts --refresh just wrote from the contracts
 * checkout, named with that checkout's commit.
 */
export function packWebOwedArchiveAppends(o: WebNativePack, fixtures: string) {
  const layouts = JSON.parse(gunzipSync(readFileSync(join(fixtures, 'contract-layouts-native.json.gz'))).toString('utf8'));
  const { holder, slot, appends } = layouts.owed, commit: string = layouts.contractsCommit, file = join(o.web, 'tests/fixtures/owed-archive-appends.json');
  assert.match(commit, /^[0-9a-f]{40}$/, 'contract layouts name their contracts commit');
  writeFileSync(file, JSON.stringify({ source: `Generated by ton-indexer src/scripts/contract-layouts-native-test.ts --refresh from tonswap_tolk ${commit} (JettonSlotHarness, owedCap 1, wrappers/jettonSlots owedArchiveToCell); the same cells are retained in ton-indexer src/scripts/fixtures/contract-layouts-native.json.gz.`,
    contractsCommit: commit, holder, slot, appends }, null, 1) + '\n');
  return { sha256: sha256(readFileSync(file)), appends: appends.length, contractsCommit: commit };
}

/**
 * The release manifests the web installs: tests/fixtures/release-manifest.localnet.json is the exact localnet release the
 * owed producer's in-process sandbox apply wrote (the same bytes as the indexer's nativeLocalnetManifestText);
 * e2e/fixtures/release-manifest.testnet.json, which the Playwright suite serves, is that release named for testnet
 * (network ton:testnet, releaseId testnet-browser-fixture-<build>), rehashed and validated by the web's own codec.
 */
export function packWebRelease(o: WebNativePack) {
  const bytes = readFileSync(join(o.runs('owed'), 'captures/deployment-default/manifest.json')), local = JSON.parse(bytes.toString('utf8'));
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

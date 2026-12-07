import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants as zlib, gzipSync } from 'node:zlib';
import { Cell } from '@ton/core';
import { sha256 } from './pool';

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

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants as zlib, gzipSync } from 'node:zlib';
import { Cell } from '@ton/core';
import { poolStrings, sha256, writeGzipJson } from './pool';
import { recordedPath, resolveRecorded } from '../support/recordedPath';
import { packWebChainDegraded, packWebGovernance, packWebOptions, packWebPerps, packWebPerpsTransport, packWebPoolEvidence, packWebPrices, packWebTaxMarket, packWebRelease, packWebRoute, packWebSpot, packWebSpotSignedV5, packWebSpotWires, packWebT3BurnRecord, packWebWalletTransfer } from './packWebNative';
import { packWebFaucet } from './packWebFaucet';

/**
 * The web's own copies of native corpora (tonswap_web tests/fixtures). The web loaders (tests/helpers) define the
 * formats; every file here is an unchanged capture, an unchanged indexer-packed corpus, or the output of the web's own
 * packer scripts over unchanged captures.
 */

/** Replaces the one pinned literal `pattern` matches in a web file. */
function repinWeb(web: string, file: string, pattern: RegExp, replacement: string) {
  const path = join(web, file), text = readFileSync(path, 'utf8'), all = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  assert.equal(text.match(all)?.length, 1, `${file}: exactly one ${pattern}`);
  writeFileSync(path, text.replace(pattern, replacement));
}
const copy = (from: string, to: string) => { mkdirSync(join(to, '..'), { recursive: true }); copyFileSync(from, to); };

const op = (boc: string) => { const s = Cell.fromBase64(boc).beginParse(); return s.remainingBits >= 32 ? s.preloadUint(32).toString(16).padStart(8, '0') : null; };

/**
 * fresh-t3/captured-hub.json: per contracts `hub` capture case (tests/system/ReleaseUserSmoke.spec.ts), the T3Hub's
 * address and code, its data after its last transaction, and every inbound and outbound message body of its
 * transactions; plus the code of the capture's reserve jetton wallet (the build target `reserveWalletCodeHash` names), as
 * one of its transactions ran it. Nothing is re-serialized.
 */
export function capturedHub(cases: string[], hubCodeHash: string, reserveWalletCodeHash: string, name: (path: string) => string = recordedPath) {
  const reserve = new Set<string>();
  const out = cases.map(source => {
    const bytes = readFileSync(source), c = JSON.parse(bytes.toString('utf8'));
    assert.equal(c.schema, 'tonswap.factory-original-boundaries.v1');
    const rows = c.transactions as any[], code = (t: any) => Cell.fromBase64(t.codeBoc).hash().toString('hex'), hub = rows.filter(t => code(t) === hubCodeHash);
    assert(hub.length > 0, `${source}: no T3Hub transaction`); assert.equal(new Set(hub.map(t => t.account)).size, 1, `${source}: one T3Hub`);
    rows.filter(t => code(t) === reserveWalletCodeHash).forEach(t => reserve.add(t.codeBoc));
    const bodies = hub.flatMap(t => [...(t.incoming ? [['in', t.incoming]] : []), ...t.outgoing.map((m: any) => ['out', m])]
      .map(([direction, m]: any) => ({ direction, txHash: t.hash, op: op(m.bodyBoc), boc: m.bodyBoc, hash: m.bodyHash })));
    return { source: name(source), sourceSha256: sha256(bytes), testName: c.testName, address: hub[0].account, codeBoc: hub[0].codeBoc, state: hub.at(-1).afterDataBoc, bodies };
  });
  assert.equal(reserve.size, 1, 'the captures ran exactly one reserve wallet code');
  return { description: 'Reduced offline wire/state fixtures from preserved sandbox captures; not live-chain proof or qualification.', cases: out, reserveWalletCodeBoc: [...reserve][0] };
}

/** The TWAP families the web producer order-physical writes, and the indexer collector exports over them the web reads.
 * A failed order transfer is kept in its own T3WalletRecord account (record-refund-recovery, record-firstleg-recovery);
 * record-pool-claim: slice payouts parked as the pool's individual debts, each claimed by the owner; record-pool-deferred: a
 * refused slice the pool could only record as a deferred debt, before and after its repair and claim. */
export function twapFamilies() {
  return {
    settlement: { physical: 'collector', permissionless: 'permissionless-collector', 'recovery-gaps': 'controls-collector',
      'record-refund-recovery-native': 'record-refund-recovery-operation-collector',
      'record-firstleg-recovery-native': 'record-firstleg-recovery-operation-collector',
      'record-pool-claim-native': 'record-pool-claim-collector', 'record-pool-deferred-native': 'record-pool-deferred-collector' },
    claims: { 'record-refund-recovery-native': 'record-refund-recovery-claims-collector',
      'record-firstleg-recovery-native': 'record-firstleg-recovery-claims-collector' },
  };
}

/** `producerCommit` names the web commit a producer ran from (run.json). */
type WebPack = { web: string; producerCommit: (name: string) => string; runs: (name: string) => string; root: string; fixtures: string; manifest: { buildHash: string; targets: Record<string, { codeHash: string }> } };

/**
 * fresh-launchpad/wallet-claims-collector.json.gz (tests/helpers/currentLaunchpadWalletClaims.ts): the Launchpad
 * operation collector's export over the Launchpad captures and the wallet-recovery collector's export over the
 * production-wallet captures. Each case names the native world it decodes against by index in `worlds`: its sale's
 * `-complete.json` world of the Launchpad run for an operation, its own capture for a failed-transfer recovery. Every
 * string longer than 256 characters is kept once in `strings` and referenced as { originalString: <index> }. Beside it,
 * settlement-reviews.json (tests/helpers/launchpadSettlementReview.ts): the web's packLaunchpadSettlementReviews over
 * the finalize requests and the sale-payout originals.
 */
export function packWebLaunchpadOperations(o: WebPack) {
  const w = (file: string) => join(o.web, 'tests/fixtures/fresh-launchpad', file);
  const exported = (name: string, schema: string) => {
    const path = join(o.root, 'collectors', name), bytes = readFileSync(path), data = JSON.parse(bytes.toString('utf8'));
    assert.equal(data.schema, schema, name);
    return { data, source: { path: recordedPath(path), sha256: sha256(bytes) } };
  };
  const operations = exported('launchpad-operations.json', 'tonswap-native-launchpad-collector-test-v1');
  const recovery = exported('launchpad-wallet-recovery.json', 'tonswap-native-launchpad-wallet-recovery-collector-test-v1');
  const capture = (path: string, digest?: string) => {
    const bytes = readFileSync(path);
    if (digest) assert.equal(sha256(bytes), digest, `${path}: unchanged original capture`);
    return { capture: JSON.parse(bytes.toString('utf8')), sha256: sha256(bytes) };
  };
  const complete = resolveRecorded(operations.data.completeDir), sales = readdirSync(complete).filter(file => file.endsWith('-complete.json')).sort();
  const worlds: unknown[] = sales.map(file => {
    const { capture: c, sha256: digest } = capture(join(complete, file));
    return { file, source: `${operations.data.completeDir}/${file}`, sourceSha256: digest, head: c.head, bindings: c.bindings, calls: c.calls, results: c.results };
  });
  const cases: unknown[] = operations.data.cases.map((x: { file: string; request: unknown; manifest: unknown; response: unknown }) => {
    const world = sales.findIndex(file => x.file.startsWith(file.replace('-complete.json', '-')));
    assert(world >= 0, `${x.file}: its sale's native world`);
    return { file: x.file, world, request: x.request, manifest: x.manifest, operation: x.response };
  });
  for (const { response, ...x } of recovery.data.cases) {
    const { capture: c } = capture(resolveRecorded(x.capturePath), x.sourceSha256);
    const world = worlds.push({ file: x.file, source: x.capturePath, sourceSha256: x.sourceSha256, head: c.head, bindings: c.bindings,
      calls: c.calls, results: c.results, readSnapshots: c.readSnapshots, poolBinding: c.poolProof ?? null }) - 1;
    cases.push({ ...x, world, operation: response });
  }
  const { strings, pooled } = poolStrings({ worlds, cases }, 257);
  const digest = writeGzipJson(w('wallet-claims-collector.json.gz'), { schema: 'tonswap-native-launchpad-operations-pooled-v1',
    qualification: operations.data.qualification, sources: [operations.source, recovery.source], strings, worlds: pooled.worlds, cases: pooled.cases });
  const { packLaunchpadSettlementReviews } = require(join(o.web, 'tests/helpers/packLaunchpadSettlementReviews.cjs'));
  packLaunchpadSettlementReviews(w('settlement-reviews.json'), resolveRecorded(operations.data.requestDir), resolveRecorded(recovery.data.input));
  return { cases: cases.length, worlds: worlds.length, sha256: digest };
}

/**
 * The Launchpad corpora the web reads straight from captures (tests/fixtures/fresh-launchpad):
 * - holder-recovery-collector and holder-empty-collector (tests/helpers/currentLaunchpadHolder.ts): the holder recovery
 *   collector's export over the holder captures, and over the Launchpad producer's finalized sales (no holder owed). Each
 *   case names its complete world by index in `worlds`; every string of 128 characters or more is kept once in `strings`
 *   and referenced as { originalString: <index> }.
 * - create-retry-native (tests/launchpadCreationState.test.ts, tests/launchpadContractLayouts.test.ts): the web's own
 *   extractor (tests/helpers/extractLaunchpadCreationNativeFixture.mjs) over the creation-retry producer's six cases.
 */
export function packWebLaunchpadCaptures(o: WebPack) {
  const w = (file: string) => join(o.web, 'tests/fixtures/fresh-launchpad', file), c = (name: string) => join(o.root, 'collectors', name);
  const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
  const write = (path: string, value: unknown) => { writeFileSync(path, gzipSync(JSON.stringify(value), { level: 9 })); return sha256(readFileSync(path)); };
  const verifiedJson = (path: string, digest: string) => {
    const bytes = readFileSync(path);
    assert.equal(sha256(bytes), digest, path);
    return JSON.parse(bytes.toString('utf8'));
  };
  const holder = (collector: string, output: string) => {
    const data = json(c(collector)), strings: string[] = [], index = new Map<string, number>();
    assert(data.schema === 'tonswap-native-launchpad-holder-qualification-v1' && data.cases.length > 0, `${collector}: a holder collector export`);
    const ref = (text: string) => { let i = index.get(text); if (i === undefined) { i = strings.push(text) - 1; index.set(text, i); } return { originalString: i }; };
    const pool = (v: unknown): unknown => typeof v === 'string' ? (v.length < 128 ? v : ref(v)) : Array.isArray(v) ? v.map(pool)
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pool(x)])) : v;
    const cases = data.cases.map((one: object, world: number) => pool({ ...one, world }));
    execFileSync(process.execPath, ['--require', require.resolve('tsx/cjs'), join(__dirname, '../current-launchpad-holder-native-test.ts'),
      '--verify-export', c(collector)], { stdio: ['ignore', 'ignore', 'inherit'] });
    const worlds = data.cases.map((one: { completePath: string; completeSha256: string }) =>
      pool(verifiedJson(resolveRecorded(one.completePath), one.completeSha256)));
    return { cases: cases.length, sha256: write(w(output), { schema: data.schema, qualification: data.qualification, cases, worlds, strings }) };
  };
  const out: Record<string, unknown> = { holderRecovery: holder('holder-collector.json', 'holder-recovery-collector.json.gz'), holderEmpty: holder('holder-empty-collector.json', 'holder-empty-collector.json.gz') };
  const retry = w('create-retry-native.json.gz'), temp = mkdtempSync(w('.create-retry-'));
  try {
    // The extractor validates all six original anchors and final account reads
    // before writing a new file. Publish that exact file only on successful exit.
    const candidate = join(temp, 'create-retry-native.json.gz');
    execFileSync('node', [join(o.web, 'tests/helpers/extractLaunchpadCreationNativeFixture.mjs'), join(o.runs('create-recovery'), 'captures'), candidate], { cwd: o.web, stdio: 'inherit' });
    const stat = lstatSync(candidate);
    assert(stat.isFile() && stat.size > 0, 'Expected a completed creation retry fixture');
    out.createRetry = sha256(readFileSync(candidate));
    renameSync(candidate, retry);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return out;
}

/**
 * Re-writes the web's native fixtures from this run: copies of the indexer corpora just packed (expired and delayed-init
 * orders, T3 basket, pool operations), the web TWAP producer's corpora and the indexer collector exports over them, the
 * web's own packer over this run's pool withdrawal retry captures, the pool operation captures, the Launchpad operation
 * corpus, the T3Hub reduction of the contracts `hub` capture, and the route, wallet-transfer, Options, Perps and Perps
 * browser transport, Governance-family, spot wire, direct-spot physical and collector, signed-V5 browser swap, chain-degraded read,
 * T3 operation, platform price, market tax and release-manifest fixtures (packWebNative.ts), and the faucet corpora
 * (packWebFaucet.ts).
 * Returns digests.
 */
export async function packWeb(o: WebPack) {
  const w = (file: string) => join(o.web, 'tests/fixtures', file), f = (file: string) => join(o.fixtures, file), out: Record<string, unknown> = {};
  const shaOf = (file: string) => sha256(readFileSync(file));
  // Orders: the indexer corpora are the web's corpora.
  copy(f('current-order-expired-native/originals.json.gz'), w('fresh-order/expired-recovery/originals.json.gz'));
  copy(f('current-order-expired-native/provenance.json'), w('fresh-order/expired-recovery/provenance.json'));
  repinWeb(o.web, 'tests/helpers/currentOrderExpiredFixture.ts', /digest\('hex'\) !== '[0-9a-f]{64}'\) throw Error\('Changed expired recovery originals'\)/,
    `digest('hex') !== '${shaOf(w('fresh-order/expired-recovery/originals.json.gz'))}') throw Error('Changed expired recovery originals')`);
  // The directory currentOrderDelayedFixture.ts reads (the record-wallet recordings).
  const delayed = w('fresh-order/delayed-init-records');
  rmSync(delayed, { recursive: true, force: true });
  copy(f('current-order-delayed-init/originals.json.gz'), join(delayed, 'originals.json.gz'));
  const delayedRun = JSON.parse(readFileSync(join(o.runs('order-delayed-init'), 'completion.json'), 'utf8'));
  writeFileSync(join(delayed, 'provenance.json'), JSON.stringify({ schema: 'tonswap-order-delayed-init-fixture-provenance-v1', producerCommit: o.producerCommit('order-delayed-init'),
    originalsSha256: shaOf(join(delayed, 'originals.json.gz')), runnerReceiptSha256: shaOf(join(o.runs('order-delayed-init'), 'completion.json')),
    sourceLockSha256: delayedRun.sourceLockSha256,
    scope: 'Original native sandbox transactions, states and getter answers of tests/wire/currentOrderDelayedInit.native.test.ts; synthetic localnet manifest and consensus labels. The indexer fixture current-order-delayed-init retains the source and artifact closure; no public-network claim.' }, null, 2) + '\n');
  repinWeb(o.web, 'tests/helpers/currentOrderDelayedFixture.ts', /digest\('hex'\) !== '[0-9a-f]{64}'\) throw Error\('Changed original delayed-init capture'\)/,
    `digest('hex') !== '${shaOf(join(delayed, 'originals.json.gz'))}') throw Error('Changed original delayed-init capture')`);
  // T3 basket: the indexer originals, this run's completion receipt, and the T3 operation collector's response to each
  // capture's original request (indexer-<capture>.json.gz, the indexer's answer the web settles from).
  copy(f('current-t3-basket/originals.json.gz'), w('current-t3-basket/originals.json.gz'));
  for (const { file, response } of JSON.parse(readFileSync(join(o.root, 'collectors', 't3-basket.json'), 'utf8')).cases as { file: string; response: unknown }[])
    writeFileSync(w(`current-t3-basket/indexer-${file.replace(/\.json$/, '')}.json.gz`), gzipSync(JSON.stringify(response), { level: 9 }));
  copy(join(o.runs('t3-basket'), 'completion.json'), w('current-t3-basket/completion.json'));
  // <family>-inputs.json: the fields of each basket capture the web's settlement tests read, keyed as they read them.
  const basketCaptures = join(o.runs('t3-basket'), 'captures'), fees = ['default', 'x6'];
  const basketInputs: [string, string[], [string, string][]][] = [
    ['direct-swap-inputs.json', ['binding', 'head', 'unixTime', 'request', 'expected'], fees.map(fee => [`direct-swap-${fee}`, `direct-swap-${fee}`])],
    ['record-pair-inputs.json', ['binding', 'request', 'expected', 'head', 'unixTime'], fees.map(fee => [fee, `record-pair-${fee}`])],
    ['record-refund-inputs.json', ['binding', 'request', 'head', 'expected', 'unixTime'], ['record-pair-refund-full', 'record-pair-refund-partial', 'record-swap-refund-full']
      .flatMap(name => fees.map(fee => [`${name}-${fee}`, `${name}-${fee}`] as [string, string]))],
    ['redeem-inputs.json', ['binding', 'request', 'unixTime', 'expected'], ['single', 'proportional'].flatMap(kind => fees.map(fee => [`${kind}-${fee}`, `redeem-${kind}-${fee}`] as [string, string]))],
    ['single-mint-inputs.json', ['binding', 'request', 'unixTime', 'expected'], fees.map(fee => [fee, `single-mint-${fee}`])],
  ];
  for (const [file, fields, cases] of basketInputs) writeFileSync(w(`current-t3-basket/${file}`), JSON.stringify(Object.fromEntries(cases.map(([key, capture]) => {
    const c = JSON.parse(readFileSync(join(basketCaptures, `${capture}.json`), 'utf8'));
    for (const field of fields) assert(c[field] !== undefined, `${capture}.json: ${field}`);
    return [key, Object.fromEntries(fields.map(field => [field, c[field]]))];
  })), null, 2) + '\n');
  const basketCases = JSON.parse(require('node:zlib').gunzipSync(readFileSync(w('current-t3-basket/originals.json.gz'))).toString('utf8')).cases.length;
  repinWeb(o.web, 'tests/helpers/currentT3BasketFixture.ts', /assert\.equal\(sha\(bytes\),'[0-9a-f]{64}'\);/, `assert.equal(sha(bytes),'${shaOf(w('current-t3-basket/originals.json.gz'))}');`);
  repinWeb(o.web, 'tests/helpers/currentT3BasketFixture.ts', /assert\.equal\(sha\(receiptBytes\),'[0-9a-f]{64}'\);/, `assert.equal(sha(receiptBytes),'${shaOf(w('current-t3-basket/completion.json'))}');`);
  repinWeb(o.web, 'tests/helpers/currentT3BasketFixture.ts', /pooled\.cases\.length,\d+\)/, `pooled.cases.length,${basketCases})`);
  out.orders = { expired: shaOf(w('fresh-order/expired-recovery/originals.json.gz')), delayed: shaOf(join(delayed, 'originals.json.gz')), basketCases };
  // TWAP settlement: the web producer's families (tests/wire/nativeTwapPhysical.native.test.ts) and the indexer's
  // settlement and wallet-claim collector exports over them, each stored brotli-compressed as <name>.json.br;
  // tests/helpers/orderCorpus.ts pins the length and digest of every uncompressed original.
  const twap = join(o.runs('order-physical'), 'captures');
  const families = twapFamilies();
  const originals: [string, string][] = [
    ...Object.keys(families.settlement).map(family => [family, join(twap, `${family}.json`)] as [string, string]),
    ...[...Object.values(families.settlement), ...Object.values(families.claims), 'record-recovery-claims-collector']
      .map(name => [name, join(o.root, 'collectors', 'twap', `${name}.json`)] as [string, string])];
  // Every corpus tests/helpers/orderCorpus.ts loads is one this run renews: none is carried over from an earlier build.
  const loader = readFileSync(join(o.web, 'tests/helpers/orderCorpus.ts'), 'utf8');
  assert.deepEqual([...loader.matchAll(/^  "([a-z-]+)": \[\d+, '[0-9a-f]{64}'\],$/gm)].map(m => m[1]).sort(), originals.map(([name]) => name).sort(),
    'tests/helpers/orderCorpus.ts loads exactly the TWAP corpora this run renews');
  const pins: string[] = [];
  for (const [name, source] of originals.sort(([a], [b]) => a.localeCompare(b))) {
    const bytes = readFileSync(source);
    writeFileSync(w(`fresh-order/${name}.json.br`), brotliCompressSync(bytes, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: bytes.length } }));
    pins.push(`  ${JSON.stringify(name)}: [${bytes.length}, '${sha256(bytes)}'],`);
  }
  repinWeb(o.web, 'tests/helpers/orderCorpus.ts', /const originals = \{\n(?:  "[a-z-]+": \[\d+, '[0-9a-f]{64}'\],\n)+\} as const;/, `const originals = {\n${pins.sort().join('\n')}\n} as const;`);
  out.twap = Object.fromEntries(Object.keys(families.settlement).map(family => [family, JSON.parse(readFileSync(join(twap, `${family}.json`), 'utf8')).cases.length]));
  // Pools: the indexer's pooled pool-operation export, and the final-head reads of the record-retry withdrawal captures.
  copy(f('current-dlmm-native/pool-operations.json.gz'), w('fresh-pools/wallet-claims-collector.json.gz'));
  const retry = join(o.root, 'web', 'pool-retry'); rmSync(retry, { recursive: true, force: true }); mkdirSync(retry, { recursive: true });
  const liquidity = join(o.runs('liquidity'), 'captures'), retries = readdirSync(liquidity).filter(file => /^remove-retry-.*\.json$/.test(file)).sort();
  assert(retries.length > 0, 'withdrawal retry captures'); retries.forEach(file => copyFileSync(join(liquidity, file), join(retry, file)));
  execFileSync('node', [join(o.web, 'tests/helpers/currentPoolRecoveryReadFixture.cjs'), retry, w('fresh-pools/wallet-recovery-read.json.gz')], { cwd: o.web, stdio: 'inherit' });
  out.pools = { operations: shaOf(w('fresh-pools/wallet-claims-collector.json.gz')), recoveryReads: retries.length };
  out.poolEvidence = packWebPoolEvidence(o);
  // Launchpad operations: the operation and wallet-recovery collector exports, beside their native worlds.
  out.launchpadOperations = packWebLaunchpadOperations(o);
  // Launchpad holder and creation-retry corpora.
  out.launchpadCaptures = packWebLaunchpadCaptures(o);
  // T3Hub: the reduction of the contracts hub capture.
  const hubDir = join(o.root, 'contracts', 'hub'), hubCases = readdirSync(hubDir).filter(file => /^case-\d+\.json$/.test(file)).sort().map(file => join(hubDir, file));
  const hub = capturedHub(hubCases, o.manifest.targets.T3Hub.codeHash, o.manifest.targets.JettonV21Wallet.codeHash);
  writeFileSync(w('fresh-t3/captured-hub.json'), JSON.stringify(hub, null, 2) + '\n');
  out.capturedHub = { cases: hub.cases.length, sha256: shaOf(w('fresh-t3/captured-hub.json')) };
  // Coordinator routes, native wallet transfers, Options evidence, the Governance family wires, the spot/route/order
  // wire cells, the direct-spot physical capture and spot collector export, the signed-V5 browser swap, the platform's price
  // answers and the release manifests (packWebNative.ts).
  out.route = packWebRoute(o);
  out.walletTransfer = packWebWalletTransfer(o);
  out.options = packWebOptions(o);
  out.perps = packWebPerps(o, o.producerCommit('perps'));
  out.perpsTransport = packWebPerpsTransport(o);
  out.t3BurnRecord = packWebT3BurnRecord(o);
  out.governance = packWebGovernance(o, target => o.manifest.targets[target].codeHash);
  out.spotWires = packWebSpotWires(o, o.manifest.buildHash);
  out.spot = packWebSpot(o);
  out.spotSignedV5 = packWebSpotSignedV5(o, o.producerCommit('spot-signed-v5'));
  out.chainDegraded = packWebChainDegraded(o);
  out.prices = packWebPrices(o);
  // The tax corpora (packWebTax.ts), in their own process: they read through indexer loaders this run re-pinned. The
  // market swap's tax case is added to them after.
  out.tax = JSON.parse(execFileSync(join(__dirname, '../../../node_modules/.bin/tsx'), [join(__dirname, 'packWebTax.ts'), o.web, o.root], { encoding: 'utf8' }).trim().split('\n').at(-1)!);
  out.taxMarket = await packWebTaxMarket(o);
  out.release = packWebRelease(o);
  out.faucet = packWebFaucet(o);
  return out;
}

if (require.main === module) {
  // Self-check against a retained capture: tsx packWeb.ts <case-01.json> <case-02.json> <hub code hash> <reserve wallet code hash> <expected captured-hub.json>
  const [a, b, hash, reserveHash, expected] = process.argv.slice(2);
  const produced = capturedHub([a, b], hash, reserveHash, () => ''), retained = JSON.parse(readFileSync(expected, 'utf8'));
  produced.cases.forEach((c, i) => { c.source = retained.cases[i].source; });
  assert.equal(JSON.stringify(produced, null, 2) + '\n', readFileSync(expected, 'utf8'));
  console.log('captured-hub reduction reproduces', expected);
}

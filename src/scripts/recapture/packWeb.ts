import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants as zlib, gzipSync } from 'node:zlib';
import { Cell, loadTransaction } from '@ton/core';
import { sha256 } from './pool';
import { orderShard } from '../../orders/evidence';
import { emptyOwedArchive } from '../../runtime/currentOwedState';
import { saleArchiveReader, type CurrentLaunchpadOwedArchiveEvidence, type CurrentLaunchpadOwedArchiveRequest } from '../../runtime/launchpadOwedArchiveEvidence';
import { packWebChainDegraded, packWebGovernance, packWebOptions, packWebPerps, packWebOwedArchiveAppends, packWebPrices, packWebRelease, packWebRoute, packWebSpot, packWebSpotWires, packWebT3Operations, packWebWalletControls, packWebWalletTransfer } from './packWebNative';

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
export function capturedHub(cases: string[], hubCodeHash: string, reserveWalletCodeHash: string) {
  const reserve = new Set<string>();
  const out = cases.map(source => {
    const bytes = readFileSync(source), c = JSON.parse(bytes.toString('utf8'));
    assert.equal(c.schema, 'tonswap.factory-original-boundaries.v1');
    const rows = c.transactions as any[], code = (t: any) => Cell.fromBase64(t.codeBoc).hash().toString('hex'), hub = rows.filter(t => code(t) === hubCodeHash);
    assert(hub.length > 0, `${source}: no T3Hub transaction`); assert.equal(new Set(hub.map(t => t.account)).size, 1, `${source}: one T3Hub`);
    rows.filter(t => code(t) === reserveWalletCodeHash).forEach(t => reserve.add(t.codeBoc));
    const bodies = hub.flatMap(t => [...(t.incoming ? [['in', t.incoming]] : []), ...t.outgoing.map((m: any) => ['out', m])]
      .map(([direction, m]: any) => ({ direction, txHash: t.hash, op: op(m.bodyBoc), boc: m.bodyBoc, hash: m.bodyHash })));
    return { source, sourceSha256: sha256(bytes), testName: c.testName, address: hub[0].account, codeBoc: hub[0].codeBoc, state: hub.at(-1).afterDataBoc, bodies };
  });
  assert.equal(reserve.size, 1, 'the captures ran exactly one reserve wallet code');
  return { description: 'Reduced offline wire/state fixtures from preserved sandbox captures; not live-chain proof or qualification.', cases: out, reserveWalletCodeBoc: [...reserve][0] };
}

/**
 * fresh-t3/captured-wallet-claim.json comes from the indexer T3 collector (current-t3-operation-evidence-test.ts) over the
 * contracts `t3Recovery` capture, case-01: its first redeem is the settled burn; the hub-refused burn that the owner's
 * wallet then marks and cancels gives three recovery stages, each the collector's export over the original history
 * before the wallet's mark transaction, before its cancel transaction, and complete.
 */
export const T3_RECOVERY_STAGES = [['before-mark', 0x5433574b], ['before-cancel', 0x54335758], ['cancelled', null]] as const;
/** The redeem whose burn the hub refused: the one case of the complete export whose claim record is cancelled. */
const walletClaims = (exported: any) => exported.cases.filter((c: any) => c.walletClaimRequest);
function refusedBurn(complete: any) {
  const found = walletClaims(complete).filter((c: any) => c.walletClaimResponse.claims.records.some((r: any) => r.cancelled));
  assert.equal(found.length, 1, 'one cancelled T3 burn in the complete export'); return found[0];
}
/** The logical time of the refused burn wallet's transaction whose inbound message carries `op` (t3_wallet_mark / _cancel). */
export function t3RecoveryStageLt(capture: string, completeExport: string, op: number) {
  const wallet = refusedBurn(JSON.parse(readFileSync(completeExport, 'utf8'))).walletClaimRequest.wallet;
  const rows = JSON.parse(readFileSync(join(capture, 'case-01.json'), 'utf8')).transactions.filter((r: any) => r.account === wallet).map((r: any) => loadTransaction(Cell.fromBase64(r.boc).beginParse()))
    .filter((tx: any) => tx.inMessage?.info.type === 'internal' && tx.inMessage.body.bits.length >= 32 && tx.inMessage.body.beginParse().preloadUint(32) === op);
  assert.equal(rows.length, 1, `one ${op.toString(16)} transaction of the refused burn's wallet`); return rows[0].lt.toString();
}
export function capturedWalletClaim(exports: (stage: string) => string) {
  const read = (stage: string) => { const bytes = readFileSync(exports(stage)); return { bytes, value: JSON.parse(bytes.toString('utf8')) }; };
  // The collector's operation cases carry the web's T3 release identity (services/t3RedemptionBinding.ts).
  const complete = read('cancelled'), first = walletClaims(complete.value)[0], refused = refusedBurn(complete.value), binding = complete.value.cases[0].binding;
  const description = (stage: string) => `ton-indexer src/scripts/current-t3-operation-evidence-test.ts over the contracts t3Recovery capture (tests/system/T3RecoveryCapture.spec.ts) case-01${stage === 'cancelled' ? '' : `, history before the refused burn wallet's ${stage.slice(7)} transaction`}`;
  const recoveryStages = T3_RECOVERY_STAGES.map(([name]) => {
    const stage = read(name), c = walletClaims(stage.value).filter((x: any) => x.walletClaimRequest.queryId === refused.walletClaimRequest.queryId);
    assert.equal(c.length, 1, `${name}: the refused burn's request`); assert.deepEqual(stage.value.cases[0].binding, binding);
    return { name, source: description(name), sourceSha256: sha256(stage.bytes), originalPrefixBeforeLt: stage.value.originalPrefixBeforeLt,
      walletClaimRequest: c[0].walletClaimRequest, walletClaimResponse: c[0].walletClaimResponse, burnTransaction: c[0].burnTransaction };
  });
  return { schema: 'tonswap-browser-native-wallet-claim-fixture-v1', scope: complete.value.scope, source: description('cancelled'), sourceSha256: sha256(complete.bytes),
    capture: 'contracts npm run capture -- t3Recovery', producerReceiptSha256: complete.value.producerReceiptSha256, binding,
    walletClaimRequest: first.walletClaimRequest, walletClaimResponse: first.walletClaimResponse, burnTransaction: first.burnTransaction, recoveryStages };
}

/** The TWAP families the web producer order-physical writes, and the indexer collector exports over them the web reads. */
export function twapFamilies(recordWallet: boolean) {
  const refund = recordWallet ? 'record-refund-recovery' : 'recovery';
  const firstLeg = recordWallet ? 'record-firstleg-recovery' : 'firstleg-recovery';
  return {
    settlement: { physical: 'collector', permissionless: 'permissionless-collector', 'recovery-gaps': 'controls-collector',
      [refund + '-native']: refund + '-operation-collector', [firstLeg + '-native']: firstLeg + '-operation-collector' },
    claims: { [refund + '-native']: refund + '-claims-collector', [firstLeg + '-native']: firstLeg + '-claims-collector' },
  };
}
/** Families only the indexer's settlement collector reads in the re-capture (kept in the run, never packed into the web).
 * pool-claim: slice payouts parked as the pool's owed debt, then claimed by the owner. How an order card counts such an
 * output is an open owner decision (p2-wp3 I7), so no web fixture or test carries it until that decision lands. */
export const TWAP_INDEXER_FAMILIES = { 'pool-claim': 'pool-claim-collector' } as const;

/** `producerCommit` names the web commit a producer ran from (run.json). */
type WebPack = { web: string; producerCommit: (name: string) => string; runs: (name: string) => string; root: string; fixtures: string; manifest: { buildHash: string; targets: Record<string, { codeHash: string }> } };

/** The owed producer's 14 operation cases (tests/wire/currentOwedRecovery.native.test.ts), as the web loader counts them. */
export const OWED_CASE = /^(?:(?:direct|archive)-(?:delivered|refused)|protected-(?:failed|marked|delivered))-(?:default|x6)\.json$/;
/** The protected failed and marked cases, whose owed wallet-claim collector responses the web replays. */
export const OWED_CLAIM_CASE = /^protected-(?:failed|marked)-(?:default|x6)\.json$/;
/** The fields of each owed case the web reads; the account-complete histories stay in the indexer's current-owed. */
const OWED_WEB_FIELDS = ['schema', 'config', 'mode', 'manifest', 'plan', 'dispatch', 'stages', 'transactions', 'readSnapshots', 'expected', 'unixTime'];

/**
 * Strings of 64 or more characters that occur more than once are stored once, in `strings`, and referred to as
 * `{originalString: <index>}` (tests/helpers/currentOwedFixture.ts restores them); every other value is unchanged.
 */
function poolStrings(cases: unknown[]) {
  const seen = new Map<string, number>(), walk = (v: unknown): void => {
    if (typeof v === 'string') { if (v.length >= 64) seen.set(v, (seen.get(v) ?? 0) + 1); }
    else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  cases.forEach(walk);
  const strings = [...seen].filter(([, n]) => n > 1).map(([s]) => s), index = new Map(strings.map((s, i) => [s, i]));
  const pool = (v: unknown): unknown => typeof v === 'string' ? (index.has(v) ? { originalString: index.get(v) } : v)
    : Array.isArray(v) ? v.map(pool) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pool(x)])) : v;
  return { strings, cases: cases.map(pool) };
}

/**
 * tests/fixtures/current-owed: the web's selection of the owed producer's run (the same run the indexer's current-owed
 * corpus packs). native.json.gz holds each of the 14 operation cases with the fields the web reads, unchanged
 * (recoveryActions only where the producer recorded them, else empty); wallet-claims.json.gz the indexer owed wallet-claim
 * collector's exact responses for the four protected failed/marked cases; provenance.json the run's completion receipt,
 * each case's original digest, and the digests of both files and of the indexer corpus they come from.
 */
export function packWebOwed(o: WebPack) {
  const run = o.runs('owed'), captures = join(run, 'captures'), dir = join(o.web, 'tests/fixtures/current-owed');
  const responses = join(o.root, 'collectors', 'owed-wallet-claims-responses');
  const files = readdirSync(captures).filter(file => OWED_CASE.test(file)).sort();
  assert.equal(files.length, 14, 'the owed producer records 14 operation cases');
  const completion = JSON.parse(readFileSync(join(run, 'completion.json'), 'utf8'));
  assert.equal(completion.exitCode, 0); assert.deepEqual(completion.changedSources, []);
  const selected = files.map(file => {
    const bytes = readFileSync(join(captures, file)), original = JSON.parse(bytes.toString('utf8')), originalSha256 = sha256(bytes);
    assert.equal(completion.outputs.find((output: { path: string }) => output.path === `captures/${file}`)?.sha256, originalSha256, `${file}: completion receipt`);
    const capture = Object.fromEntries(OWED_WEB_FIELDS.map(field => { assert(Object.hasOwn(original, field), `${file}: ${field}`); return [field, original[field]]; }));
    return { file, originalSha256, capture: { ...capture, recoveryActions: original.recoveryActions ?? [] } };
  });
  const native = gzipSync(Buffer.from(JSON.stringify({ schema: 'tonswap-current-owed-web-inputs-v1', ...poolStrings(selected) })), { level: 9 });
  const claimFiles = readdirSync(responses).filter(file => OWED_CLAIM_CASE.test(file)).sort();
  assert.equal(claimFiles.length, 4, 'four protected failed/marked collector responses');
  const claims = gzipSync(Buffer.from(JSON.stringify({ schema: 'tonswap-current-owed-wallet-claim-fixture-v1',
    cases: claimFiles.map(file => ({ file, response: JSON.parse(readFileSync(join(responses, file), 'utf8')) })) })), { level: 9 });
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'native.json.gz'), native); writeFileSync(join(dir, 'wallet-claims.json.gz'), claims);
  const indexer = (file: string) => sha256(readFileSync(join(o.fixtures, 'current-owed', file)));
  const provenance = { schema: 'tonswap-current-owed-web-provenance-v1',
    scope: 'Unchanged selected native proof inputs and exact-head observations; full original/source closure qualified by the indexer ordinary currentOwedFixture gate. Synthetic sandbox consensus/transport only.',
    nativeSha256: sha256(native), originalsSha256: indexer('originals.json.gz'), sourceArchiveSha256: indexer('source-closure.json.gz'), producerCommit: o.producerCommit('owed'),
    completion, cases: selected.map(({ file, originalSha256 }) => ({ file, originalSha256 })), walletClaimsSha256: sha256(claims),
    walletClaimsScope: 'Exact current collector responses from all four original protected failed/marked cases. Full corresponding native source/transactions retained in the indexer currentOwedFixture.' };
  writeFileSync(join(dir, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');
  return { cases: selected.length, nativeSha256: provenance.nativeSha256, walletClaimsSha256: provenance.walletClaimsSha256 };
}

/**
 * Re-writes the web's native fixtures from this run: copies of the indexer corpora just packed (expired and delayed-init
 * orders, T3 basket, pool operations), the web TWAP producer's corpora and the indexer collector exports over them, the
 * web's own packers over this run's captures and collector exports (pool recovery reads, Launchpad wallet claims), the
 * owners' original wallet recovery commands (packWebWalletControls), the
 * T3Hub reduction of the contracts `hub` capture, the owed selection (packWebOwed), and the route, wallet-transfer,
 * Options, Governance-family, spot wire, direct-spot physical and collector, chain-degraded read, owed archive append,
 * T3 operation, platform price and release-manifest fixtures (packWebNative.ts). Returns digests.
 */
/**
 * The Launchpad corpora the web reads straight from captures (tests/fixtures/fresh-launchpad):
 * - holder-recovery-collector and holder-empty-collector (tests/helpers/currentLaunchpadHolder.ts): the holder recovery
 *   collector's export over the holder captures, and over the Launchpad producer's finalized sales (no holder owed). Each
 *   case names its complete world by index in `worlds`; every string of 128 characters or more is kept once in `strings`
 *   and referenced as { originalString: <index> }.
 * - archive-native (tests/launchpadArchiveNativeEvidence.test.ts): per configuration and archive stage, the complete
 *   capture's binding and head, its factory and Sale account reads, the stage's request and the owed-archive collector's
 *   answer to it.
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
      pool(verifiedJson(one.completePath, one.completeSha256)));
    return { cases: cases.length, sha256: write(w(output), { schema: data.schema, qualification: data.qualification, cases, worlds, strings }) };
  };
  const out: Record<string, unknown> = { holderRecovery: holder('holder-collector.json', 'holder-recovery-collector.json.gz'), holderEmpty: holder('holder-empty-collector.json', 'holder-empty-collector.json.gz') };
  const captures: unknown[] = [];
  for (const config of ['default', 'x6']) {
    const answers: { stage: string; sourceSha256: string; metadataSha256: string; request: CurrentLaunchpadOwedArchiveRequest;
      response: CurrentLaunchpadOwedArchiveEvidence }[] = json(c(`launchpad-archive-${config}.json`)).cases;
    for (const name of ['appended', 'consumed', 'appended-again']) {
      const dir = join(o.runs('launchpad-archive'), 'captures', config, name), files = readdirSync(dir).filter(file => file.endsWith('-complete.json'));
      assert.equal(files.length, 1, `${config}/${name}: one complete archive capture`);
      const matches = answers.filter(a => a.stage === name);
      assert.equal(matches.length, 1, `${config}/${name}: one collector answer`);
      const answer = matches[0], source = join(dir, files[0]);
      const capture = verifiedJson(source, answer.sourceSha256);
      const stage = verifiedJson(join(dir, 'archive.json'), answer.metadataSha256);
      assert.deepEqual(stage.request, answer.request, `${config}/${name}: original archive request`);
      const { network, releaseId, manifestHash, ...identity } = answer.request;
      assert.deepEqual(answer.response.request, identity, `${config}/${name}: collector response identity`);
      assert.equal(answer.response.releaseId, releaseId);
      assert.equal(answer.response.manifestHash, manifestHash);
      const read = (address: string) => {
        const i = capture.calls.findIndex((call: { kind: string; address: string }) => call.kind === 'account' && call.address === address);
        assert(i >= 0 && capture.results[i]?.kind === 'account', `${config}/${name}: the capture read account ${address}`);
        return { address, ...capture.results[i] };
      };
      const { response, request } = answer;
      assert.deepEqual(response.asOf, { masterchainSeqno: capture.head.seqno, unixTime: capture.head.utime, blockRootHash: capture.head.rootHashHex });
      assert(response.coverage.complete && response.holder?.address === request.sale && response.archive?.slot === request.slot);
      const account = read(request.sale);
      const { shard } = orderShard(response.holder.shardAccountBoc, request.sale);
      const state = shard.account?.storage.state;
      assert(state?.type === 'active' && state.state.code?.equals(Cell.fromBase64(account.code)) && state.state.data?.equals(Cell.fromBase64(account.data)));
      assert.equal(shard.lastTransactionLt.toString(), account.lastTx.lt);
      assert.equal(shard.lastTransactionHash.toString(16).padStart(64, '0'), account.lastTx.hash);
      const archive = saleArchiveReader({ codeHash: Cell.fromBase64(account.code).hash().toString('hex'), slot: request.slot,
        identity: { factory: request.factory, creator: request.creator, nonce: BigInt(request.nonce), model: request.model, role: 0 } })(shard, emptyOwedArchive(), false);
      assert.equal(response.archive.root, archive.root.toString(16).padStart(64, '0'));
      assert.equal(response.archive.count, String(archive.count));
      assert.equal(response.archive.total, String(archive.total));
      assert.deepEqual([stage.archive.count, stage.archive.total, stage.archive.root],
        [response.archive.count, response.archive.total, String(archive.root)]);
      assert.equal(response.archive.records.length, stage.archive.records.length);
      for (const [i, record] of response.archive.records.entries()) {
        const expected = stage.archive.records[i];
        assert.deepEqual([record.id, record.owner, record.amountRaw], [expected.id, expected.owner, expected.amountRaw]);
        assert(Cell.fromBase64(record.proofBoc).equals(Cell.fromBase64(expected.proofBoc)));
        const original = capture.completeTransactions.find((row: { transactionBoc: string }) => row.transactionBoc === record.appendTransaction.transactionBoc);
        assert.deepEqual(record.appendTransaction, original, 'archive append requires its original transaction and account boundaries');
      }
      captures.push({ config, name, source, sourceSha256: answer.sourceSha256, binding: capture.bindings, head: capture.head,
        accounts: [read(capture.bindings.factory), read(answer.request.sale)], request: answer.request, response: answer.response });
    }
  }
  out.archive = { captures: captures.length, sha256: write(w('archive-native.json.gz'), { schema: 'tonswap-launchpad-native-archive-parser-v1',
    qualification: 'Native original transaction and account cells. Synthetic sandbox release/head only; no deployment or consensus authority.', captures }) };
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

export function packWeb(o: WebPack) {
  const w = (file: string) => join(o.web, 'tests/fixtures', file), f = (file: string) => join(o.fixtures, file), out: Record<string, unknown> = {};
  const shaOf = (file: string) => sha256(readFileSync(file));
  // Orders: the indexer corpora are the web's corpora.
  copy(f('current-order-expired-native/originals.json.gz'), w('fresh-order/expired-recovery/originals.json.gz'));
  copy(f('current-order-expired-native/provenance.json'), w('fresh-order/expired-recovery/provenance.json'));
  repinWeb(o.web, 'tests/helpers/currentOrderExpiredFixture.ts', /digest\('hex'\) !== '[0-9a-f]{64}'\) throw Error\('Changed expired recovery originals'\)/,
    `digest('hex') !== '${shaOf(w('fresh-order/expired-recovery/originals.json.gz'))}') throw Error('Changed expired recovery originals')`);
  const delayed = w('fresh-order/delayed-init');
  rmSync(delayed, { recursive: true, force: true });
  copy(f('current-order-delayed-init/originals.json.gz'), join(delayed, 'originals.json.gz'));
  const delayedRun = JSON.parse(readFileSync(join(o.runs('order-delayed-init'), 'completion.json'), 'utf8'));
  writeFileSync(join(delayed, 'provenance.json'), JSON.stringify({ schema: 'tonswap-order-delayed-init-fixture-provenance-v1', producerCommit: o.producerCommit('order-delayed-init'),
    originalsSha256: shaOf(join(delayed, 'originals.json.gz')), runnerReceiptSha256: shaOf(join(o.runs('order-delayed-init'), 'completion.json')),
    sourceLockSha256: delayedRun.sourceLockSha256,
    scope: 'Original native sandbox transactions, states and getter answers of tests/wire/currentOrderDelayedInit.native.test.ts; synthetic localnet manifest and consensus labels. The indexer fixture current-order-delayed-init retains the source and artifact closure; no public-network claim.' }, null, 2) + '\n');
  repinWeb(o.web, 'tests/helpers/currentOrderDelayedFixture.ts', /digest\('hex'\) !== '[0-9a-f]{64}'\) throw Error\('Changed original delayed-init capture'\)/,
    `digest('hex') !== '${shaOf(join(delayed, 'originals.json.gz'))}') throw Error('Changed original delayed-init capture')`);
  // T3 basket: the indexer originals and this run's completion receipt.
  copy(f('current-t3-basket/originals.json.gz'), w('current-t3-basket/originals.json.gz'));
  copy(join(o.runs('t3-basket'), 'completion.json'), w('current-t3-basket/completion.json'));
  const basketCases = JSON.parse(require('node:zlib').gunzipSync(readFileSync(w('current-t3-basket/originals.json.gz'))).toString('utf8')).cases.length;
  repinWeb(o.web, 'tests/helpers/currentT3BasketFixture.ts', /assert\.equal\(sha\(bytes\),'[0-9a-f]{64}'\);/, `assert.equal(sha(bytes),'${shaOf(w('current-t3-basket/originals.json.gz'))}');`);
  repinWeb(o.web, 'tests/helpers/currentT3BasketFixture.ts', /assert\.equal\(sha\(receiptBytes\),'[0-9a-f]{64}'\);/, `assert.equal(sha(receiptBytes),'${shaOf(w('current-t3-basket/completion.json'))}');`);
  repinWeb(o.web, 'tests/helpers/currentT3BasketFixture.ts', /pooled\.cases\.length,\d+\)/, `pooled.cases.length,${basketCases})`);
  out.orders = { expired: shaOf(w('fresh-order/expired-recovery/originals.json.gz')), delayed: shaOf(join(delayed, 'originals.json.gz')), basketCases };
  // TWAP settlement: the web producer's families (tests/wire/nativeTwapPhysical.native.test.ts) and the indexer's
  // settlement and wallet-claim collector exports over them, each stored brotli-compressed as <name>.json.br;
  // tests/helpers/orderCorpus.ts pins the length and digest of every uncompressed original.
  const twap = join(o.runs('order-physical'), 'captures');
  const families = twapFamilies(!!o.manifest.targets.T3WalletRecord);
  const originals: [string, string][] = [
    ...Object.keys(families.settlement).map(family => [family, join(twap, `${family}.json`)] as [string, string]),
    ...[...Object.values(families.settlement), ...Object.values(families.claims)].map(name => [name, join(o.root, 'collectors', 'twap', `${name}.json`)] as [string, string])];
  if (o.manifest.targets.T3WalletRecord) {
    originals.push(['record-recovery-claims-collector',join(o.root,'collectors','twap','record-recovery-claims-collector.json')]);
  }
  // Keep previously pinned captures consumed by archived-wallet tests. Only files in this run
  // acquire a new digest. Verify each inherited pin against its existing compressed original.
  const renewed = new Set(originals.map(([name]) => name));
  const loader = readFileSync(join(o.web,'tests/helpers/orderCorpus.ts'),'utf8');
  const pins: string[] = [];
  for (const match of loader.matchAll(/^  "([a-z-]+)": \[(\d+), '([0-9a-f]{64})'\],$/gm)) {
    const [, name, length, digest] = match;
    if (renewed.has(name)) continue;
    const retained = brotliDecompressSync(readFileSync(w(`fresh-order/${name}.json.br`)));
    assert(retained.length === Number(length) && sha256(retained) === digest, 'Invalid archived order capture ' + name);
    pins.push(match[0]);
  }
  for (const [name, source] of originals.sort(([a], [b]) => a.localeCompare(b))) {
    const bytes = readFileSync(source);
    writeFileSync(w(`fresh-order/${name}.json.br`), brotliCompressSync(bytes, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: bytes.length } }));
    pins.push(`  ${JSON.stringify(name)}: [${bytes.length}, '${sha256(bytes)}'],`);
  }
  repinWeb(o.web, 'tests/helpers/orderCorpus.ts', /const originals = \{\n(?:  "[a-z-]+": \[\d+, '[0-9a-f]{64}'\],\n)+\} as const;/, `const originals = {\n${pins.sort().join('\n')}\n} as const;`);
  out.twap = Object.fromEntries(Object.keys(families.settlement).map(family => [family, JSON.parse(readFileSync(join(twap, `${family}.json`), 'utf8')).cases.length]));
  // Pools: the indexer's pooled pool-operation export, and the final-head reads of the six withdrawal retry captures.
  copy(f('current-dlmm-native/pool-operations.json.gz'), w('fresh-pools/wallet-claims-collector.json.gz'));
  const retry = join(o.root, 'web', 'pool-retry'); rmSync(retry, { recursive: true, force: true }); mkdirSync(retry, { recursive: true });
  const liquidity = join(o.runs('liquidity'), 'captures'), retries = readdirSync(liquidity).filter(file => /^remove-retry-.*\.json$/.test(file)).sort();
  assert(retries.length > 0, 'withdrawal retry captures'); retries.forEach(file => copyFileSync(join(liquidity, file), join(retry, file)));
  execFileSync('node', [join(o.web, 'tests/helpers/currentPoolRecoveryReadFixture.cjs'), retry, w('fresh-pools/wallet-recovery-read.json.gz')], { cwd: o.web, stdio: 'inherit' });
  out.pools = { operations: shaOf(w('fresh-pools/wallet-claims-collector.json.gz')), recoveryReads: retries.length };
  // Launchpad wallet claims: the web packer over the three indexer collector exports.
  const c = (name: string) => join(o.root, 'collectors', name), claims = w('fresh-launchpad/wallet-claims-collector.json.gz');
  rmSync(claims, { force: true });
  execFileSync('node', [join(o.web, 'tests/helpers/currentLaunchpadClaimsFixture.cjs'), claims, c('launchpad-wallet-claims.json'), c('launchpad-operations.json'), c('launchpad-wallet-recovery.json')],
    { cwd: o.web, stdio: 'inherit' });
  out.launchpadClaims = shaOf(claims);
  // Launchpad holder, archive and creation-retry corpora.
  out.launchpadCaptures = packWebLaunchpadCaptures(o);
  // The owners' original wallet recovery commands in the pool withdrawal and Launchpad wallet-recovery captures.
  out.walletControls = packWebWalletControls(o);
  // T3Hub: the reduction of the contracts hub capture.
  const hubDir = join(o.root, 'contracts', 'hub'), hubCases = readdirSync(hubDir).filter(file => /^case-\d+\.json$/.test(file)).sort().map(file => join(hubDir, file));
  const hub = capturedHub(hubCases, o.manifest.targets.T3Hub.codeHash, o.manifest.targets.JettonV21Wallet.codeHash);
  writeFileSync(w('fresh-t3/captured-hub.json'), JSON.stringify(hub, null, 2) + '\n');
  out.capturedHub = { cases: hub.cases.length, sha256: shaOf(w('fresh-t3/captured-hub.json')) };
  // T3 wallet claim: the indexer T3 collector's exports over the contracts t3Recovery capture.
  const claim = capturedWalletClaim(stage => join(o.root, 'collectors', 't3', `${stage}.json`)), record = claim.recoveryStages[0].walletClaimResponse.claims.records[0];
  writeFileSync(w('fresh-t3/captured-wallet-claim.json'), JSON.stringify(claim, null, 2) + '\n');
  repinWeb(o.web, 'tests/t3RedemptionSettlement.test.ts', /toMatchObject\(\{id:'\d+',originLt:'\d+',attempt:'\d+',queryId:'\d+'\}\)/,
    `toMatchObject({id:'${record.id}',originLt:'${record.originLt}',attempt:'${record.attempt}',queryId:'${record.queryId}'})`);
  out.capturedWalletClaim = { sha256: shaOf(w('fresh-t3/captured-wallet-claim.json')), stages: claim.recoveryStages.length, refusedBurn: record.queryId };
  // T3 mint and redeem operation evidence: the same collector's operation responses over both t3Recovery cases.
  out.t3Operations = packWebT3Operations(o);
  // Owed claims: the web's selection of the owed producer's run and the indexer owed wallet-claim collector's responses.
  out.owed = packWebOwed(o);
  // Coordinator routes, native wallet transfers, Options evidence, the Governance family wires, the spot/route/order
  // wire cells, the direct-spot physical capture and spot collector export, the platform's price answers and the release
  // manifests (packWebNative.ts).
  out.route = packWebRoute(o);
  out.walletTransfer = packWebWalletTransfer(o);
  out.options = packWebOptions(o);
  out.perps = packWebPerps(o, o.producerCommit('perps'));
  out.governance = packWebGovernance(o, target => o.manifest.targets[target].codeHash);
  out.spotWires = packWebSpotWires(o, o.manifest.buildHash);
  out.spot = packWebSpot(o);
  out.chainDegraded = packWebChainDegraded(o);
  out.owedArchiveAppends = packWebOwedArchiveAppends(o, o.fixtures);
  out.prices = packWebPrices(o);
  out.release = packWebRelease(o);
  return out;
}

if (require.main === module) {
  // Self-check against a retained capture: tsx packWeb.ts <case-01.json> <case-02.json> <hub code hash> <reserve wallet code hash> <expected captured-hub.json>
  const [a, b, hash, reserveHash, expected] = process.argv.slice(2);
  const produced = capturedHub([a, b], hash, reserveHash), retained = JSON.parse(readFileSync(expected, 'utf8'));
  produced.cases.forEach((c, i) => { c.source = retained.cases[i].source; });
  assert.equal(JSON.stringify(produced, null, 2) + '\n', readFileSync(expected, 'utf8'));
  console.log('captured-hub reduction reproduces', expected);
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cell, loadTransaction } from '@ton/core';
import { sha256 } from './pool';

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
export const TWAP_FAMILIES = { physical: 'collector', permissionless: 'permissionless-collector', 'recovery-gaps': 'controls-collector',
  'recovery-native': 'recovery-operation-collector', 'firstleg-recovery-native': 'firstleg-recovery-operation-collector' } as const;
export const TWAP_CLAIMS = { 'recovery-native': 'recovery-claims-collector', 'firstleg-recovery-native': 'firstleg-recovery-claims-collector' } as const;

type WebPack = { web: string; webCommit: string; runs: (name: string) => string; root: string; fixtures: string; manifest: { targets: Record<string, { codeHash: string }> } };

/**
 * Re-writes the web's native fixtures from this run: copies of the indexer corpora just packed (expired and delayed-init
 * orders, T3 basket, pool operations), the web TWAP producer's corpora and the indexer collector exports over them, the
 * web's own packers over this run's captures and collector exports (pool recovery reads, Launchpad wallet claims), and
 * the T3Hub reduction of the contracts `hub` capture. Returns digests.
 */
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
  writeFileSync(join(delayed, 'provenance.json'), JSON.stringify({ schema: 'tonswap-order-delayed-init-fixture-provenance-v1', producerCommit: o.webCommit,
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
  // TWAP settlement: the web producer's five families (tests/wire/nativeTwapPhysical.native.test.ts) and the indexer's
  // settlement and wallet-claim collector exports over them.
  const twap = join(o.runs('order-physical'), 'captures');
  for (const family of Object.keys(TWAP_FAMILIES)) copy(join(twap, `${family}.json`), w(`fresh-order/${family}.json`));
  for (const name of [...Object.values(TWAP_FAMILIES), ...Object.values(TWAP_CLAIMS)]) copy(join(o.root, 'collectors', 'twap', `${name}.json`), w(`fresh-order/${name}.json`));
  out.twap = Object.fromEntries(Object.keys(TWAP_FAMILIES).map(family => [family, JSON.parse(readFileSync(w(`fresh-order/${family}.json`), 'utf8')).cases.length]));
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

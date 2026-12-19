/** A TWAP slice the pool refuses when the slice's forward no longer pays a refund or a funded debt account (basechain gas
 * prices rose while it was in flight). The pool records the slice as a deferred debt to the order: its OwedCredited log,
 * its journal commitment and an OwedOpen to the debt account sent with neither value nor StateInit, so the account stays
 * EMPTY and the order hears nothing (contracts/dlmm/pool.tolk pool_refuse; tests/dlmm/DlmmUnfundedCredit.spec.ts).
 * The owner closes the stuck order (deferred-owed: the account is proven absent at the head), then repairs the account from
 * the pool's journal and claims it, which pays the order and the closed order forwards the tokens (deferred-claimed).
 * Order settlement evidence must accept the deferred opening from the pool's own authenticated log and journal and be
 * complete at both stages.
 *
 * The capture is the web producer's original record-pool-deferred-native.json (tests/wire/nativeTwapPhysical.native.test.ts,
 * "pool-deferred"), retained in fixtures/order-pool-deferred.json.gz so the ordinary gate needs no sibling:
 *   tsx src/scripts/order-deferred-debt-evidence-test.ts                    check the retained capture
 *   tsx src/scripts/order-deferred-debt-evidence-test.ts --refresh <path>   retain a new capture of that producer */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { beginCell, Cell } from '@ton/core';
import { hashReleaseManifest } from '../config/runtimeManifest';
import { boundaryState } from '../runtime/physicalEvidence';
import { collectSpotOperationEvidence, isPoolDeferredDebt, spotEvidenceTransactions } from '../runtime/spotOperationEvidence';
import { readSpotOperationRequest, type CurrentOrderSettlementSpotRequest } from '../runtime/spotOperationRequest';
import { activeOrderAccount, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { bindOrderCaptureTemplates, originalOrderCreations, scopedSpotEvidenceManifest, spotEvidenceFixtureAdapter } from './current-spot-operation-evidence-test';

const fixturePath = join(__dirname, 'fixtures/order-pool-deferred.json.gz');
const SCHEMA = 'tonswap-order-physical-native-v2';

function load() {
  if (process.argv[2] === '--refresh') {
    const source = process.argv[3]; assert(source && isAbsolute(source), 'Supply the absolute path of record-pool-deferred-native.json');
    const bytes = readFileSync(source), capture = JSON.parse(bytes.toString('utf8'));
    assert.equal(capture.schema, SCHEMA); assert.deepEqual(capture.cases.map((c: { scenario: string }) => c.scenario), ['deferred-owed', 'deferred-claimed']);
    writeFileSync(fixturePath, gzipSync(bytes, { level: 9 }));
  }
  const capture = JSON.parse(gunzipSync(readFileSync(fixturePath)).toString('utf8'));
  assert.equal(capture.schema, SCHEMA);
  return capture;
}

async function main() {
  const capture = load(), originalNow = Date.now;
  const targets: Record<string, { codeHash: string }> = capture.artifacts;
  const opcode = (row: OrderTransactionEvidence) => { const m = verifyOrderTransaction(row).tx.inMessage;
    return m && !m.body.isExotic && m.body.bits.length >= 32 ? m.body.beginParse().preloadUint(32) : null; };
  try {
    for (const c of capture.cases) {
      const rows = c.transactions as OrderTransactionEvidence[]; rows.forEach(verifyOrderTransaction);
      const debt: string = c.deferred.account;
      const run = async (patch: (manifest: ReturnType<typeof scopedSpotEvidenceManifest>) => void = () => {}) => {
        const manifest = scopedSpotEvidenceManifest(c.pool.address, c.pool.dataBoc, c.tokens);
        bindOrderCaptureTemplates(manifest, targets);
        const currentFactory = c.currentAccounts.find((row: any) => row.address === c.factory);
        const currentOrder = c.currentAccounts.find((row: any) => row.address === c.order);
        manifest.contracts.SpotOrderFactory = { address: c.factory, codeHash: Cell.fromBase64(boundaryState(c.factory, currentFactory.shardAccountBoc, 1).state.codeBoc!).hash().toString('hex') };
        manifest.templates.SpotOrder = Cell.fromBase64(boundaryState(c.order, currentOrder.shardAccountBoc, 1).state.codeBoc!).hash().toString('hex');
        manifest.contracts.GasVault = { ...manifest.contracts.GasVault!, address: c.gasVault };
        patch(manifest); manifest.manifestHash = hashReleaseManifest(manifest);
        const request: CurrentOrderSettlementSpotRequest = { kind: 'order-settlement', network: 'localnet', releaseId: manifest.releaseId,
          manifestHash: manifest.manifestHash, owner: c.owner, factory: c.factory, order: c.order, nonce: c.nonce,
          pool: c.pool.address, inputRoot: c.tokens[c.side].root, termsBoc: c.termsBoc,
          termsHash: Cell.fromBase64(c.termsBoc).hash().toString('hex'), funding: c.funding, creations: originalOrderCreations(rows, c.factory, c.owner, c.nonce) };
        Date.now = () => c.now * 1000;
        const a = spotEvidenceFixtureAdapter(manifest, c.currentAccounts, rows, c.now, c.getters);
        const response = await collectSpotOperationEvidence(manifest, a.source, a.store, readSpotOperationRequest(request, manifest));
        assert('absentAccounts' in response);
        return { response, returned: spotEvidenceTransactions(response) };
      };
      const { response, returned } = await run();
      assert.deepEqual(response.coverage, { complete: true, gaps: [] }, `${c.scenario}: the pool's deferred debt belongs to the order`);
      // The pool transaction that recorded the debt is part of the settlement; the opening's delivery moved nothing and is not walked.
      assert(returned.some(row => row.account === c.pool.address && verifyOrderTransaction(row).tx.outMessages.values().some(m =>
        m.info.type === 'internal' && m.info.dest.toRawString() === debt && !m.init && m.info.value.coins === 0n)), `${c.scenario}: original deferral`);
      assert(!returned.some(row => row.account === debt && opcode(row) === 0x4f574f50), `${c.scenario}: no delivery of the deferred opening`);
      if (c.scenario === 'deferred-owed') {
        assert.deepEqual(response.absentAccounts, [debt], 'the never-repaired account is proven absent at the head');
        assert(!response.accounts.some(row => row.address === debt));
      } else {
        assert.deepEqual(response.absentAccounts, []);
        assert(response.accounts.some(row => row.address === debt), 'the repaired account is a current account');
        const [claim] = c.claimDispatches;
        assert(returned.some(row => row.account === debt && verifyOrderTransaction(row).hash === claim.hash && opcode(row) === 0x4f57434c), 'original claim');
        assert(returned.some(row => row.account === c.owner && verifyOrderTransaction(row).tx.outMessages.values().some(m =>
          m.info.type === 'internal' && m.info.dest.toRawString() === debt && m.body.hash().toString('hex') === claim.bodyHash)), 'owner claim approval');
      }
      // The deferral is the pool's debt only with its own OwedCredited log and journal commitment in that transaction.
      const deferral = returned.find(row => row.account === c.pool.address && verifyOrderTransaction(row).tx.outMessages.values().some(m =>
        m.info.type === 'internal' && m.info.dest.toRawString() === debt))!, tx = verifyOrderTransaction(deferral);
      const opening = tx.tx.outMessages.values().find(m => m.info.type === 'internal')!.body.beginParse();
      opening.skip(32); const id = opening.loadUintBig(64), entry = opening.loadRef();
      const logs = tx.tx.outMessages.values().flatMap(m => m.info.type === 'external-out' ? [m.body] : []);
      const manifest = scopedSpotEvidenceManifest(c.pool.address, c.pool.dataBoc, c.tokens);
      const [before, after] = [tx.before, tx.after].map(state => activeOrderAccount(state, targets.DlmmPool.codeHash).data);
      const credited = (body: Cell) => body.bits.length >= 32 && body.beginParse().preloadUint(32) === 0x4a4f5743;
      assert.equal(id.toString(), c.deferred.id); assert.equal(isPoolDeferredDebt(manifest, c.pool.address, before, after, logs, id, entry), true);
      const record = entry.beginParse(), other = beginCell().storeUint(record.loadUint(8), 8).storeAddress(record.loadAddress()).storeCoins(record.loadCoins() - 1n).storeSlice(record).endCell();
      for (const [name, args] of [['no log', [before, after, logs.filter(body => !credited(body)), id, entry]], ['two logs', [before, after, [...logs, ...logs.filter(credited)], id, entry]],
        ['no journal step', [after, after, logs, id, entry]], ['another record', [before, after, logs, id, other]], ['another id', [before, after, logs, id + 1n, entry]]] as const)
        assert.equal(isPoolDeferredDebt(manifest, c.pool.address, ...(args as unknown as [Cell, Cell, Cell[], bigint, Cell])), false, `${c.scenario}: ${name}`);
      const unreadLedger = scopedSpotEvidenceManifest(c.pool.address, c.pool.dataBoc, c.tokens);
      unreadLedger.contracts.Treasury = { ...unreadLedger.contracts.Treasury!, address: `0:${'11'.repeat(32)}` };
      assert.equal(isPoolDeferredDebt(unreadLedger, c.pool.address, before, after, logs, id, entry), false, `${c.scenario}: another release's pool peers`);
      console.log(c.scenario, returned.length, response.absentAccounts.length);
    }
  } finally { Date.now = originalNow; }
  console.log('Order settlement evidence accepts the pool\'s authenticated deferred debt before and after its repair and claim.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

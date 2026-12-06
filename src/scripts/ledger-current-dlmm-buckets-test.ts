import assert from 'node:assert/strict';
import { decodeCurrentDlmmOperations, type CurrentDlmmEconomics } from '../ledger/currentDlmmEconomics';
import { decodeCurrentDlmmOrders } from '../ledger/currentDlmmOrderProof';
import type { CurrentDlmmProofBinding, CurrentT3TransactionEvidence } from '../ledger/currentDlmmPhysical';
import { projectOwnerLedger } from '../ledger/project';
import { currentDlmmFixtureBinding, currentDlmmFixtures, currentDlmmMarketOriginals, currentDlmmOrderOriginals, currentDlmmRecoveryOriginals, currentDlmmSpotOriginals } from './support/currentDlmmFixture';
import { currentOrderRecoveryBinding, currentOrderRecoveryOriginals } from './support/currentDlmmOrderRecoveryFixture';
import { currentRouteFixture } from './support/currentRouteFixture';
import { assertCurrentDlmmBuckets, currentDlmmLedgerInput, currentDlmmRouteBinding } from './support/currentDlmmLedger';

/** Every DLMM fixture, decoded and, where the capture keeps complete histories,
 * projected: each current DLMM record names the bound pool's T3 root, and its
 * cash legs fall into the paid buckets by that root. A record whose buckets are
 * exchanged, or whose root is the other token, fails the same check. */
type Case = { label: string; binding: CurrentDlmmProofBinding; owner: string; transactions: CurrentT3TransactionEvidence[]; project: boolean };
const cases: Case[] = [];
for (const c of currentDlmmFixtures())
  cases.push({ label: `pool-operations ${c.file}`, binding: currentDlmmFixtureBinding(c), owner: c.request.owner, transactions: c.response.transactions, project: false });
for (const sample of currentDlmmRecoveryOriginals()) {
  const c = sample.capture ?? sample;
  cases.push({ label: `pool-recovery ${sample.file ?? c.file}`, binding: currentDlmmFixtureBinding(c), owner: c.request.owner, transactions: c.completeTransactions, project: true });
}
for (const c of currentDlmmSpotOriginals())
  cases.push({ label: `spot ${c.file}`, binding: currentDlmmFixtureBinding(c), owner: c.request.owner, transactions: c.completeTransactions, project: true });
for (const c of currentDlmmOrderOriginals())
  cases.push({ label: `order ${c.file}`, binding: currentDlmmFixtureBinding(c), owner: c.original.wallet, transactions: c.completeTransactions, project: true });
for (const c of currentOrderRecoveryOriginals())
  cases.push({ label: `order-recovery ${c.file}`, binding: currentOrderRecoveryBinding(c), owner: c.original.wallet, transactions: c.completeTransactions, project: false });
for (const c of currentDlmmMarketOriginals())
  cases.push({ label: `market ${c.file}`, binding: currentDlmmFixtureBinding(c), owner: c.request?.owner ?? c.original.wallet, transactions: c.completeTransactions, project: false });
for (const { file, capture } of currentRouteFixture().cases())
  cases.push({ label: `route ${file}`, binding: currentDlmmRouteBinding(capture), owner: capture.request.owner, transactions: capture.completeTransactions, project: true });

const records: { label: string; e: CurrentDlmmEconomics; binding: CurrentDlmmProofBinding }[] = [];
const check = (label: string, e: CurrentDlmmEconomics, binding: CurrentDlmmProofBinding) => {
  const pool = binding.pools.find(p => p.pool === e.pool);
  assert(pool, `${label}: record of a bound pool`);
  assert.equal(e.t3Root, pool.t3.root, `${label}: t3Root is the bound pool's T3 root`);
  assertCurrentDlmmBuckets(label, e);
  records.push({ label, e, binding });
};

async function main() {
  let projected = 0;
  for (const c of cases) {
    assert(new Set(c.binding.pools.map(p => p.t3.root)).size === 1, `${c.label}: every bound pool trades against one T3`);
    const decoded = [...decodeCurrentDlmmOperations(c.owner, c.binding, c.transactions).map(o => o.economics),
      ...decodeCurrentDlmmOrders(c.owner, c.binding, c.transactions).map(o => o.economics)];
    for (const e of decoded) check(`${c.label} decoded ${e.kind} ${e.dispatch.hash}`, e, c.binding);
    if (!c.project) continue;
    const { events } = await projectOwnerLedger(currentDlmmLedgerInput(c.binding, c.owner, c.transactions));
    for (const event of events) {
      const e = event.settlement?.currentDlmm;
      if (!e) continue;
      check(`${c.label} published ${event.kind} ${event.id}`, e, c.binding);
      projected++;
    }
  }
  const credited = (e: CurrentDlmmEconomics, t3: boolean) => e.cash.some(l => l.direction === 'in' && (l.root === e.t3Root) === t3);
  assert(records.some(r => credited(r.e, true)) && records.some(r => credited(r.e, false)), 'fixtures credit both T3 and the other token');
  assert(projected > 0, 'projected records carry the root too');
  let refused = 0;
  for (const { label, e, binding } of records) {
    if (e.paidOutT3Raw === e.paidOutXRaw) continue;
    assert.throws(() => assertCurrentDlmmBuckets(label, { ...e, paidOutT3Raw: e.paidOutXRaw, paidOutXRaw: e.paidOutT3Raw }), /sum to paidOut/, `${label}: exchanged buckets fail`);
    refused++;
    const other = binding.pools.find(p => p.pool === e.pool)!.x.root;
    if (e.cash.some(l => l.direction === 'in' && (l.root === e.t3Root || l.root === other)))
      assert.throws(() => assertCurrentDlmmBuckets(label, { ...e, t3Root: other }), /sum to paidOut/, `${label}: the other token's root fails`);
  }
  assert(refused > 0, 'exchanged buckets were exercised');
  console.log(`Current DLMM buckets: ${records.length} records (${projected} published) from ${cases.length} fixture cases name the bound pool's T3 root; credits match paidOutT3Raw/paidOutXRaw by root, and ${refused} records with exchanged buckets fail.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

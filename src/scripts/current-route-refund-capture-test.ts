import assert from 'node:assert/strict';
import { Cell, loadTransaction } from '@ton/core';
import { currentRouteRefundFixture } from './support/currentRouteRefundFixture';

// Each original routeRefund case is a real two-pool route that SwapCoordinator refused at the second hop: exactly one
// coordinator RouteEvent, with the case's reason (DEADLINE 4, ADDRESS 5, VALUE 6) and a refund status (REFUND 1 or
// REFUND_PLAIN 3); in the same transaction the coordinator sends the first hop's T3 (the event's amount) to the event's
// beneficiary through its T3 wallet, whose transaction is captured; and the second pool has no transaction after it.
const REASON: Record<string, number> = { deadline: 4, address: 5, value: 6 };
const TEP74_TRANSFER = 0x0f8a7ea5;
const parse = (row: { boc: string }) => loadTransaction(Cell.fromBase64(row.boc).beginParse());
export function routeRefundEvents(fixture = currentRouteRefundFixture()) {
  return fixture.cases.map(c => {
    const kind = /on (deadline|value|address) and/.exec(c.testName)?.[1]; assert(kind, c.testName);
    const coordinator = c.rows.filter(row => Cell.fromBase64(row.codeBoc).hash().toString('hex') === fixture.coordinatorCodeHash);
    const events = coordinator.flatMap(row => [...parse(row).outMessages.values()]
      .filter(m => m.info.type === 'external-out' && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === fixture.routeEventOp)
      .map(m => { const s = m.body.beginParse(); s.loadUint(32);
        const event = { account: row.account as string, lt: BigInt(row.lt), queryId: s.loadUintBig(64), status: s.loadUint(8), reason: s.loadUint(8),
          amount: s.loadCoins(), pool: s.loadMaybeAddress()?.toRawString() ?? null, beneficiary: s.loadAddress().toRawString() }; s.endParse();
        // The refund: the coordinator's TEP-74 transfer of the event's amount to the beneficiary, sent in the same transaction.
        const refunds = [...parse(row).outMessages.values()].flatMap(out => {
          if (out.info.type !== 'internal' || out.body.bits.length < 32) return [];
          const b = out.body.beginParse(); if (b.loadUint(32) !== TEP74_TRANSFER) return [];
          b.loadUintBig(64); const amount = b.loadCoins(), destination = b.loadAddress().toRawString();
          return [{ wallet: out.info.dest.toRawString(), createdLt: out.info.createdLt, amount, destination }];
        });
        return { ...event, refunds }; }));
    return { name: c.name, kind, events, rows: c.rows };
  });
}
export function assertRouteRefunds(fixture = currentRouteRefundFixture()) {
  const cases = routeRefundEvents(fixture);
  assert.equal(cases.length, 6);
  assert.deepEqual(cases.map(c => c.kind).sort(), ['address', 'address', 'deadline', 'deadline', 'value', 'value']);
  for (const c of cases) {
    assert.equal(c.events.length, 1, c.name); const [e] = c.events;
    assert.equal(e.reason, REASON[c.kind], c.name); assert(e.status === 1 || e.status === 3, c.name); assert(e.amount > 0n && e.pool, c.name);
    assert.equal(e.refunds.length, 1, `${c.name}: one refund transfer`); const [refund] = e.refunds;
    assert.equal(refund.amount, e.amount, c.name); assert.equal(refund.destination, e.beneficiary, c.name);
    const debit = c.rows.filter(row => row.account === refund.wallet).map(parse).filter(tx => tx.inMessage?.info.type === 'internal'
      && tx.inMessage.info.src.toRawString() === e.account && tx.inMessage.info.createdLt === refund.createdLt);
    assert.equal(debit.length, 1, `${c.name}: the coordinator T3 wallet's refund debit is captured`);
    assert(!c.rows.some(row => row.account === e.pool && BigInt(row.lt) > e.lt), `${c.name}: the second pool executed after the refusal`);
    console.log(c.name, c.kind, e.status === 1 ? 'refund' : 'plain refund', e.amount.toString());
  }
  console.log('Current route refunds: six original coordinator refusals (deadline, value, address; default/x6) each refund the first hop once.');
}
if (require.main === module) assertRouteRefunds();

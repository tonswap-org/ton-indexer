import assert from 'node:assert/strict';
import { Cell, loadTransaction } from '@ton/core';
import { currentRouteRefundFixture } from './support/currentRouteRefundFixture';
import { currentDlmmCoordinatorRefund } from '../ledger/currentDlmmRouteProof';
import { decodeRouteCont, decodeSwap } from '../ledger/currentDlmmState';
import { currentT3ActiveState, decodeSpotTokenTransfer, readT3WalletStorage, verifyCurrentT3Transaction, verifySpotMessageLink, type CurrentDlmmWallet, type CurrentT3Transaction } from '../ledger/currentDlmmPhysical';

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

/** The route proof's coordinator-refund step on each original refusal. The capture is not an owner ledger (its request
 * was enqueued at the owner's X wallet, histories are filtered, the T3 master is a test master), so this checks the step
 * itself: from the coordinator wallet's credit of the first hop's T3 to the owner's T3 credit. The token identity is
 * read from the captured wallet states; every row stays an authenticated original. */
export function assertCoordinatorRefundProofs(fixture = currentRouteRefundFixture()) {
  const digest = (c: Cell) => c.hash().toString('hex');
  let refused = 0;
  for (const c of routeRefundEvents(fixture)) {
    const evidence = c.rows.map(row => ({ account: row.account, transactionBoc: row.boc, beforeShardAccountBoc: row.before.originalShardAccount, afterShardAccountBoc: row.after.originalShardAccount }));
    const txs = evidence.map(verifyCurrentT3Transaction), [event] = c.events;
    const code = (t: CurrentT3Transaction) => { const s = t.after.account?.storage.state; return s?.type === 'active' && s.state.code ? digest(s.state.code) : null; };
    // The owner's request: the TEP-74 transfer whose SWP3 names the coordinator as recipient.
    const requests = txs.flatMap(t => { const m = t.tx.inMessage; if (m?.info.type !== 'internal' || m.body.bits.length < 32 || m.body.beginParse().preloadUint(32) !== TEP74_TRANSFER) return [];
      try { const r = decodeSpotTokenTransfer(m.body), outer = decodeSwap(r.payload); return outer && outer.recipient.toRawString() === event.account ? [{ owner: m.info.src.toRawString(), outer }] : []; } catch { return []; } });
    assert.equal(requests.length, 1, `${c.name}: one original route request`); const { owner, outer } = requests[0];
    const cont = outer.fwdPayload ? decodeRouteCont(outer.fwdPayload) : null, inner = cont ? decodeSwap(cont.swap) : null; assert(cont && inner, c.name);
    const accepted = txs.filter(t => t.account === event.account && t.tx.lt === event.lt); assert.equal(accepted.length, 1, c.name);
    const credits = txs.filter(t => verifySpotMessageLink(t, accepted[0])); assert.equal(credits.length, 1, `${c.name}: the coordinator wallet credit`);
    const credit = credits[0], sources = txs.filter(t => verifySpotMessageLink(t, credit)); assert.equal(sources.length, 1, `${c.name}: the first pool's payout`);
    const payout = sources[0].tx.inMessage; assert(payout?.info.type === 'internal', c.name);
    const first = payout.info.src.toRawString(), transfer = decodeSpotTokenTransfer(payout.body);
    const t3Code = code(credit)!, storage = readT3WalletStorage(currentT3ActiveState(credit.after, t3Code).data), t3Root = storage.master.toRawString();
    const t3Wallet = (who: string): CurrentDlmmWallet => { const found = [...new Set(txs.filter(t => code(t) === t3Code && readT3WalletStorage(currentT3ActiveState(t.after, t3Code).data).owner.toRawString() === who).map(t => t.account))];
      assert.equal(found.length, 1, `${c.name}: one T3 wallet of ${who}`); return { address: found[0], owner: who, root: t3Root, codeHash: t3Code }; };
    const wallet = t3Wallet(event.account), to = t3Wallet(owner);
    assert.equal(wallet.address, credit.account, c.name); assert.equal(storage.owner.toRawString(), event.account, c.name);
    const identity = { t3: { root: t3Root, walletCodeHash: t3Code }, x: { root: '', walletCodeHash: '' },
      release: { templates: { T3Wallet: t3Code, T3RecoveryProof: storage.proofCodeHash.toString(16).padStart(64, '0'), JettonV21Wallet: '' }, vendor: { stablecoin: { wallet: { codeHash: '' } } } } } as any;
    const b = { identity }, pool2 = cont.pool.toRawString(), coordinatorCode = code(accepted[0])!;
    assert.equal(coordinatorCode, fixture.coordinatorCodeHash, c.name);
    const prove = (o: Partial<{ txs: CurrentT3Transaction[]; owner: string; pool2: string; first: string; fwd: bigint; code: string; to: CurrentDlmmWallet }> = {}) =>
      currentDlmmCoordinatorRefund(o.txs ?? txs, { credit, transfer }, o.first ?? first, o.pool2 ?? pool2, o.owner ?? owner, o.fwd ?? inner.refundFwdGram, wallet, o.code ?? coordinatorCode, o.to ?? to, b);
    const proved = prove(); assert(proved, `${c.name}: coordinator refund proved`);
    assert.deepEqual(proved.refusal, { reason: REASON[c.kind], plain: event.status === 3, amountRaw: String(event.amount), coordinatorTransactionHash: accepted[0].hash }, c.name);
    assert.equal(proved.credit.account, to.address, c.name); assert.equal(proved.transfer.amount, event.amount, c.name);
    // Fail closed: another owner, second pool, first pool or coordinator code; a missing debit or credit; a changed refund forward value.
    assert.equal(prove({ owner: first }), null, `${c.name}: owner`); assert.equal(prove({ pool2: first }), null, `${c.name}: second pool`);
    assert.equal(prove({ first: pool2 }), null, `${c.name}: first pool`); assert.equal(prove({ code: '0'.repeat(64) }), null, `${c.name}: coordinator pin`);
    assert.equal(prove({ txs: txs.filter(t => t.hash !== proved.debit.hash) }), null, `${c.name}: missing refund debit`);
    assert.equal(prove({ txs: txs.filter(t => t.hash !== proved.credit.hash) }), null, `${c.name}: missing owner credit`);
    if (event.status === 1) assert.equal(prove({ fwd: inner.refundFwdGram + 1n }), null, `${c.name}: refund forward value`);
    refused++;
  }
  assert.equal(refused, 6);
  console.log('Current route refunds: the route proof\'s coordinator-refund step proves all six original refusals to the owner\'s T3 credit and refuses changed owner, pools, pin, debit, credit and forward value.');
}
if (require.main === module) { assertRouteRefunds(); assertCoordinatorRefundProofs(); }

import assert from 'node:assert/strict';
import { Address, beginCell, Cell, Dictionary, loadMessage, loadTransaction, storeMessage } from '@ton/core';
import { currentRouteRefundFixture } from './support/currentRouteRefundFixture';
import { currentDlmmCoordinatorRefund } from '../ledger/currentDlmmRouteProof';
import { decodeRouteCont, decodeSwap, decodeSwapResult, encodeSwapResult } from '../ledger/currentDlmmState';
import { currentT3ActiveState, decodeSpotTokenTransfer, readT3WalletStorage, verifyCurrentT3Transaction, verifySpotMessageLink, type CurrentDlmmWallet, type CurrentT3Transaction } from '../ledger/currentDlmmPhysical';
import { t3Attempt } from '../ledger/currentT3Wire';
import { canonicalPhysicalMessage } from '../runtime/physicalEvidence';

// Term changes for the fail-closed cases below. They rewrite the decoded message the proof reads and keep the original
// cells, so a changed refund transfer is refused either by its own term or by the T3 delivery binding to the owner's
// credit (which reads the original cell); a changed RTE3 is refused only by its own term.
type RouteEventTerms = { query: bigint; status: number; reason: number; amount: bigint; pool: string | null; beneficiary: string };
type RefundTransfer = ReturnType<typeof decodeSpotTokenTransfer>;
function withRouteEvent(t: CurrentT3Transaction, change: (e: RouteEventTerms) => RouteEventTerms[]): CurrentT3Transaction {
  const messages = t.tx.outMessages.values().flatMap(m => {
    if (m.info.type !== 'external-out' || m.body.bits.length < 32 || m.body.beginParse().preloadUint(32) !== 0x52544533) return [m];
    const s = m.body.beginParse(); s.loadUint(32);
    const e = { query: s.loadUintBig(64), status: s.loadUint(8), reason: s.loadUint(8), amount: s.loadCoins(), pool: s.loadMaybeAddress()?.toRawString() ?? null, beneficiary: s.loadAddress().toRawString() };
    return change(e).map(n => ({ ...m, body: beginCell().storeUint(0x52544533, 32).storeUint(n.query, 64).storeUint(n.status, 8).storeUint(n.reason, 8).storeCoins(n.amount)
      .storeAddress(n.pool ? Address.parse(n.pool) : null).storeAddress(Address.parse(n.beneficiary)).endCell() }));
  });
  return { ...t, tx: { ...t.tx, outMessages: { values: () => messages } as typeof t.tx.outMessages } };
}
function withRefundTransfer(t: CurrentT3Transaction, change: (r: RefundTransfer) => RefundTransfer): CurrentT3Transaction {
  const m = t.tx.inMessage!, r = change(decodeSpotTokenTransfer(m.body));
  const body = beginCell().storeUint(TEP74_TRANSFER, 32).storeUint(r.query, 64).storeCoins(r.amount).storeAddress(Address.parse(r.owner!))
    .storeAddress(r.response ? Address.parse(r.response) : null).storeMaybeRef(r.custom).storeCoins(r.forwardValue).storeBit(1).storeRef(r.payload).endCell();
  return { ...t, tx: { ...t.tx, inMessage: { ...m, body } } };
}
/** A refusal whose refund carries another receipt and forward value, consistently through every message the proof reads:
 * the coordinator's transfer to its T3 wallet (decoded) and the wallet's T3 delivery to the owner's wallet (the original
 * cell both transactions hold, the attempt's forward value and Either payload rebuilt). Amounts, owners and states stay. */
function withRefundReceipt(txs: CurrentT3Transaction[], debit: CurrentT3Transaction, credit: CurrentT3Transaction, forwardValue: bigint, payload: Cell): CurrentT3Transaction[] {
  const changedDebit = withRefundTransfer(debit, r => ({ ...r, forwardValue, payload }));
  const delivery = loadMessage(credit.incoming!.beginParse()), body = delivery.body.beginParse(), op = body.loadUint(32), a = t3Attempt(body.loadRef()); body.endParse();
  const details = beginCell().storeUint(a.queryId, 64).storeAddress(a.response ? Address.parse(a.response) : null).storeCoins(forwardValue)
    .storeRef(beginCell().storeBit(1).storeRef(payload)).storeMaybeRef(a.customPayload).endCell();
  const terms = beginCell().storeAddress(Address.parse(a.owner)).storeAddress(Address.parse(a.recipient)).storeBit(a.burn).storeCoins(a.amount).storeRef(details).endCell();
  const attempt = beginCell().storeUint(a.id, 64).storeUint(a.originLt, 64).storeUint(a.attempt, 64).storeUint(a.sentAt, 32).storeRef(terms).endCell();
  const cell = beginCell().store(storeMessage({ ...delivery, body: beginCell().storeUint(op, 32).storeRef(attempt).endCell() })).endCell();
  const outgoing = Dictionary.empty(Dictionary.Keys.Uint(15), Dictionary.Values.Cell());
  // The capture's sandbox re-serialises a message between its sender and its consumer; the link is the canonical form.
  const same = (m: Cell) => canonicalPhysicalMessage(m).equals(canonicalPhysicalMessage(credit.incoming!));
  assert.equal(debit.outgoing.values().filter(same).length, 1);
  for (const key of debit.outgoing.keys()) outgoing.set(key, same(debit.outgoing.get(key)!) ? cell : debit.outgoing.get(key)!);
  const changedCredit = { ...credit, incoming: cell, tx: { ...credit.tx, inMessage: loadMessage(cell.beginParse()) } };
  return txs.map(t => t === debit ? { ...changedDebit, outgoing } : t === credit ? changedCredit : t);
}

// Each original routeRefund case is a real two-pool route that SwapCoordinator refused at the second hop: exactly one
// coordinator RouteEvent, with the case's reason (DEADLINE 4, ADDRESS 5, VALUE 6) and a refund status: REFUND 1, or
// REFUND_PLAIN 3 for the plain case (a VALUE refusal whose inner refund forward the request does not fund, so the
// coordinator refunds with forward 0 and no SwapResult); in the same transaction the coordinator sends the first hop's T3 (the event's amount) to the event's
// beneficiary through its T3 wallet, whose transaction is captured; and the second pool has no transaction after it.
const REASON: Record<string, number> = { deadline: 4, address: 5, value: 6, plain: 6 };
const TEP74_TRANSFER = 0x0f8a7ea5;
const parse = (row: { boc: string }) => loadTransaction(Cell.fromBase64(row.boc).beginParse());
export function routeRefundEvents(fixture = currentRouteRefundFixture()) {
  return fixture.cases.map(c => {
    const kind = /on (deadline|value|address|plain) and/.exec(c.testName)?.[1]; assert(kind, c.testName);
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
  assert.equal(cases.length, 8);
  assert.deepEqual(cases.map(c => c.kind).sort(), ['address', 'address', 'deadline', 'deadline', 'plain', 'plain', 'value', 'value']);
  for (const c of cases) {
    assert.equal(c.events.length, 1, c.name); const [e] = c.events;
    assert.equal(e.reason, REASON[c.kind], c.name); assert.equal(e.status, c.kind === 'plain' ? 3 : 1, `${c.name}: REFUND_PLAIN exactly in the plain case`); assert(e.amount > 0n && e.pool, c.name);
    assert.equal(e.refunds.length, 1, `${c.name}: one refund transfer`); const [refund] = e.refunds;
    assert.equal(refund.amount, e.amount, c.name); assert.equal(refund.destination, e.beneficiary, c.name);
    const debit = c.rows.filter(row => row.account === refund.wallet).map(parse).filter(tx => tx.inMessage?.info.type === 'internal'
      && tx.inMessage.info.src.toRawString() === e.account && tx.inMessage.info.createdLt === refund.createdLt);
    assert.equal(debit.length, 1, `${c.name}: the coordinator T3 wallet's refund debit is captured`);
    assert(!c.rows.some(row => row.account === e.pool && BigInt(row.lt) > e.lt), `${c.name}: the second pool executed after the refusal`);
    console.log(c.name, c.kind, e.status === 1 ? 'refund' : 'plain refund', e.amount.toString());
  }
  console.log('Current route refunds: eight original coordinator refusals (deadline, value, address, plain; default/x6) each refund the first hop once.');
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
    // (assert(x === null): node's assert.equal would print a diff of an accepted proof, whose transaction graph is too large to inspect.)
    assert(prove({ owner: first }) === null, `${c.name}: owner`); assert(prove({ pool2: first }) === null, `${c.name}: second pool`);
    assert(prove({ first: pool2 }) === null, `${c.name}: first pool`); assert(prove({ code: '0'.repeat(64) }) === null, `${c.name}: coordinator pin`);
    assert(prove({ txs: txs.filter(t => t.hash !== proved.debit.hash) }) === null, `${c.name}: missing refund debit`);
    assert(prove({ txs: txs.filter(t => t.hash !== proved.credit.hash) }) === null, `${c.name}: missing owner credit`);
    if (event.status === 1) assert(prove({ fwd: inner.refundFwdGram + 1n }) === null, `${c.name}: refund forward value`);
    // Fail closed on every other term of the refusal, its refund transfer and its receipt.
    const debit = proved.debit, other = first, swap = (from: CurrentT3Transaction, next: CurrentT3Transaction) => txs.map(t => t === from ? next : t);
    const rte = (change: (e: RouteEventTerms) => RouteEventTerms[]) => swap(accepted[0], withRouteEvent(accepted[0], change));
    const refund = (change: (r: RefundTransfer) => RefundTransfer) => swap(debit, withRefundTransfer(debit, change));
    const receipt = (change: (r: NonNullable<ReturnType<typeof decodeSwapResult>>) => NonNullable<ReturnType<typeof decodeSwapResult>>) =>
      refund(r => ({ ...r, payload: encodeSwapResult(change(decodeSwapResult(r.payload)!)) }));
    const terms: [string, CurrentT3Transaction[], CurrentDlmmWallet?][] = [
      ['RTE3 status EXECUTED', rte(e => [{ ...e, status: 0 }])], ['RTE3 status INPUT_OWED', rte(e => [{ ...e, status: 2 }])],
      ['RTE3 refund and plain refund exchanged', rte(e => [{ ...e, status: e.status === 1 ? 3 : 1 }])],
      ['RTE3 reason MALFORMED naming the second pool', rte(e => [{ ...e, reason: 1 }])], ['RTE3 reason SLIPPAGE', rte(e => [{ ...e, reason: 7 }])],
      ['RTE3 without pool', rte(e => [{ ...e, pool: null }])], ['RTE3 another pool', rte(e => [{ ...e, pool: other }])],
      ['RTE3 another beneficiary', rte(e => [{ ...e, beneficiary: other }])], ['RTE3 amount', rte(e => [{ ...e, amount: e.amount + 1n }])],
      ['RTE3 query', rte(e => [{ ...e, query: e.query + 1n }])], ['two RTE3', rte(e => [e, e])], ['no RTE3', rte(() => [])],
      ['failed coordinator transaction', swap(accepted[0], { ...accepted[0], succeeded: false })],
      ['refund to another destination', refund(r => ({ ...r, owner: other }))], ['refund excess to another address', refund(r => ({ ...r, response: other }))],
      ['refund without excess recipient', refund(r => ({ ...r, response: null }))], ['refund amount', refund(r => ({ ...r, amount: r.amount - 1n }))],
      ['refund query', refund(r => ({ ...r, query: r.query + 1n }))], ['refund custom payload', refund(r => ({ ...r, custom: beginCell().storeUint(1, 8).endCell() }))],
      ['refund forward value', refund(r => ({ ...r, forwardValue: r.forwardValue + 1n }))],
      ...(event.status === 1 ? [
        ['refund without receipt', refund(r => ({ ...r, payload: beginCell().endCell() }))], ['receipt origin', receipt(r => ({ ...r, origin: Address.parse(other) }))],
        ['receipt status', receipt(r => ({ ...r, status: 0 }))], ['receipt reason', receipt(r => ({ ...r, reason: r.reason === 4 ? 6 : 4 }))],
        ['receipt amountIn', receipt(r => ({ ...r, amountIn: r.amountIn + 1n }))], ['receipt amountOut', receipt(r => ({ ...r, amountOut: 1n }))],
        ['receipt query', receipt(r => ({ ...r, queryId: r.queryId + 1n }))], ['receipt user payload', receipt(r => ({ ...r, user: beginCell().storeUint(1, 8).endCell() }))],
      ] as [string, CurrentT3Transaction[]][] : [['plain refund with a payload', refund(r => ({ ...r, payload: beginCell().storeUint(1, 32).endCell() }))]] as [string, CurrentT3Transaction[]][]),
      ['failed refund debit', swap(debit, { ...debit, succeeded: false })], ['two refund debits', [...txs, { ...debit, hash: 'ff'.repeat(32) }]],
      ['credit at the coordinator wallet', txs, wallet],
    ];
    for (const [term, list, at] of terms) assert(prove({ txs: list, to: at }) === null, `${c.name}: ${term}`);
    assert(prove(), `${c.name}: the unchanged refusal is still proved`);
    // Every refusal reason of route_credit ends in a proved refund. MALFORMED (the continuation or inner SWP3 did not parse)
    // names no pool and forwards nothing; PAYLOAD_SIZE names the second pool and forwards the inner refundFwdGram. The
    // capture holds DEADLINE/ADDRESS/VALUE refusals; these change the reason through every message that carries it.
    if (event.status === 1) {
      const original = decodeSwapResult(proved.transfer.payload)!;
      const refusal = (reason: number, pool: string | null, forward: bigint, receiptReason = reason) => {
        const list = withRefundReceipt(txs, debit, proved.credit, forward, encodeSwapResult({ ...original, reason: receiptReason }));
        return list.map(t => t.hash === accepted[0].hash ? withRouteEvent(t, e => [{ ...e, reason, pool }]) : t);
      };
      for (const [reason, pool, forward] of [[1, null, 0n], [11, pool2, inner.refundFwdGram]] as const) {
        const list = refusal(reason, pool, forward), refunded = prove({ txs: list });
        assert(refunded, `${c.name}: reason ${reason} refund proved`);
        assert.deepEqual(refunded.refusal, { reason, plain: false, amountRaw: String(event.amount), coordinatorTransactionHash: accepted[0].hash }, `${c.name}: reason ${reason}`);
        assert.equal(refunded.credit.account, to.address, c.name); assert.equal(refunded.transfer.amount, event.amount, c.name);
        assert(prove({ txs: refusal(reason, pool, forward, reason === 1 ? 11 : 1) }) === null, `${c.name}: reason ${reason} with another receipt reason`);
        assert(prove({ txs: refusal(reason, pool, forward + 1n) }) === null, `${c.name}: reason ${reason} with another forward value`);
      }
      assert(prove({ txs: refusal(1, pool2, 0n) }) === null, `${c.name}: MALFORMED naming a second pool`);
      assert(prove({ txs: refusal(11, null, inner.refundFwdGram) }) === null, `${c.name}: PAYLOAD_SIZE naming no pool`);
      for (const reason of [0, 2, 3, 7, 8, 10, 12, 17]) assert(prove({ txs: refusal(reason, pool2, inner.refundFwdGram) }) === null, `${c.name}: reason ${reason} is not a coordinator refusal`);
    }
    refused++;
  }
  assert.equal(refused, 8);
  console.log('Current route refunds: the route proof\'s coordinator-refund step proves all eight original refusals to the owner\'s T3 credit, proves the same refunds with reason MALFORMED and PAYLOAD_SIZE, and refuses changed owner, pools, pin, debit, credit, forward value and every RTE3, refund transfer and receipt term.');
}
if (require.main === module) { assertRouteRefunds(); assertCoordinatorRefundProofs(); }

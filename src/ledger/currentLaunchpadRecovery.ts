import { beginCell, Cell } from '@ton/core';
import { readHolderReceipt, readHolderRecoveryState } from '../runtime/launchpadHolderRecoveryEvidence';
import { t3PathRoot } from './currentT3Wire';
import { decodeLaunchLp, type decodeLaunchChild } from './currentLaunchpadState';
import { need, raw, tokenTransfer, type CurrentLaunchpadTransaction } from './currentLaunchpadProof';
type Child = ReturnType<typeof decodeLaunchChild>;
const OWED_CREDITED = 0x4a4f5743, OWED_OPEN = 0x4f574f50;
/** The shared ledger opens a debt account for a payout it could not deliver (JettonLedger.owedOpen): in one transaction it
 * logs OwedCredited, advances its next account id and journal, grows the slot's total, and sends OwedOpen with the debt
 * record to the new account. Reason 255 is a refused credit and proves nothing. */
/** OwedCredited id:uint64 slot:uint8 owner:address amount:coins queryId:uint64 reason:uint8, as JettonLedger.owedOpen logs it. */
export function decodeLaunchOwedCredited(body: Cell) {
  need(!body.isExotic && body.refs.length === 0); const s = body.beginParse(); need(s.loadUint(32) === OWED_CREDITED);
  const log = { id: s.loadUintBig(64), slot: s.loadUint(8), owner: raw(s.loadAddress())!, amount: s.loadCoins(), queryId: s.loadUintBig(64), reason: s.loadUint(8) };
  s.endParse(); return log;
}
/** The OwedDebt record an OwedOpen body carries for debt account `id`. */
export function launchOwedOpenRecord(body: Cell, id: bigint) {
  need(!body.isExotic); const s = body.beginParse(); need(s.loadUint(32) === OWED_OPEN && s.loadUintBig(64) === id);
  const record = s.loadRef(); s.endParse(); return record;
}
/** Child state before and after the debt it opened (`log`, its OwedCredited entry; `record`, the OwedDebt its OwedOpen
 * carries): the record names the log's slot, owner, amount and query, the next account id advances from the log's id by
 * one, only the log's slot total grows, by the amount, and the journal commits exactly this entry. */
export function verifyLaunchOwedCredit(before: Pick<Child, 'debtJournal'>, after: Pick<Child, 'debtJournal'>, log: ReturnType<typeof decodeLaunchOwedCredited>, record: Cell) {
  const a = before.debtJournal, z = after.debtJournal; need(a && z && log.amount > 0n && !record.isExotic);
  const d = record.beginParse();
  need(d.loadUint(8) === log.slot && raw(d.loadAddress()) === log.owner && d.loadCoins() === log.amount && d.loadUintBig(64) === log.queryId);
  d.loadCoins(); d.loadRef(); d.endParse();
  need(log.id === a.nextId && z.nextId === a.nextId + 1n);
  for (const slot of new Set([...a.totals.keys(), ...z.totals.keys(), log.slot]))
    need((z.totals.get(slot) ?? 0n) === (a.totals.get(slot) ?? 0n) + (slot === log.slot ? log.amount : 0n));
  const entry = beginCell().storeUint(log.id, 64).storeUint(a.journal, 256).storeMaybeRef(record).endCell();
  need(z.journal === BigInt(`0x${entry.hash().toString('hex')}`));
}
/** One transaction's debt opening: exactly one OwedCredited log of `slot`, `owner`, `amount` (and `reason`, when given)
 * and one OwedOpen, committed by the child's debt journal from `before` to `after`. */
export function verifyLaunchOwedCreditedTx(t: CurrentLaunchpadTransaction, before: Pick<Child, 'debtJournal'>, after: Pick<Child, 'debtJournal'>, slot: number, owner: string, amount: bigint, reason: number | null) {
  const out = (op: number, type: 'external-out' | 'internal') => t.tx.outMessages.values().filter(m => m.info.type === type && !m.body.isExotic && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === op);
  const logs = out(OWED_CREDITED, 'external-out'), opens = out(OWED_OPEN, 'internal');
  need(logs.length === 1 && opens.length === 1 && amount > 0n);
  const log = decodeLaunchOwedCredited(logs[0].body);
  need(log.slot === slot && log.owner === owner && log.amount === amount && log.reason !== 255 && (reason === null || log.reason === reason));
  verifyLaunchOwedCredit(before, after, log, launchOwedOpenRecord(opens[0].body, log.id));
}
export function verifyLaunchpadHolderClaim(tx: CurrentLaunchpadTransaction, before: Child, after: Child) {
  need(tx.succeeded && tx.tx.inMessage?.info.type === 'internal' && !tx.tx.inMessage.info.bounced);
  const s = tx.tx.inMessage.body.beginParse(); need(s.loadUint(32) === 0x4a52434d);
  const receipt = s.loadRef(), proof = s.loadRef(); s.endParse(); const r = readHolderReceipt(receipt); need(!r.claimed && before.identity.role < 2);
  const left = tx.before.account?.storage.state, right = tx.after.account?.storage.state;
  need(left?.type === 'active' && right?.type === 'active' && left.state.data && right.state.data);
  const a = readHolderRecoveryState(left.state.data), z = readHolderRecoveryState(right.state.data); need(a && z && a.initialized && z.initialized && a.lastKey === z.lastKey && a.pending - z.pending === r.amount);
  const claimed = beginCell().storeUint(r.key, 64).storeRef(beginCell().storeBit(r.incoming).storeUint(r.slot, 8).storeCoins(r.amount).storeBit(true).storeRef(r.body)).endCell();
  need(t3PathRoot(r.key, receipt, proof) === a.root && t3PathRoot(r.key, claimed, proof) === z.root);
  let beneficiary: string, queryId: bigint;
  if (r.incoming) {
    const p = r.body.beginParse(); need(p.loadUint(32) === 0x7362d09c); queryId = p.loadUintBig(64); need(p.loadCoins() === r.amount); beneficiary = raw(p.loadAddress())!;
    // A wrapped swap refund may change its beneficial owner. Such a receipt
    // remains unresolved until the original swap origin is authenticated.
    const payload = p.loadBit() ? p.loadRef() : beginCell().storeSlice(p).endCell();
    if (payload.bits.length >= 32) need(payload.beginParse().preloadUint(32) !== 0x53575233);
  } else { const request = tokenTransfer(r.body); need(request.amount === r.amount); beneficiary = request.owner; queryId = request.queryId; }
  if (before.identity.role === 0) {
    // The sale opens a debt for the beneficiary: owedCredit reason 4 for a recovered credit, owedFailure reason 3 for
    // a recovered failed send (sale_recovery_claim).
    verifyLaunchOwedCreditedTx(tx, before, after, r.slot, beneficiary, r.amount, r.incoming ? 4 : 3);
  } else {
    const l = decodeLaunchLp(before), q = decodeLaunchLp(after), counts = l.unlockAt === 0 || tx.tx.now < l.unlockAt;
    const restore = r.incoming || beneficiary === raw(l.pool);
    need(q.t3Bal - l.t3Bal === (counts && restore ? r.amount : 0n));
    beneficiary = tx.account;
  }
  return { beneficiary, queryId: String(queryId), amountRaw: String(r.amount), slot: r.slot };
}

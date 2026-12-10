import { Address, beginCell, Cell, Dictionary } from '@ton/core';
import { readHolderReceipt, readHolderRecoveryState } from '../runtime/launchpadHolderRecoveryEvidence';
import { t3PathRoot } from './currentT3Wire';
import { decodeLaunchLp, type decodeLaunchChild } from './currentLaunchpadState';
import { need, raw, tokenTransfer, type CurrentLaunchpadTransaction } from './currentLaunchpadProof';
type Child = ReturnType<typeof decodeLaunchChild>;
const hash = (cell: Cell) => BigInt('0x' + cell.hash().toString('hex'));
const pair = (a: bigint, b: bigint) => hash(beginCell().storeUint(3, 8).storeUint(a, 256).storeUint(b, 256).endCell());
function books(child: Child) {
  return Dictionary.loadDirect(Dictionary.Keys.Uint(8), { serialize() { throw Error('Read only'); }, parse(s) {
    const total = s.loadCoins(), count = s.loadUint(16), entries = s.loadDict(Dictionary.Keys.Address(), Dictionary.Values.BigVarUint(4)), archive = s.loadMaybeRef(); s.endParse();
    need(count === entries.size && count <= 1024);
    return { total, count, entries, archive };
  } }, child.owed);
}
function archived(cell: Cell | null | undefined) {
  need(cell && !cell.isExotic); const s = cell.beginParse(), count = s.loadUintBig(65), root = s.loadUintBig(256), total = s.loadCoins();
  const frontier = s.loadDict(Dictionary.Keys.Uint(8), Dictionary.Values.BigUint(256)); s.endParse(); need(count > 0n && count <= 1n << 64n && [...frontier.keys()].every(level => level < 64)); return { count, root, total, frontier };
}

const sameEntries = (a: Dictionary<Address, bigint>, b: Dictionary<Address, bigint>) => a.size === b.size && [...a].every(([owner, amount]) => b.get(owner) === amount);
const sameFrontier = (a: Dictionary<number, bigint>, b: Map<number, bigint>) => a.size === b.size && [...a].every(([level, value]) => b.get(level) === value);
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
/** A successful original CLMA consumes one exact committed owed leaf. Receipt
 * retirement is separate from the emitted token transfer's eventual delivery. */
export function verifyLaunchpadArchiveClaim(body: Cell, holder: string, before: Child, after: Child) {
  need(before.identity.role === 0 && after.identity.role === 0 && !body.isExotic);
  const s = body.beginParse(); need(s.loadUint(32) === 0x434c4d41); s.loadUintBig(64);
  const slot = s.loadUint(8), id = s.loadUintBig(64), owner = s.loadAddress(), amount = s.loadCoins(); let proof: Cell | null = s.loadRef(); s.endParse();
  need(slot <= 1 && amount > 0n);
  const left = books(before).get(slot), right = books(after).get(slot); need(left && right);
  const a = archived(left.archive), z = archived(right.archive); need(id < a.count && z.count === a.count && z.total === a.total - amount && right.total === left.total - amount && left.count === right.count && sameEntries(left.entries, right.entries));
  let old = hash(beginCell().storeUint(1, 8).storeAddress(Address.parse(holder)).storeUint(slot, 8).storeUint(id, 64).storeAddress(owner).storeUint(amount, 120).endCell());
  let next = hash(beginCell().storeUint(2, 8).storeAddress(Address.parse(holder)).storeUint(slot, 8).storeUint(id, 64).endCell());
  let difference = id ^ a.count, frontierLevel = -1; while (difference) { frontierLevel++; difference >>= 1n; }
  const frontier = new Map(a.frontier);
  for (let level = 0; level < 64; level++) {
    if (level === frontierLevel) frontier.set(level, next);
    need(proof && !proof.isExotic); const p = proof.beginParse(), sibling = p.loadUintBig(256); proof = p.loadMaybeRef(); p.endParse(); need((proof === null) === (level === 63));
    if ((id >> BigInt(level)) & 1n) { old = pair(sibling, old); next = pair(sibling, next); } else { old = pair(old, sibling); next = pair(next, sibling); }
  }
  need(old === a.root && next === z.root && sameFrontier(z.frontier, frontier));
  return { beneficiary: raw(owner)!, amountRaw: String(amount), slot };
}
/** JRCM restores an already proven holder receipt to native accounting. It
 * neither creates a wallet credit nor reclassifies its original income source. */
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

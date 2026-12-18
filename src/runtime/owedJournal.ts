import { Address, beginCell, type Cell, type ShardAccount } from '@ton/core';
import { activeOrderAccount, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { debtAccountAddress } from './debtAccount';

/** A holder's debt journal (contracts/shared/jetton/jetton_slots.tolk owedOpen and owedPay; spec/interface_specs/owed_accounts.md):
 * one 256-bit head, each write hashing JournalEntry = id:uint64 prev:uint256 debt:(Maybe ^OwedDebt). An issuance journals
 * the exact debt its OwedOpen carries to the debt account; an accepted dispatch journals the id with no debt and sends
 * OwedPaid to that account. Both writes send their message from the transaction that commits them, so the entries are
 * read from the holder's own outgoing messages in action order and checked against its committed head and next id. */
const OWED_OPEN = 0x4f574f50, OWED_PAID = 0x4f575044;
/** Entries per repair step (OWED_REPAIR_BATCH in contracts/shared/jetton/owed_types.tolk). */
export const OWED_JOURNAL_PAGE = 8;
/** Holder transactions one request reads back; a longer walk continues from the returned position. */
export const OWED_JOURNAL_HISTORY = 256;

export type OwedJournalEntry = { id: bigint; prev: bigint; debt: Cell | null; hash: bigint };
export type HolderJournal = { nextId: bigint; journal: bigint };

export function owedJournalEntryCell(id: bigint, prev: bigint, debt: Cell | null): Cell {
  return beginCell().storeUint(id, 64).storeUint(prev, 256).storeMaybeRef(debt).endCell();
}
const hashOf = (cell: Cell) => BigInt('0x' + cell.hash().toString('hex'));

export class OwedJournalMismatch extends Error {}
function need(ok: unknown, why: string): asserts ok { if (!ok) throw new OwedJournalMismatch('Owed journal: ' + why); }

/** The journal entries one holder transaction committed, oldest first, with the holder's journal before and after it.
 * The entries must rebuild the committed head and next id from the state before; a transaction that wrote no entry
 * must leave both unchanged. `read` decodes the holder's (already code-pinned) data. */
export function holderJournalStep(evidence: OrderTransactionEvidence, holder: string, codeHash: string, debtCode: Cell,
  read: (data: Cell) => HolderJournal) {
  const t = verifyOrderTransaction(evidence), address = Address.parse(holder);
  need(evidence.account === holder, 'holder account');
  const state = (shard: ShardAccount) => shard.account?.storage.state.type === 'active' ? read(activeOrderAccount(shard, codeHash).data) : null;
  const before = state(t.before) ?? { nextId: 0n, journal: 0n }, after = state(t.after) ?? before;
  const entries: OwedJournalEntry[] = [];
  let prev = before.journal, next = before.nextId;
  for (const m of t.tx.outMessages.values()) {
    if (m.info.type !== 'internal' || !m.info.src.equals(address) || m.body.isExotic || m.body.bits.length < 32) continue;
    const s = m.body.beginParse(), op = s.loadUint(32);
    if (op !== OWED_OPEN && op !== OWED_PAID) continue;
    const id = s.loadUintBig(64), debt = op === OWED_OPEN ? s.loadRef() : null; s.endParse();
    need(op === OWED_OPEN ? id === next : id < next, 'entry id');
    need(m.info.dest.equals(debtAccountAddress(address, id, debtCode)), 'entry account');
    if (op === OWED_OPEN) { need(!debt!.isExotic, 'ordinary debt'); next++; }
    const hash = hashOf(owedJournalEntryCell(id, prev, debt));
    entries.push({ id, prev, debt, hash }); prev = hash;
  }
  need(prev === after.journal && next === after.nextId, 'committed head');
  return { tx: t, before, after, entries };
}

export type JournalPosition = { lt: string; hash: string };
export const journalPosition = (t: ReturnType<typeof verifyOrderTransaction>): JournalPosition => ({ lt: t.tx.lt.toString(), hash: t.hash });
export const journalPredecessor = (t: ReturnType<typeof verifyOrderTransaction>): JournalPosition | null => t.tx.prevTransactionLt === 0n ? null
  : { lt: t.tx.prevTransactionLt.toString(), hash: t.tx.prevTransactionHash.toString(16).padStart(64, '0') };

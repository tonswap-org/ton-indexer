import { replayCellBoc } from '../data/replayCell';
import { Address, Cell, beginCell, loadCommonMessageInfo, loadStateInit, loadTransaction, storeMessage, type Message, type Transaction } from '@ton/core';
import { ChainReadError, type AccountStateResponse, type ChainHead, type ChainSource } from '../data/dataSource';
import { decodeOriginalTransaction } from '../data/transactionEvidence';
import { findTransactionState, type LedgerStateSnapshot } from '../ledger/archive';
import { adoptVerifiedOrderTransaction, orderCell, orderShard, verifiedOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import type { PostgresOrderStore } from './orderStore';

export type PhysicalGap = { code: string; account: string; lt?: string };
export type PhysicalBoundary = { evidence: OrderTransactionEvidence; seqno: number };
/** `evidenceChain` and `evidenceAfter` are optional: a store without them is read one boundary at a time. */
export type PhysicalEvidenceStore = Pick<PostgresOrderStore, 'evidenceBoundary' | 'retain'> & Partial<Pick<PostgresOrderStore, 'evidenceChain' | 'evidenceAfter' | 'replayStore'>>;
/** Retained rows read ahead per range query during a history walk. */
const HISTORY_PREFETCH = 16;
/** Original transaction cells read per page while a lookup walks an account's chain back from a proven state. */
const LOOKUP_PAGE = 16;
/** Work one request may spend on block-anchored lookups: lookups that reach the chain, and transaction
 * cells one lookup may read between its proven state and the message it looks for. */
export const PHYSICAL_LOOKUP_LIMITS = Object.freeze({ lookups: 256, window: 256 });
/** A lookup that could not finish. `code` becomes the caller's coverage gap. */
export class PhysicalLookupGap extends Error {
  constructor(readonly code: string, readonly account: string, readonly lt?: string) { super(code); }
}
function transactionEvidence(account: string, proof: Omit<OrderTransactionEvidence, 'account'>): OrderTransactionEvidence {
  return { account, transactionBoc: proof.transactionBoc, beforeShardAccountBoc: proof.beforeShardAccountBoc,
    afterShardAccountBoc: proof.afterShardAccountBoc };
}
export const boundaryHash = (value: bigint) => value.toString(16).padStart(64, '0');
export function boundaryState(account: string, boc: string, seqno: number): LedgerStateSnapshot {
  const shard = orderShard(boc, account).shard, storage = shard.account?.storage.state;
  const state: AccountStateResponse = { balance: shard.account?.storage.balance.coins.toString() ?? '0',
    accountState: storage?.type === 'active' ? 'active' : storage?.type === 'frozen' ? 'frozen' : 'uninitialized',
    lastTxLt: shard.lastTransactionLt.toString(), lastTxHash: Buffer.from(boundaryHash(shard.lastTransactionHash), 'hex').toString('base64'),
    shardAccountBoc: boc, codeBoc: storage?.type === 'active' ? replayCellBoc(storage.state.code) : null,
    dataBoc: storage?.type === 'active' ? replayCellBoc(storage.state.data) : null };
  return { seqno, state };
}
export const boundaryTransaction = (value: PhysicalBoundary) => decodeOriginalTransaction(orderCell(value.evidence.transactionBoc), Address.parse(value.evidence.account));
/** Preserve the complete message semantics while normalizing legal TL-B
 * inline/reference placement. Both original transaction cells remain evidence. */
export function canonicalPhysicalMessage(value: Cell): Cell {
  if (value.isExotic) throw new ChainReadError('upstream_unavailable');
  const s = value.beginParse(), info = loadCommonMessageInfo(s); let init = null;
  if (s.loadBit()) {
    if (s.loadBit()) { const cell = s.loadRef(); if (cell.isExotic) throw new ChainReadError('upstream_unavailable');
      const referenced = cell.beginParse(); init = loadStateInit(referenced); referenced.endParse(); }
    else init = loadStateInit(s);
  }
  let body: Cell;
  if (s.loadBit()) { body = s.loadRef(); s.endParse(); } else body = beginCell().storeSlice(s).endCell();
  return beginCell().store(storeMessage({ info, init, body })).endCell();
}

/** Per-request current reads, with only original immutable transaction facts
 * retained between requests. Each history is anchored to the supplied head. */
export function createPhysicalEvidenceReader(source: ChainSource, store: PhysicalEvidenceStore, head: ChainHead,
  options: { signal?: AbortSignal; newTransactions: number; lookups?: number; window?: number }) {
  let remaining = options.newTransactions, lookups = options.lookups ?? PHYSICAL_LOOKUP_LIMITS.lookups;
  const window = options.window ?? PHYSICAL_LOOKUP_LIMITS.window;
  // Rows read ahead by this reader's range queries, by exact account, lt and hash. Rows are immutable;
  // a walk uses one only where its exact cursor names it, exactly as a single lookup would return it.
  const ahead = new Map<string, { evidence: OrderTransactionEvidence; seqno: number }>();
  const retained = async (account: string, lt: string, hash: string, readAhead = 1) => {
    const key = `${account}|${lt}|${hash}`;
    if (!ahead.has(key) && readAhead > 1 && store.evidenceChain) {
      const page = await store.evidenceChain(account, lt, Math.min(readAhead, HISTORY_PREFETCH));
      // A retained range may include another fork. Only keep this lookahead
      // window, so skipped neighbors do not accumulate over an account's walk.
      ahead.clear();
      for (const row of page)
        ahead.set(`${account}|${row.lt}|${row.hash}`, row);
      options.signal?.throwIfAborted();
    }
    const row = ahead.get(key) ?? await store.evidenceBoundary(account, lt, hash);
    ahead.delete(key);
    options.signal?.throwIfAborted();
    if (!row) return null;
    // Older exact reads also stored the archive's replay block and config.
    const evidence = transactionEvidence(row.evidence.account, row.evidence);
    adoptVerifiedOrderTransaction(row.evidence, evidence);
    return { seqno: row.seqno, evidence };
  };
  const original = async (account: string, cursor: { lt: string; hash: string }) => {
    const page = await source.getTransactions(account, 1, cursor.lt, cursor.hash, { signal: options.signal });
    options.signal?.throwIfAborted();
    const cell = page.length === 1 && page[0].rawBoc ? orderCell(page[0].rawBoc) : undefined;
    if (!cell || cell.hash().toString('base64') !== cursor.hash) throw new ChainReadError('upstream_unavailable');
    return cell;
  };
  const archived = async (account: string, cursor: { lt: string; hash: string }, latestSeqno: number, cell?: Cell) => {
    options.signal?.throwIfAborted();
    const located = await findTransactionState(source, account, cursor, latestSeqno,
      { signal: options.signal, transactionTime: cell && loadTransaction(cell.beginParse()).now });
    options.signal?.throwIfAborted();
    if (!located) throw new ChainReadError('upstream_unavailable');
    const state = located.state.replayBoundary ? located.state : await source.getAccountStateAtTransaction(account, cursor, located.seqno, { signal: options.signal });
    options.signal?.throwIfAborted();
    const proof = state.replayBoundary;
    if (!proof || cell && !orderCell(proof.transactionBoc).equals(cell)) throw new ChainReadError('upstream_unavailable');
    return { evidence: transactionEvidence(account, proof), seqno: located.seqno };
  };
  const verify = (boundary: PhysicalBoundary, account: string, lt: string, hash: string, latestSeqno: number) => {
    const checked = verifiedOrderTransaction(boundary.evidence);
    if (boundary.evidence.account !== account || checked.tx.lt.toString() !== lt || checked.hash !== hash ||
        checked.tx.now > head.utime || !Number.isSafeInteger(boundary.seqno) || boundary.seqno < 0 || boundary.seqno > latestSeqno)
      throw new ChainReadError('upstream_unavailable');
    return checked;
  };
  const current = async (account: string) => {
    options.signal?.throwIfAborted();
    const state = await source.getAccountState(account, { at: head, signal: options.signal });
    options.signal?.throwIfAborted();
    if (!state.shardAccountBoc || !state.anchor || state.anchor.genUtime > head.utime) throw new ChainReadError('upstream_unavailable');
    const shard = orderShard(state.shardAccountBoc, account).shard;
    if (state.lastTxLt !== shard.lastTransactionLt.toString() || !state.lastTxHash
      || Buffer.from(state.lastTxHash, /^[0-9a-f]{64}$/i.test(state.lastTxHash) ? 'hex' : 'base64').toString('hex') !== boundaryHash(shard.lastTransactionHash))
      throw new ChainReadError('upstream_unavailable');
    return state;
  };
  /** The account's history from the supplied state back to its first transaction, or to the row `stop`
   * accepts. Its cost is the account's traffic since that row: an operation's own accounts and explicit
   * pages are read this way; transactions of shared accounts are reached by the lookups below. */
  const history = async (account: string, state: AccountStateResponse, limit: number,
    stop?: (boundary: PhysicalBoundary) => boolean, beforeSeqno = head.seqno) => {
    options.signal?.throwIfAborted();
    if (!state.shardAccountBoc) throw new ChainReadError('upstream_unavailable');
    const shard = orderShard(state.shardAccountBoc, account).shard, rows: PhysicalBoundary[] = [], gaps: PhysicalGap[] = [];
    let lt = shard.lastTransactionLt, hash = boundaryHash(shard.lastTransactionHash), expected = orderCell(state.shardAccountBoc), stopped = false;
    let latestSeqno = Math.min(head.seqno, beforeSeqno);
    while (lt > 0n && rows.length < limit) {
      options.signal?.throwIfAborted();
      if (rows.length % 16 === 0) { await new Promise<void>(resolve => setImmediate(resolve)); options.signal?.throwIfAborted(); }
      try {
        const cached = await retained(account, lt.toString(), hash, limit - rows.length);
        let boundary = cached;
        if (!boundary) {
          if (remaining <= 0) { gaps.push({ code: 'archive_work_limit', account, lt: lt.toString() }); break; }
          remaining--;
          const cursor = { lt: lt.toString(), hash: Buffer.from(hash, 'hex').toString('base64') };
          const cell = await original(account, cursor);
          boundary = await archived(account, cursor, latestSeqno, cell);
        }
        options.signal?.throwIfAborted();
        const checked = verify(boundary, account, lt.toString(), hash, latestSeqno);
        if (!orderCell(boundary.evidence.afterShardAccountBoc).equals(expected)) throw new ChainReadError('upstream_unavailable');
        if (!cached) {
          await store.retain(boundary.evidence, boundary.seqno);
          options.signal?.throwIfAborted();
        }
        rows.push(boundary); lt = checked.tx.prevTransactionLt; hash = boundaryHash(checked.tx.prevTransactionHash);
        latestSeqno = boundary.seqno;
        expected = orderCell(boundary.evidence.beforeShardAccountBoc);
        if (stop?.(boundary)) { stopped = true; break; }
      } catch {
        options.signal?.throwIfAborted();
        gaps.push({ code: 'archive_evidence_unavailable', account, lt: lt.toString() }); break;
      }
    }
    if (!stopped && lt > 0n && rows.length >= limit) gaps.push({ code: 'archive_history_limit', account, lt: lt.toString() });
    return { rows, gaps, complete: gaps.length === 0 && (stopped || (lt === 0n && hash === '0'.repeat(64))) };
  };
  const exact = async (account: string, lt: string, hash: string): Promise<PhysicalBoundary> => {
    options.signal?.throwIfAborted();
    if (!/^[1-9][0-9]*$/.test(lt) || !/^[0-9a-f]{64}$/.test(hash)) throw new ChainReadError('upstream_unavailable');
    const cached = await retained(account, lt, hash);
    let boundary = cached;
    if (!boundary) {
      if (remaining <= 0) throw new ChainReadError('upstream_unavailable');
      remaining--;
      const cursor = { lt, hash: Buffer.from(hash, 'hex').toString('base64') };
      const cell = source.getMasterchainSeqnoAtTime ? await original(account, cursor).catch(() => undefined) : undefined;
      boundary = await archived(account, cursor, head.seqno, cell);
    }
    options.signal?.throwIfAborted();
    verify(boundary, account, lt, hash, head.seqno);
    if (!cached) {
      await store.retain(boundary.evidence, boundary.seqno);
      options.signal?.throwIfAborted();
    }
    return boundary;
  };
  /** The proven last-transaction pointer of `account` in masterchain block `seqno`. */
  const pointerAt = async (account: string, seqno: number) => {
    options.signal?.throwIfAborted();
    if (lookups <= 0) throw new PhysicalLookupGap('lookup_work_limit', account);
    lookups--;
    let state: AccountStateResponse;
    // The head block's state is the request's current state; older blocks are read with their own proof.
    try { state = seqno === head.seqno ? await source.getAccountState(account, { at: head, signal: options.signal })
      : await source.getAccountStateAtSeqno(account, seqno, { signal: options.signal }); }
    catch { options.signal?.throwIfAborted(); throw new PhysicalLookupGap('anchored_state_unavailable', account); }
    options.signal?.throwIfAborted();
    if (state.sourceMasterchain && state.sourceMasterchain.seqno !== seqno || state.anchor && state.anchor.genUtime > head.utime)
      throw new PhysicalLookupGap('anchor_mismatch', account);
    if (!state.shardAccountBoc) {
      if (state.provenAbsent === true && state.lastTxLt === undefined && state.lastTxHash === undefined) return { lt: 0n, hash: '0'.repeat(64) };
      throw new PhysicalLookupGap('anchored_state_unavailable', account);
    }
    const shard = orderShard(state.shardAccountBoc, account).shard;
    if (state.lastTxLt !== undefined && state.lastTxLt !== shard.lastTransactionLt.toString() || state.lastTxHash !== undefined
      && Buffer.from(state.lastTxHash, /^[0-9a-f]{64}$/i.test(state.lastTxHash) ? 'hex' : 'base64').toString('hex') !== boundaryHash(shard.lastTransactionHash))
      throw new PhysicalLookupGap('anchor_mismatch', account);
    return { lt: shard.lastTransactionLt, hash: boundaryHash(shard.lastTransactionHash) };
  };
  type ChainCell = { cell: Cell; tx: Transaction; lt: bigint; hash: string };
  /** Original transaction cells of `account` read back from `start` while their lt is above `floor`,
   * newest first, until `last` accepts one. Each cell is the one its successor's pointer names, so every
   * cell lies on the account's chain below the proven state that supplied `start`. */
  const cellsBack = async (account: string, start: { lt: bigint; hash: string }, floor: bigint, last?: (row: ChainCell) => boolean) => {
    const rows: ChainCell[] = [], address = Address.parse(account), pending: Cell[] = [];
    let lt = start.lt, hash = start.hash;
    while (lt > floor && lt > 0n) {
      options.signal?.throwIfAborted();
      if (rows.length >= window) throw new PhysicalLookupGap('lookup_window_limit', account, lt.toString());
      if (!pending.length) {
        const kept = await retained(account, lt.toString(), hash, LOOKUP_PAGE);
        if (kept) pending.push(orderCell(kept.evidence.transactionBoc));
        else {
          let page: Awaited<ReturnType<ChainSource['getTransactions']>>;
          try { page = await source.getTransactions(account, Math.min(LOOKUP_PAGE, window - rows.length), lt.toString(), Buffer.from(hash, 'hex').toString('base64'), { signal: options.signal }); }
          catch { options.signal?.throwIfAborted(); throw new PhysicalLookupGap('anchored_history_unavailable', account, lt.toString()); }
          for (const row of page) { if (!row.rawBoc) throw new PhysicalLookupGap('anchored_history_unavailable', account, lt.toString()); pending.push(orderCell(row.rawBoc)); }
          if (!pending.length) throw new PhysicalLookupGap('anchored_history_unavailable', account, lt.toString());
        }
      }
      const cell = pending.shift()!;
      if (cell.isExotic || cell.hash().toString('hex') !== hash) throw new PhysicalLookupGap('anchored_history_unavailable', account, lt.toString());
      const tx = loadTransaction(cell.beginParse());
      if (tx.lt !== lt || tx.address !== BigInt('0x' + address.hash.toString('hex'))) throw new PhysicalLookupGap('anchored_history_unavailable', account, lt.toString());
      const row = { cell, tx, lt, hash }; rows.push(row);
      lt = tx.prevTransactionLt; hash = boundaryHash(tx.prevTransactionHash);
      if (last?.(row)) break;
    }
    return rows;
  };
  const messageId = (message: Message) => canonicalPhysicalMessage(beginCell().store(storeMessage(message)).endCell()).hash().toString('hex');
  const createdLt = (message: Cell) => {
    const info = loadCommonMessageInfo(message.beginParse());
    if (info.type !== 'internal') throw new ChainReadError('upstream_unavailable');
    return info.createdLt;
  };
  /** The exact boundary of a transaction a lookup found between blocks `low` and `high`. A retained or
   * archived boundary whose containing block lies outside them is refused. */
  const boundaryAt = async (account: string, found: { lt: bigint; hash: string; cell?: Cell }, low: number, high: number): Promise<PhysicalBoundary> => {
    const lt = found.lt.toString(), cached = await retained(account, lt, found.hash);
    let boundary = cached;
    if (!boundary) {
      if (remaining <= 0) throw new PhysicalLookupGap('archive_work_limit', account, lt);
      remaining--;
      try { boundary = await archived(account, { lt, hash: Buffer.from(found.hash, 'hex').toString('base64') }, high, found.cell); }
      catch { options.signal?.throwIfAborted(); throw new PhysicalLookupGap('archive_evidence_unavailable', account, lt); }
    }
    try { verify(boundary, account, lt, found.hash, head.seqno); }
    catch { throw new PhysicalLookupGap('archive_evidence_unavailable', account, lt); }
    if (boundary.seqno < low || boundary.seqno > high) throw new PhysicalLookupGap('anchor_mismatch', account, lt);
    if (!cached) { await store.retain(boundary.evidence, boundary.seqno); options.signal?.throwIfAborted(); }
    return boundary;
  };
  /** Reads an account forward from masterchain block `from`: its proven state at blocks from + 0, 1, 3,
   * 7, ... (never past the head), each time walking its chain back to the previous state, until `match`
   * selects transactions. Returns the selected cells and the blocks that contain them. */
  const forward = async (account: string, from: number, floor: bigint, match: (row: ChainCell) => boolean, code: string, lt?: string) => {
    let low = from;
    for (let step = 0; ; step++) {
      const seqno = Math.min(head.seqno, from + 2 ** step - 1), pointer = await pointerAt(account, seqno);
      if (pointer.lt > floor) {
        const selected = (await cellsBack(account, pointer, floor)).filter(match);
        if (selected.length) return { selected, low, high: seqno };
        floor = pointer.lt;
      }
      low = seqno + 1;
      if (seqno >= head.seqno) throw new PhysicalLookupGap(code, account, lt);
    }
  };
  /** The transaction of `account` that consumed `message`, which `sender` emitted. Membership comes from
   * the account's proven state at a block at or after the sender's, and the hash chain below it; the
   * work is the account's transactions between the message's creation and its delivery. */
  const consumer = async (account: string, message: Cell, sender: PhysicalBoundary): Promise<PhysicalBoundary> => {
    const wanted = canonicalPhysicalMessage(message).hash().toString('hex'), created = createdLt(message);
    if (store.evidenceAfter) {
      // A retained boundary is itself archived from proven blocks; one that consumed exactly this message is its consumer.
      for (const row of await store.evidenceAfter(account, created.toString(), 4, 'message-probe')) {
        const checked = verifiedOrderTransaction(row.evidence);
        if (!checked.incoming || canonicalPhysicalMessage(checked.incoming).hash().toString('hex') !== wanted) continue;
        try { verify(row, account, row.lt, row.hash, head.seqno); } catch { throw new PhysicalLookupGap('archive_evidence_unavailable', account, row.lt); }
        if (row.seqno < sender.seqno) throw new PhysicalLookupGap('anchor_mismatch', account, row.lt);
        return { evidence: row.evidence, seqno: row.seqno };
      }
      options.signal?.throwIfAborted();
    }
    const found = await forward(account, sender.seqno, created, row => !!row.tx.inMessage && messageId(row.tx.inMessage) === wanted,
      'related_transaction_unobserved', created.toString());
    if (found.selected.length !== 1) throw new PhysicalLookupGap('ambiguous_related_transaction', account, created.toString());
    return boundaryAt(account, found.selected[0], found.low, found.high);
  };
  /** The transaction of `account` that emitted the message `receiver` consumed: the account's last
   * transaction before the message was created, on its chain below its proven state in the receiver's block. */
  const sender = async (account: string, receiver: PhysicalBoundary): Promise<PhysicalBoundary> => {
    const incoming = verifiedOrderTransaction(receiver.evidence).incoming;
    if (!incoming) throw new PhysicalLookupGap('original_sender_unobserved', account);
    const wanted = canonicalPhysicalMessage(incoming).hash().toString('hex'), created = createdLt(incoming);
    const emits = (outgoing: Iterable<Cell>) => [...outgoing].some(cell => canonicalPhysicalMessage(cell).hash().toString('hex') === wanted);
    if (store.evidenceChain && created > 1n) {
      for (const row of await store.evidenceChain(account, (created - 1n).toString(), 1, 'message-probe')) {
        if (!emits(verifiedOrderTransaction(row.evidence).outgoing.values())) continue;
        try { verify(row, account, row.lt, row.hash, head.seqno); } catch { throw new PhysicalLookupGap('archive_evidence_unavailable', account, row.lt); }
        if (row.seqno > receiver.seqno) throw new PhysicalLookupGap('anchor_mismatch', account, row.lt);
        return { evidence: row.evidence, seqno: row.seqno };
      }
      options.signal?.throwIfAborted();
    }
    const rows = await cellsBack(account, await pointerAt(account, receiver.seqno), 0n, row => row.lt < created), origin = rows.at(-1);
    if (!origin || origin.lt >= created || !emits([...origin.tx.outMessages.values()].map(m => beginCell().store(storeMessage(m)).endCell())))
      throw new PhysicalLookupGap('original_sender_unobserved', account, created.toString());
    return boundaryAt(account, origin, 1, receiver.seqno);
  };
  /** The earliest transaction of `account` after masterchain block `from` that `match` accepts. */
  const firstAfter = async (account: string, from: number, match: (tx: Transaction) => boolean): Promise<PhysicalBoundary> => {
    const found = await forward(account, from + 1, (await pointerAt(account, from)).lt, row => match(row.tx), 'original_request_unobserved');
    const earliest = found.selected.at(-1)!;
    return boundaryAt(account, earliest, found.low, found.high);
  };
  /** Retained transactions of `account` after the transaction (`lt`, `hash`), or after nothing when `lt` is '0', oldest
   * first: at most `limit`, each verified like any retained row and linked to the one before it. The page ends early at
   * the first row that is missing or does not link, and is empty for a store without `evidenceAfter`. */
  const retainedAfter = async (account: string, lt: string, hash: string, limit: number): Promise<PhysicalBoundary[]> => {
    options.signal?.throwIfAborted();
    const rows: PhysicalBoundary[] = [];
    if (!store.evidenceAfter) return rows;
    let previousLt = BigInt(lt), previousHash = hash, latest = 0;
    for (const row of await store.evidenceAfter(account, lt, limit)) {
      const evidence = transactionEvidence(row.evidence.account, row.evidence); adoptVerifiedOrderTransaction(row.evidence, evidence);
      const boundary = { evidence, seqno: row.seqno };
      let checked: ReturnType<typeof verify>;
      try { checked = verify(boundary, account, row.lt, row.hash, head.seqno); } catch { break; }
      if (checked.tx.prevTransactionLt !== previousLt || boundaryHash(checked.tx.prevTransactionHash) !== previousHash || boundary.seqno < latest) break;
      rows.push(boundary); previousLt = checked.tx.lt; previousHash = checked.hash; latest = boundary.seqno;
    }
    options.signal?.throwIfAborted();
    return rows;
  };
  return { current, history, exact, consumer, sender, firstAfter, retainedAfter, clearPrefetch: () => ahead.clear() };
}

import { Address } from '@ton/core';
import { shardContainsAccount } from '../data/accountAnchor';
import { emptyHistoricalShardAccount } from '../data/accountState';
import type {
  AccountStateResponse,
  ChainHead,
  ChainSource,
  RawTransaction,
  TransactionCursor,
} from '../data/dataSource';
import type { Network } from '../models';
import type { LedgerSqlPool } from './store';
import { canonicalLedgerHash, ledgerAccountHead } from './normalize';
import { orderCell, verifyOrderTransaction } from '../orders/evidence';

export type LedgerStateSnapshot = {
  seqno: number;
  state: AccountStateResponse;
  /** For an account_none envelope derived from dictionary absence, the next block with an account cursor. */
  followingMasterchain?: ChainHead;
};
type ArchiveSource = Pick<ChainSource, 'head' | 'getAccountStateAtSeqno' | 'getAccountStateAtTransaction' | 'getMasterchainSeqnoAtTime'>;
const zeroHash = Buffer.alloc(32).toString('base64');

export function agreesWithAbsence(state: AccountStateResponse) {
  return state.accountState === 'uninitialized' && state.balance === '0' && state.codeBoc == null && state.dataBoc == null &&
    state.shardAccountBoc === undefined && state.replayBoundary === undefined && state.lastTxLt === undefined && state.lastTxHash === undefined;
}

function absentPredecessor(snapshot: LedgerStateSnapshot, following: ChainHead, account: string, hash: string): LedgerStateSnapshot | null {
  const { provenAbsent, ...state } = snapshot.state;
  const { sourceMasterchain: master, anchor } = state;
  if (provenAbsent !== true || !agreesWithAbsence(state) || state.codeBoc !== null || state.dataBoc !== null ||
      !master || master.workchain !== -1 || master.shard !== '-9223372036854775808' || master.seqno !== snapshot.seqno ||
      following.seqno !== snapshot.seqno + 1 || following.workchain !== master.workchain || following.shard !== master.shard ||
      !Number.isSafeInteger(following.utime) || following.utime < master.utime ||
      !anchor || !Number.isSafeInteger(anchor.genUtime) || anchor.genUtime < 0 || !Number.isSafeInteger(master.utime) || anchor.genUtime > master.utime ||
      !shardContainsAccount(anchor.shardBlock, Address.parse(account))) return null;
  for (const block of [master, anchor.shardBlock, following]) {
    if (!Number.isSafeInteger(block.seqno) || block.seqno < 0 || !/^[a-f0-9]{64}$/.test(block.rootHashHex) ||
        !/^[a-f0-9]{64}$/.test(block.fileHashHex)) return null;
  }
  if (anchor.shardBlock.workchain === -1 && (anchor.genUtime !== master.utime || anchor.shardBlock.shard !== master.shard ||
      anchor.shardBlock.seqno !== master.seqno || anchor.shardBlock.rootHashHex !== master.rootHashHex || anchor.shardBlock.fileHashHex !== master.fileHashHex)) return null;
  return { seqno: snapshot.seqno, followingMasterchain: following, state: { ...state, lastTxLt: '0', lastTxHash: hash,
    shardAccountBoc: emptyHistoricalShardAccount.toBoc().toString('base64') } };
}

function matchesSnapshot(snapshot: LedgerStateSnapshot | undefined | null, cursor: TransactionCursor, head: ChainHead): snapshot is LedgerStateSnapshot {
  if (!snapshot?.state || !Number.isSafeInteger(snapshot.seqno) || snapshot.seqno < 0 || snapshot.seqno > head.seqno ||
      snapshot.state.lastTxLt !== cursor.lt || !snapshot.state.lastTxHash) return false;
  for (const [block, seqno] of [[snapshot.state.sourceMasterchain, snapshot.seqno], [snapshot.followingMasterchain, snapshot.seqno + 1]] as const) {
    if (block && (block.seqno !== seqno || block.seqno > head.seqno || block.workchain !== head.workchain || block.shard !== head.shard || block.utime > head.utime ||
        block.seqno === head.seqno && (block.rootHashHex !== head.rootHashHex || block.fileHashHex !== head.fileHashHex || block.utime !== head.utime))) return false;
  }
  try { return canonicalLedgerHash(snapshot.state.lastTxHash) === cursor.hash; }
  catch { return false; }
}

/** Read an immutable archive row only within the caller's captured chain boundary. */
export async function readLedgerTransactionState(pool: Pick<LedgerSqlPool, 'query'>, source: ArchiveSource,
  network: Network, account: string, cursor: TransactionCursor, head: ChainHead,
  options: { signal?: AbortSignal; refreshMissingContext?: boolean; successor?: RawTransaction; transactionTime?: number } = {}): Promise<LedgerStateSnapshot | null> {
  const target = { lt: cursor.lt, hash: canonicalLedgerHash(cursor.hash) };
  const params = [network, account, target.lt, target.hash];
  options.signal?.throwIfAborted();
  const cached: LedgerStateSnapshot | undefined = (await pool.query(
    'SELECT snapshot FROM ledger_account_states WHERE network=$1 AND account=$2 AND lt=$3 AND hash=$4', params)).rows[0]?.snapshot;
  options.signal?.throwIfAborted();
  if (target.lt === '0' && options.successor) {
    const next = options.successor;
    if (target.hash !== zeroHash || next.prevTransactionLt !== '0' || !next.prevTransactionHash ||
        canonicalLedgerHash(next.prevTransactionHash) !== zeroHash || !/^[1-9][0-9]*$/.test(next.lt)) return null;
    const after = await readLedgerTransactionState(pool, source, network, account, next, head,
      { signal: options.signal, refreshMissingContext: options.refreshMissingContext, transactionTime: next.utime });
    options.signal?.throwIfAborted();
    if (!after) return null;
    const before = await firstTransactionPredecessor(source, account, next, after, head,
      options.refreshMissingContext && !cached?.state.sourceMasterchain ? undefined : cached, options.signal);
    options.signal?.throwIfAborted();
    // Zero is shared by account lifetimes. Only the positive successor belongs
    // in the SQL cache keyed by account and transaction identity.
    return before;
  }
  if (matchesSnapshot(cached, target, head) && (!options.refreshMissingContext || cached.state.sourceMasterchain)) return cached;
  const found = await findTransactionState(source, account, target, head.seqno, { signal: options.signal, transactionTime: options.transactionTime });
  options.signal?.throwIfAborted();
  if (!matchesSnapshot(found, target, head)) return null;
  if (!cached) await pool.query('INSERT INTO ledger_account_states(network,account,lt,hash,snapshot) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING', [...params, JSON.stringify(found)]);
  options.signal?.throwIfAborted();
  return found;
}

async function firstTransactionPredecessor(source: ArchiveSource, account: string, next: RawTransaction,
  after: LedgerStateSnapshot, head: ChainHead, cached: LedgerStateSnapshot | undefined, signal?: AbortSignal): Promise<LedgerStateSnapshot | null> {
  const cursor = { lt: '0', hash: zeroHash };
  const nextCursor = { lt: next.lt, hash: canonicalLedgerHash(next.hash) };
  const originalBefore = (boc: string) => {
    if (!next.rawBoc || !after.state.shardAccountBoc) return null;
    const checked = verifyOrderTransaction({ account, transactionBoc: next.rawBoc, beforeShardAccountBoc: boc,
      afterShardAccountBoc: after.state.shardAccountBoc });
    if (checked.tx.lt.toString() !== nextCursor.lt || canonicalLedgerHash(checked.hash) !== nextCursor.hash || checked.tx.now > head.utime ||
        checked.before.lastTransactionLt !== 0n || checked.before.lastTransactionHash !== 0n ||
        checked.before.account && checked.before.account.storage.state.type !== 'uninit') return null;
    return checked.before;
  };
  const accepts = (before: LedgerStateSnapshot | null) => {
    if (!matchesSnapshot(before, cursor, head) || before.seqno < after.seqno - 1 || before.seqno > after.seqno ||
        before.state.provenAbsent || before.state.accountState !== 'uninitialized' || before.state.codeBoc || before.state.dataBoc) return false;
    if (!next.rawBoc) return !before.followingMasterchain;
    const shard = before.state.shardAccountBoc && originalBefore(before.state.shardAccountBoc);
    return !!shard && before.state.balance === (shard.account?.storage.balance.coins ?? 0n).toString();
  };
  try {
    if (cached && accepts(cached)) return cached;
  } catch { /* A stale zero-cursor row cannot suppress the precise archive read. */ }
  signal?.throwIfAborted();
  if (after.seqno > 1) {
    try {
      const seqno = after.seqno - 1;
      const state = await source.getAccountStateAtSeqno(account, seqno, { signal });
      signal?.throwIfAborted();
      const before = state.provenAbsent && after.state.sourceMasterchain
        ? absentPredecessor({ seqno, state }, after.state.sourceMasterchain, account, zeroHash) : { seqno, state };
      if (accepts(before)) return before;
    } catch { signal?.throwIfAborted(); }
  }
  // An account may be deleted and created again within a single block.
  // Replay supplies the immediate original predecessor in this case.
  if (!next.rawBoc || !after.state.shardAccountBoc) return null;
  try {
    const exact = after.state.replayBoundary ? after.state : await source.getAccountStateAtTransaction(account, nextCursor, after.seqno, { signal });
    signal?.throwIfAborted();
    const proof = exact.replayBoundary;
    if (!proof || !matchesSnapshot({ seqno: after.seqno, state: exact }, nextCursor, head) ||
        !orderCell(proof.transactionBoc).equals(orderCell(next.rawBoc)) ||
        !orderCell(proof.afterShardAccountBoc).equals(orderCell(after.state.shardAccountBoc))) return null;
    const shard = originalBefore(proof.beforeShardAccountBoc);
    if (!shard) return null;
    return { seqno: after.seqno, state: { sourceMasterchain: exact.sourceMasterchain, anchor: exact.anchor, accountState: 'uninitialized',
      balance: (shard.account?.storage.balance.coins ?? 0n).toString(), shardAccountBoc: proof.beforeShardAccountBoc, codeBoc: null, dataBoc: null,
      lastTxLt: '0', lastTxHash: zeroHash } };
  } catch { signal?.throwIfAborted(); return null; }
}

const unavailable = new WeakMap<ArchiveSource, Map<string, { seqno: number; expiresAt: number }>>();
/** A boundary is usable only if its account last-transaction hash is exact.
 * Intermediate states require authenticated replay, never interpolation. */
export async function findTransactionState(
  source: ArchiveSource,
  account: string,
  cursor: TransactionCursor,
  headSeqno?: number,
  options: { signal?: AbortSignal; transactionTime?: number } = {},
): Promise<LedgerStateSnapshot | null> {
  if (!/^(0|[1-9][0-9]*)$/.test(cursor.lt))
    return null;
  try {
    options.signal?.throwIfAborted();
    const head = headSeqno ?? (await source.head(options)).seqno;
    let misses = unavailable.get(source);
    if (!misses) unavailable.set(source, misses = new Map());
    const read = async (seqno: number, cursor?: TransactionCursor) => {
      options.signal?.throwIfAborted();
      const miss = misses!.get(account);
      // This cache is a temporary inability to read, never authenticated absence.
      if (miss && miss.expiresAt > Date.now() && seqno <= miss.seqno) throw Error('archive_temporarily_unavailable');
      let state: AccountStateResponse;
      try {
        state = cursor ? await source.getAccountStateAtTransaction(account, cursor, seqno, options)
          : await source.getAccountStateAtSeqno(account, seqno, options);
      } catch (error) {
        // A caller-selected exact replay failure cannot establish an account-wide
        // outage. Only a seqno account-state read may start this shared cooldown.
        if (!cursor && !options.signal?.aborted) {
          if (misses!.size >= 4096) misses!.delete(misses!.keys().next().value!);
          misses!.set(account, { seqno: miss && miss.expiresAt > Date.now() ? Math.max(miss.seqno, seqno) : seqno,
            expiresAt: Date.now() + 60_000 });
        }
        throw error;
      }
      options.signal?.throwIfAborted();
      if (state.sourceMasterchain && state.sourceMasterchain.seqno !== seqno) throw Error('archive_block_mismatch');
      if (state.provenAbsent === true && !agreesWithAbsence(state)) throw Error('archive_absence_mismatch');
      // Only authenticated dictionary absence may omit both parts of the pointer.
      const pointer = ledgerAccountHead(state);
      if (!pointer && state.lastTxLt === undefined && state.provenAbsent !== true) throw Error('archive_pointer_unavailable');
      return state;
    };
    if (!Number.isSafeInteger(head) || head < 1) return null;
    const probeOlder = async (seqno: number) => {
      try { return await read(seqno); }
      catch {
        options.signal?.throwIfAborted();
        return null;
      }
    };
    if (cursor.lt === '0') {
      let low = 1, high = head;
      let candidate: LedgerStateSnapshot | null = null;
      if (canonicalLedgerHash(cursor.hash) !== zeroHash) return null;
      while (low <= high) {
        const seqno = Math.floor((low + high) / 2), state = await probeOlder(seqno);
        if (!state) { low = seqno + 1; continue; }
        if (state.lastTxLt === '0') {
          candidate = {seqno, state};
          low = seqno + 1;
        } else {
          high = seqno - 1;
        }
      }
      return candidate?.state.accountState === 'uninitialized' && !candidate.state.codeBoc && !candidate.state.dataBoc &&
        candidate.state.lastTxHash && canonicalLedgerHash(candidate.state.lastTxHash) === zeroHash ? candidate : null;
    }
    const target = BigInt(cursor.lt);
    const stateLt = (state: AccountStateResponse) => BigInt(state.lastTxLt ?? '0');
    // Without a timestamp hint, recent transactions only need the recent archive.
    let start = head;
    if (options.transactionTime !== undefined && source.getMasterchainSeqnoAtTime) {
      const hint = await source.getMasterchainSeqnoAtTime(options.transactionTime, options).catch(() => undefined);
      if (hint !== undefined && Number.isSafeInteger(hint) && hint > 0 && hint <= head) start = hint;
    }
    // Block one is the first readable masterchain block. Track the last proven
    // lower bound separately from probes that merely found pruned history.
    let initial = start === head ? await read(head) : await probeOlder(start);
    if (!initial) {
      start = head;
      initial = await read(head);
    }
    let candidate: LedgerStateSnapshot = { seqno: start, state: initial };
    let high = start;
    let low = 1;
    let lastBelow = 0;
    // A shard transaction can appear in a later masterchain block. Expand in
    // either direction from the time hint, always inside the captured head.
    if (stateLt(candidate.state) < target) {
      for (let distance = 1; high < head; distance *= 2) {
        lastBelow = high;
        low = high + 1;
        high = Math.min(head, start + distance);
        candidate = { seqno: high, state: await read(high) };
        if (stateLt(candidate.state) >= target) break;
      }
      if (stateLt(candidate.state) < target) return null;
    } else {
      for (let distance = 1; high > 1; distance *= 2) {
        const seqno = Math.max(1, start - distance);
        const state = await probeOlder(seqno);
        if (!state) { low = seqno + 1; break; }
        if (stateLt(state) < target) {
          lastBelow = seqno;
          low = seqno + 1;
          break;
        }
        candidate = { seqno, state };
        high = seqno;
      }
    }
    while (low < high) {
      const seqno = Math.floor((low + high) / 2);
      const state = await probeOlder(seqno);
      if (!state) { low = seqno + 1; continue; }
      if (stateLt(state) >= target) {
        candidate = { seqno, state };
        high = seqno;
      } else {
        lastBelow = seqno;
        low = seqno + 1;
      }
    }
    // A later copy of the same account state cannot identify its containing block.
    if (candidate.seqno !== lastBelow + 1) return null;
    if (stateLt(candidate.state) > target) {
      candidate = {
        seqno: candidate.seqno,
        state: await read(candidate.seqno, cursor),
      };
    }
    if (
      candidate.state.lastTxLt !== cursor.lt ||
      !candidate.state.lastTxHash ||
      canonicalLedgerHash(candidate.state.lastTxHash) !==
        canonicalLedgerHash(cursor.hash)
    )
      return null;
    return candidate;
  } catch {
    return null;
  }
}

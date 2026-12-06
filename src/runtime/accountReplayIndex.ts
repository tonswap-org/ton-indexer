import { Cell } from '@ton/core';
import type { AccountStateResponse, RawTransaction } from '../data/dataSource';
import type { LedgerStateSnapshot } from '../ledger/archive';
import { canonicalLedgerHash } from '../ledger/normalize';
import type { ProjectionInput } from '../ledger/project';
import { verifyOrderTransaction } from '../orders/evidence';
import { boundaryHash, boundaryState, boundaryTransaction, type createPhysicalEvidenceReader, type PhysicalBoundary, type PhysicalEvidenceStore, type PhysicalGap } from './physicalEvidence';

type Reader = ReturnType<typeof createPhysicalEvidenceReader>;
/** A forward replay of one account's transactions that resumes where it stopped. `extend` takes the transactions
 * that follow `last`, oldest first; a step either completes or throws, and the signal is checked only between
 * steps, so after an abort the replay is still consistent at `last`. After any other error it is discarded. */
export interface AccountReplay {
  readonly last: { lt: string; hash: string } | null;
  /** Estimated heap bytes the replay holds. */
  readonly bytes: number;
  extend(transactions: readonly RawTransaction[], stateAt: ProjectionInput['stateAt'], headSeqno: number, signal?: AbortSignal): Promise<void>;
}
/** Account transactions one history call walks back, and one forward page replays; replays kept at once, and the
 * estimated bytes they may hold together. */
export const ACCOUNT_REPLAY_LIMITS = Object.freeze({ walk: 1024, page: 64, replays: 4096, bytes: 4 * 1024 ** 3 });
export type AccountReplayLimits = { replays: number; bytes: number };
export type AccountReplayIndex = ReturnType<typeof createAccountReplayIndex>;

const hexHash = (value: string) => Buffer.from(canonicalLedgerHash(value), 'base64').toString('hex');
const rowBytes = (row: PhysicalBoundary | null) => row ? row.evidence.transactionBoc.length + row.evidence.beforeShardAccountBoc.length + row.evidence.afterShardAccountBoc.length : 0;
class ReplayMemoryLimit extends Error {}

/** Replays kept between requests, one per account and purpose. A request replays only the account's transactions
 * since the replay's last one, so its cost is the account's traffic since the previous request, never the account's
 * lifetime. The first request walks back from the current state to the account's first transaction (the walk's
 * progress is kept across requests, and every row it reads is retained in the store), then replays forward a page
 * of retained transactions at a time. Each replay applies every check of a full replay, and the web verifies each
 * witness against the account's current state, so nothing kept here is trusted by it.
 *
 * At most `limits.replays` replays are kept, holding at most `limits.bytes` estimated bytes together; past either, the
 * least recently used idle replay is dropped (its next request starts over from the account's first transaction). A
 * replay that alone grows past `limits.bytes` is dropped and not started again: its account's evidence stays
 * unavailable (`replay_memory_limit`) for the life of the index. */
export function createAccountReplayIndex(limits: AccountReplayLimits = ACCOUNT_REPLAY_LIMITS) {
  type Point = { lt: string; hash: string };
  type Entry = { replay: AccountReplay | null; lastRow: PhysicalBoundary | null; walk: { target: Point | null; from: AccountStateResponse } | null;
    queue: Promise<unknown>; pending: number; oversized: boolean };
  const entries = new Map<string, Entry>();
  const held = (entry: Entry) => (entry.replay?.bytes ?? 0) + rowBytes(entry.lastRow);
  /** Drops least recently used idle replays until the kept ones fit both limits. */
  const fit = () => {
    let total = 0;
    for (const entry of entries.values()) total += held(entry);
    for (const [key, entry] of entries) {
      if (entries.size <= limits.replays && total <= limits.bytes) break;
      if (entry.pending || entry.oversized) continue;
      total -= held(entry); entries.delete(key);
    }
  };
  const states = (account: string, rows: readonly PhysicalBoundary[]) => {
    const found = new Map<string, LedgerStateSnapshot>();
    for (const row of rows) for (const boc of [row.evidence.beforeShardAccountBoc, row.evidence.afterShardAccountBoc]) {
      const state = boundaryState(account, boc, row.seqno), id = `${state.state.lastTxLt}:${hexHash(state.state.lastTxHash!)}`, previous = found.get(id);
      // One boundary may arrive in two serializations (a retained row and an archive read): compare the cells.
      if (previous && previous.state.shardAccountBoc !== state.state.shardAccountBoc
        && !Cell.fromBase64(previous.state.shardAccountBoc!).hash().equals(Cell.fromBase64(state.state.shardAccountBoc!).hash())) throw Error('account_boundary_mismatch');
      // A boundary is the state after one transaction and before the next; keep its earliest containing block.
      if (!previous || state.seqno < previous.seqno) found.set(id, state);
    }
    return async (at: string, lt: string, hash: string) => at === account ? found.get(`${lt}:${hexHash(hash)}`) ?? null : null;
  };
  const read = async <R extends AccountReplay>(entry: Entry, account: string, make: () => R, reader: Reader, current: LedgerStateSnapshot,
    settle: (replay: R) => void, signal?: AbortSignal): Promise<{ replay: R; gaps?: undefined } | { replay?: undefined; gaps: PhysicalGap[] }> => {
    const at = { lt: current.state.lastTxLt!, hash: hexHash(current.state.lastTxHash!) };
    const reached = () => entry.replay?.last?.lt === at.lt && entry.replay.last.hash === at.hash;
    const extend = async (rows: PhysicalBoundary[]) => {
      const replay = entry.replay ?? make(), lastRow = entry.lastRow;
      entry.replay = replay;
      await replay.extend(rows.map(boundaryTransaction), states(account, lastRow ? [lastRow, ...rows] : rows), current.seqno, signal);
      entry.lastRow = rows.at(-1) ?? lastRow;
      if (replay.bytes > limits.bytes) throw new ReplayMemoryLimit();
    };
    if (entry.oversized) return { gaps: [{ code: 'replay_memory_limit', account }] };
    try {
      for (let round = 0; round < 2 && !reached(); round++) {
        const target = entry.replay?.last ?? null;
        // A concurrent request already replayed past this request's head; this one answers at its next poll.
        if (target && BigInt(target.lt) > BigInt(at.lt)) return { gaps: [{ code: 'replay_ahead_of_head', account }] };
        // Every transaction between the replay's last one and the current state is read back and retained.
        if (!entry.walk || entry.walk.target?.lt !== target?.lt || entry.walk.target?.hash !== target?.hash) entry.walk = { target, from: current.state };
        let rows: PhysicalBoundary[] | null = null;
        for (let pages = 0; ; pages++) {
          const page = await reader.history(account, entry.walk.from, ACCOUNT_REPLAY_LIMITS.walk,
            target ? row => verifyOrderTransaction(row.evidence).tx.prevTransactionLt <= BigInt(target.lt) : undefined);
          const gaps = page.gaps.filter(gap => gap.code !== 'archive_history_limit');
          if (gaps.length) return { gaps: [...gaps, { code: 'replay_history_incomplete', account }] };
          if (page.complete) { if (pages === 0) rows = page.rows.reverse(); break; }
          entry.walk.from = { shardAccountBoc: page.rows.at(-1)!.evidence.beforeShardAccountBoc } as AccountStateResponse;
        }
        entry.walk = null;
        if (rows) {
          // One walk read them all: replay from memory.
          const first = verifyOrderTransaction(rows[0].evidence).tx;
          if (target && (first.prevTransactionLt.toString() !== target.lt || boundaryHash(first.prevTransactionHash) !== target.hash)) throw Error('account_history_fork');
          await extend(rows);
          break;
        }
        // Otherwise the retained rows are replayed forward a page at a time, never past this request's head.
        while (!reached()) {
          const from = entry.replay?.last ?? { lt: '0', hash: '0'.repeat(64) };
          const page = (await reader.retainedAfter(account, from.lt, from.hash, ACCOUNT_REPLAY_LIMITS.page))
            .filter(row => verifyOrderTransaction(row.evidence).tx.lt <= BigInt(at.lt));
          if (!page.length) break;
          await extend(page);
        }
      }
      if (!reached()) return { gaps: [{ code: 'replay_history_incomplete', account }] };
      const replay = entry.replay as R;
      settle(replay);
      return { replay };
    } catch (error) {
      if (signal?.aborted) throw error;
      // A replay that failed a step, or an account chain that does not continue it, is never extended again.
      entry.replay = null; entry.lastRow = null; entry.walk = null;
      if (error instanceof ReplayMemoryLimit) { entry.oversized = true; return { gaps: [{ code: 'replay_memory_limit', account }] }; }
      return { gaps: [{ code: 'replay_history_unavailable', account }] };
    }
  };
  return {
    /** The replay under `key` of `account` at `current`, settled there, or the gaps that keep it from there for now.
     * `key` names the account and everything `make` binds the replay to. Requests for one key run one at a time. */
    at<R extends AccountReplay>(key: string, account: string, make: () => R, reader: Reader, current: LedgerStateSnapshot,
      settle: (replay: R) => void, signal?: AbortSignal) {
      const entry = entries.get(key) ?? { replay: null, lastRow: null, walk: null, queue: Promise.resolve(), pending: 0, oversized: false };
      // Most recently used last.
      entries.delete(key); entries.set(key, entry); entry.pending++;
      const run = entry.queue.then(() => read(entry, account, make, reader, current, settle, signal)).finally(() => { entry.pending--; fit(); });
      entry.queue = run.catch(() => undefined);
      return run;
    },
    /** Kept replays and their estimated bytes. */
    get usage() { let bytes = 0; for (const entry of entries.values()) bytes += held(entry); return { replays: entries.size, bytes }; },
  };
}

const indexes = new WeakMap<PhysicalEvidenceStore, AccountReplayIndex>();
/** The replays kept for one evidence store. They are built only from rows that store retains or that requests read
 * through it, and live as long as it: for the server, as long as its runtime. */
export function accountReplays(store: PhysicalEvidenceStore): AccountReplayIndex {
  let index = indexes.get(store);
  if (!index) { index = createAccountReplayIndex(); indexes.set(store, index); }
  return index;
}
/** Tests that cut one growing chain into several synthetic stores give them one index, as one long-lived store has. */
export function shareAccountReplays(store: PhysicalEvidenceStore, index: AccountReplayIndex) { indexes.set(store, index); }

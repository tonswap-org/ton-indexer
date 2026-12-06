/** Original sandbox transactions cut into synthetic masterchain blocks. Every
 * read answers what a chain holding exactly those blocks would hold: account
 * states at a block, exact transaction boundaries with their containing block,
 * raw transaction pages and getters at the head. Nothing here is consensus;
 * it lets collectors run against shared accounts that carry other users'
 * traffic, and counts the reads they make. */
import { createHash } from 'node:crypto';
import { Cell, parseTuple, serializeTuple, type TupleItem } from '@ton/core';
import type { AccountStateResponse, ChainHead, ChainSource, RawTransaction } from '../../data/dataSource';
import { orderShard, verifyOrderTransaction, type OrderTransactionEvidence } from '../../orders/evidence';
import { boundaryState, type PhysicalEvidenceStore } from '../../runtime/physicalEvidence';
import { fakeChainSource } from './fakeChainSource';

type Row = { evidence: OrderTransactionEvidence; lt: bigint; hash: string; seqno: number; now: number };
export type SyntheticChainStats = { stateReads: number; archiveReads: number; transactionReads: number; storeReads: number; retained: number };
export type SyntheticChainControl = {
  /** The store answers this `account:lt:hash` with a row of another account. */
  foreignRow: string;
  /** The store answers this `account:lt:hash` with the first block of the chain, which does not hold it. */
  misanchoredRow: string;
  /** Account states of this account at a block cannot be linked to the masterchain. */
  unlinkedAccount: string;
  /** Account states of this account are answered from a later block than the one asked for. */
  laterStateAccount: string;
};
export type SyntheticChainOptions = {
  network?: ChainSource['network'];
  /** Every original transaction, in any order; they are ordered by logical time. */
  rows: readonly OrderTransactionEvidence[];
  /** Transactions per synthetic masterchain block. */
  perBlock?: number;
  /** A warm store already holds every row with its containing block, as after earlier requests. */
  warm?: boolean;
  /** Current ShardAccount of an account that has no transaction among the rows, or null when it never existed. */
  account: (address: string) => Promise<string | null>;
  /** Getter at the head, answered by the original executor. Arguments and stack travel as serialized tuples. */
  getter: (address: string, method: string, args: Cell) => Promise<{ exitCode: number; stack: Cell }>;
  /** Head time; defaults to the latest transaction time. */
  utime?: number;
};

const blockHash = (seqno: number, kind: string) => createHash('sha256').update(`synthetic-${kind}-${seqno}`).digest('hex');
const hex = (hash: string) => /^[0-9a-f]{64}$/i.test(hash) ? hash.toLowerCase() : Buffer.from(hash, 'base64').toString('hex');

export function syntheticBlockChain(options: SyntheticChainOptions) {
  const perBlock = options.perBlock ?? 4;
  const rows: Row[] = options.rows.map(evidence => {
    const checked = verifyOrderTransaction(evidence);
    return { evidence, lt: checked.tx.lt, hash: checked.hash, seqno: 0, now: checked.tx.now };
  }).sort((a, b) => a.lt < b.lt ? -1 : a.lt > b.lt ? 1 : 0);
  for (let i = 1; i < rows.length; i++) if (rows[i].lt === rows[i - 1].lt && rows[i].evidence.account === rows[i - 1].evidence.account)
    throw Error('Duplicate original transaction');
  const times: number[] = [0];
  rows.forEach((row, index) => {
    row.seqno = Math.floor(index / perBlock) + 1;
    times[row.seqno] = Math.max(times[row.seqno] ?? 0, times[row.seqno - 1] ?? 0, row.now);
  });
  const headSeqno = Math.max(1, rows.at(-1)?.seqno ?? 1);
  for (let s = 1; s <= headSeqno; s++) times[s] = Math.max(times[s] ?? 0, times[s - 1] ?? 0);
  const block = (seqno: number): ChainHead => ({ workchain: -1, shard: '-9223372036854775808', seqno,
    rootHashHex: blockHash(seqno, 'root'), fileHashHex: blockHash(seqno, 'file'), utime: seqno === headSeqno ? Math.max(options.utime ?? 0, times[seqno]) : times[seqno] });
  const head = block(headSeqno);
  const byAccount = new Map<string, Row[]>(), byKey = new Map<string, Row>();
  for (const row of rows) {
    const list = byAccount.get(row.evidence.account) ?? []; list.push(row); byAccount.set(row.evidence.account, list);
    byKey.set(`${row.evidence.account}:${row.lt}:${row.hash}`, row);
  }
  const stats: SyntheticChainStats = { stateReads: 0, archiveReads: 0, transactionReads: 0, storeReads: 0, retained: 0 };
  const control: SyntheticChainControl = { foreignRow: '', misanchoredRow: '', unlinkedAccount: '', laterStateAccount: '' };
  const anchored = (state: AccountStateResponse, seqno: number): AccountStateResponse => {
    const at = block(seqno);
    return { ...state, sourceMasterchain: at, anchor: { shardBlock: { workchain: 0, shard: '-9223372036854775808', seqno,
      rootHashHex: blockHash(seqno, 'shard-root'), fileHashHex: blockHash(seqno, 'shard-file') }, genUtime: at.utime } };
  };
  const absent = (seqno: number): AccountStateResponse => anchored({ accountState: 'uninitialized', balance: '0', codeBoc: null, dataBoc: null, provenAbsent: true }, seqno);
  const envelope = (address: string, boc: string | null, seqno: number) => {
    if (!boc || !orderShard(boc, address).shard.account) return absent(seqno);
    return anchored(boundaryState(address, boc, seqno).state, seqno);
  };
  /** The account's state after every transaction contained in blocks up to `seqno`. */
  const stateAt = async (address: string, seqno: number) => {
    const list = byAccount.get(address);
    if (!list?.length) return envelope(address, await options.account(address), seqno);
    let low = 0, high = list.length;
    while (low < high) { const mid = (low + high) >> 1; if (list[mid].seqno <= seqno) low = mid + 1; else high = mid; }
    return envelope(address, low === 0 ? list[0].evidence.beforeShardAccountBoc : list[low - 1].evidence.afterShardAccountBoc, seqno);
  };
  const cast = <T>(value: unknown) => value as T;
  const source = fakeChainSource({ network: options.network ?? 'localnet',
    head: async () => head,
    getAccountState: async (address, read) => {
      if (read?.at && (read.at.seqno !== head.seqno || read.at.rootHashHex !== head.rootHashHex)) throw Error('Synthetic chain reads current state at its head only');
      return stateAt(address, head.seqno);
    },
    runGetMethod: async (address, method, args = [], read) => {
      if (read?.at && read.at.seqno !== head.seqno) throw Error('Synthetic chain runs getters at its head only');
      const answer = await options.getter(address, method, serializeTuple(args));
      return { exitCode: answer.exitCode, stack: cast<TupleItem[]>(parseTuple(Cell.fromBoc(answer.stack.toBoc())[0])) };
    },
    getAccountStateAtSeqno: async (address, seqno) => {
      stats.stateReads++;
      if (!Number.isSafeInteger(seqno) || seqno < 1 || seqno > head.seqno) throw Error('Synthetic block outside the chain');
      if (control.unlinkedAccount === address) throw Error('Synthetic block is not linked to the masterchain');
      if (control.laterStateAccount === address) return { ...await stateAt(address, Math.min(head.seqno, seqno + perBlock)), sourceMasterchain: block(seqno) };
      return stateAt(address, seqno);
    },
    getMasterchainSeqnoAtTime: async utime => {
      let seqno = 1; for (let s = 1; s <= head.seqno; s++) if (times[s] <= utime) seqno = s; else break;
      return seqno;
    },
    getAccountStateAtTransaction: async (address, cursor, seqno) => {
      stats.archiveReads++;
      if (control.unlinkedAccount === address) throw Error('Synthetic block is not linked to the masterchain');
      const row = byKey.get(`${address}:${cursor.lt}:${hex(cursor.hash)}`);
      if (!row || row.seqno !== seqno) throw Error('Synthetic block does not contain the transaction');
      return { ...anchored(boundaryState(address, row.evidence.afterShardAccountBoc, seqno).state, seqno), replayBoundary: {
        transactionBoc: row.evidence.transactionBoc, beforeShardAccountBoc: row.evidence.beforeShardAccountBoc,
        afterShardAccountBoc: row.evidence.afterShardAccountBoc, blockBoc: '', configBoc: '' } };
    },
    getTransactions: async (address, limit, lt, hash) => {
      const list = byAccount.get(address) ?? [], page: RawTransaction[] = [];
      let index = list.findIndex(row => row.lt.toString() === lt && row.hash === hex(hash));
      while (index >= 0 && page.length < limit) {
        const row = list[index], tx = verifyOrderTransaction(row.evidence).tx; stats.transactionReads++;
        page.push({ rawBoc: row.evidence.transactionBoc, lt: row.lt.toString(), hash: Buffer.from(row.hash, 'hex').toString('base64'),
          prevTransactionLt: tx.prevTransactionLt.toString(), prevTransactionHash: Buffer.from(tx.prevTransactionHash.toString(16).padStart(64, '0'), 'hex').toString('base64'),
          utime: tx.now, success: true, outMessages: [] });
        if (tx.prevTransactionLt === 0n) break;
        index--;
        if (index < 0 || list[index].lt !== tx.prevTransactionLt) break;
      }
      return page;
    },
  });
  const retained = new Map<string, { evidence: OrderTransactionEvidence; seqno: number }>();
  if (options.warm) for (const row of rows) retained.set(`${row.evidence.account}:${row.lt}:${row.hash}`, { evidence: row.evidence, seqno: row.seqno });
  const answer = (account: string, lt: string, hash: string) => {
    const key = `${account}:${lt}:${hash}`, found = retained.get(key);
    if (!found) return null;
    if (control.foreignRow === key) {
      const other = rows.find(row => row.evidence.account !== account);
      return other ? { evidence: { ...other.evidence }, seqno: other.seqno } : found;
    }
    if (control.misanchoredRow === key) return { evidence: found.evidence, seqno: found.seqno > 1 ? 1 : head.seqno };
    return found;
  };
  const store: Required<Omit<PhysicalEvidenceStore, 'replayStore'>> = {
    evidenceBoundary: async (account, lt, hash) => { stats.storeReads++; return answer(account, lt, hash); },
    evidenceChain: async (account, lt, limit) => {
      const list = (byAccount.get(account) ?? []).filter(row => row.lt <= BigInt(lt) && retained.has(`${account}:${row.lt}:${row.hash}`)).reverse().slice(0, limit);
      stats.storeReads += list.length;
      return list.map(row => ({ lt: row.lt.toString(), hash: row.hash, ...answer(account, row.lt.toString(), row.hash)! }));
    },
    evidenceAfter: async (account, lt, limit) => {
      const list = (byAccount.get(account) ?? []).filter(row => row.lt > BigInt(lt) && retained.has(`${account}:${row.lt}:${row.hash}`)).slice(0, limit);
      stats.storeReads += list.length;
      return list.map(row => ({ lt: row.lt.toString(), hash: row.hash, ...answer(account, row.lt.toString(), row.hash)! }));
    },
    retain: async (evidence, seqno) => {
      const checked = verifyOrderTransaction(evidence), key = `${evidence.account}:${checked.tx.lt}:${checked.hash}`, original = byKey.get(key);
      if (!original || original.seqno !== seqno) throw Error('Retained boundary does not belong to the synthetic chain');
      if (!retained.has(key)) { retained.set(key, { evidence, seqno }); stats.retained++; }
    },
  } as Required<Omit<PhysicalEvidenceStore, 'replayStore'>>;
  const seqnoOf = (account: string, lt: bigint | string, hash: string) => byKey.get(`${account}:${lt}:${hex(hash)}`)?.seqno;
  return { source, store, head, stats, control, seqnoOf, blocks: head.seqno };
}

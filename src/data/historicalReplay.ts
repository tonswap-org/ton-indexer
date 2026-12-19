import { createHash } from 'node:crypto';
import { Address, Cell, CellType, loadShardAccount, loadTransaction, loadCurrencyCollection } from '@ton/core';
import { Executor, type IExecutor } from '@ton/sandbox';
import { blockHeaderLtRange } from './accountAnchor';
import { provenDictionaryValue } from './liteProof';
import type { AccountStateResponse, TransactionCursor } from './dataSource';

export const MAX_HISTORICAL_REPLAY_TRANSACTIONS = 32;
export type ReplayBlockId = {
  workchain: number; shard: string; seqno: number; rootHash: Buffer; fileHash: Buffer;
};

export function verifiedReplayBlock(bytes: Buffer, id: ReplayBlockId): Cell {
  const roots = Cell.fromBoc(bytes);
  if (roots.length !== 1 || !roots[0].hash().equals(id.rootHash) ||
      !createHash('sha256').update(bytes).digest().equals(id.fileHash)) {
    throw new Error('Historical replay block hash mismatch.');
  }
  return roots[0];
}

/** One masterchain interval can include several consecutive shard blocks.
 * Start at the proved upper boundary and follow only hash-committed prev_ref
 * links. Transaction page labels never choose blocks to fetch. */
export async function replayShardInterval(before: ReplayBlockId, after: ReplayBlockId,
  fetch: (id: ReplayBlockId) => Promise<Buffer>): Promise<Map<number, { id: ReplayBlockId; block: Cell }>> {
  const span = after.seqno - before.seqno;
  if (before.workchain !== 0 || after.workchain !== 0 || before.shard !== after.shard ||
      !Number.isSafeInteger(span) || span < 1 || span > 8) throw Error('Historical shard interval unsupported.');
  const result = new Map<number, { id: ReplayBlockId; block: Cell }>();
  let id = after, expectedEnd: bigint | undefined;
  while (id.seqno > before.seqno) {
    const block = verifiedReplayBlock(await fetch(id), id);
    const { startLt, endLt } = blockHeaderLtRange(block, id);
    if (endLt <= startLt || (expectedEnd !== undefined && expectedEnd !== endLt)) throw Error('Historical shard LT mismatch.');
    const info = block.refs[0].beginParse();
    info.skip(64); // BlockInfo tag and version were checked while reading the LT range.
    const flags = info.loadUint(8);
    // not_master must be set. No merge, split or vertical predecessor.
    if ((flags & 0xf1) !== 0x80 || info.remainingRefs !== 2) throw Error('Historical shard topology unsupported.');
    info.loadRef(); // master_ref
    const prev = info.loadRef().beginParse();
    expectedEnd = prev.loadUintBig(64);
    const parent = { workchain: id.workchain, shard: id.shard, seqno: prev.loadUint(32),
      rootHash: prev.loadBuffer(32), fileHash: prev.loadBuffer(32) };
    prev.endParse();
    if (parent.seqno !== id.seqno - 1 || expectedEnd > startLt) throw Error('Historical shard predecessor mismatch.');
    result.set(id.seqno, { id, block });
    id = parent;
  }
  if (!id.rootHash.equals(before.rootHash) || !id.fileHash.equals(before.fileHash)) {
    throw Error('Historical shard lower boundary mismatch.');
  }
  return result;
}

export function replayBlockContext(block: Cell) {
  const s = block.beginParse();
  if (s.loadUint(32) !== 0x11ef55aa) throw new Error('Historical replay block tag.');
  s.loadInt(32);
  const info = s.loadRef().beginParse();
  s.loadRef(); s.loadRef();
  const extra = s.loadRef().beginParse();
  if (info.loadUint(32) !== 0x9bc7a987) throw new Error('Historical replay block info.');
  info.loadUint(32);
  if (!info.loadBoolean()) throw new Error('Historical replay requires a shard block.');
  const master = info.loadRef().beginParse();
  master.loadUintBig(64);
  const masterRef: ReplayBlockId = {
    workchain: -1, shard: '-9223372036854775808', seqno: master.loadUint(32),
    rootHash: master.loadBuffer(32), fileHash: master.loadBuffer(32),
  };
  if (extra.loadUint(32) !== 0x4a33f6fd) throw new Error('Historical replay block extra.');
  extra.loadRef(); extra.loadRef(); extra.loadRef();
  return { masterRef, randomSeed: extra.loadBuffer(32) };
}

/** Membership in the executed account/LT dictionary, not arbitrary cell-tree
 * reachability: messages may legitimately carry a serialized Transaction Cell. */
export function blockContainsExecutedTransaction(block: Cell, transaction: Cell, address: Address): boolean {
  try {
    const tx = loadTransaction(transaction.beginParse());
    const accountKey = BigInt(`0x${address.hash.toString('hex')}`);
    if (tx.address !== accountKey) return false;
    const extra = block.refs[3].beginParse();
    if (extra.loadUint(32) !== 0x4a33f6fd) return false;
    extra.loadRef(); extra.loadRef();
    const accounts = extra.loadRef().beginParse();
    if (!accounts.loadBit()) return false;
    const accountBlock = provenDictionaryValue(accounts.loadRef(), accountKey, 256);
    if (!accountBlock) return false;
    loadCurrencyCollection(accountBlock); // HashmapAug leaf augmentation.
    if (accountBlock.loadUint(4) !== 5 || accountBlock.loadUintBig(256) !== accountKey) return false;
    const entry = provenDictionaryValue(accountBlock.asCell(), tx.lt, 64);
    if (!entry) return false;
    loadCurrencyCollection(entry);
    return entry.loadRef().equals(transaction);
  } catch { return false; }
}

export type HistoricalReplayStep = { transaction: Cell; block: Cell; config: Cell };

/** Reconstruct an unavailable intermediate account only when the complete TVM
 * transaction and Account hashes equal the original chain commitments. Missing
 * libraries/context and unsupported execution remain unavailable, never estimates. */
export async function replayHistoricalAccount(input: {
  address: Address;
  cursor: TransactionCursor;
  predecessor: Cell;
  steps: HistoricalReplayStep[];
}, executor?: IExecutor): Promise<AccountStateResponse> {
  if (!input.steps.length || input.steps.length > MAX_HISTORICAL_REPLAY_TRANSACTIONS) {
    throw new Error('Historical replay transaction bound.');
  }
  const expectedHash = /^[0-9a-f]{64}$/i.test(input.cursor.hash)
    ? Buffer.from(input.cursor.hash, 'hex') : Buffer.from(input.cursor.hash, 'base64');
  const final = input.steps[input.steps.length - 1].transaction;
  if (expectedHash.length !== 32 || !final.hash().equals(expectedHash) ||
      loadTransaction(final.beginParse()).lt.toString() !== input.cursor.lt) {
    throw new Error('Historical replay requested cursor mismatch.');
  }
  let shardAccount = input.predecessor;
  let finalBeforeShardAccount = input.predecessor;
  const engine = executor ?? await Executor.create();
  for (const step of input.steps) {
    finalBeforeShardAccount = shardAccount;
    const before = loadShardAccount(shardAccount.beginParse());
    const tx = loadTransaction(step.transaction.beginParse());
    const absentBefore = !before.account && shardAccount.refs[0]?.type === CellType.Ordinary
      && shardAccount.refs[0].bits.length === 1 && !shardAccount.refs[0].beginParse().loadBit()
      && shardAccount.refs[0].refs.length === 0 && before.lastTransactionLt === 0n && before.lastTransactionHash === 0n;
    if ((!before.account?.addr.equals(input.address) && !absentBefore) ||
        tx.address !== BigInt(`0x${input.address.hash.toString('hex')}`) ||
        tx.prevTransactionLt !== before.lastTransactionLt ||
        tx.prevTransactionHash !== before.lastTransactionHash ||
        !tx.stateUpdate.oldHash.equals(shardAccount.refs[0].hash()) ||
        tx.description.type !== 'generic' || !tx.inMessage || tx.inMessage.info.type === 'external-out' ||
        !tx.inMessage.info.dest.equals(input.address) ||
        !blockContainsExecutedTransaction(step.block, step.transaction, input.address)) {
      throw new Error('Historical replay original account/transaction binding mismatch.');
    }
    // Library references require an additional authenticated archive input. Do
    // not silently supply current libraries or sandbox defaults.
    const pending = [shardAccount], seen = new Set<string>();
    while (pending.length) {
      const cell = pending.pop()!, key = cell.hash().toString('hex');
      if (seen.has(key)) continue;
      seen.add(key);
      if (cell.type === CellType.Library) throw new Error('Historical replay library unavailable.');
      pending.push(...cell.refs);
    }
    const result = await engine.runTransaction({
      config: step.config.toBoc().toString('base64'), libs: null,
      verbosity: 'short', shardAccount: shardAccount.toBoc().toString('base64'),
      // Preserve the original message Cell, including wire layout and StateInit.
      message: step.transaction.refs[0].refs[0], now: tx.now, lt: tx.lt,
      randomSeed: replayBlockContext(step.block).randomSeed,
      ignoreChksig: false, debugEnabled: false,
    });
    if (!result.result.success) throw new Error('Historical replay execution unavailable.');
    const replayed = Cell.fromBase64(result.result.transaction);
    const after = Cell.fromBase64(result.result.shardAccount);
    const parsedAfter = loadShardAccount(after.beginParse());
    if (!replayed.equals(step.transaction) ||
        !after.refs[0]?.hash().equals(tx.stateUpdate.newHash) ||
        parsedAfter.lastTransactionLt !== tx.lt ||
        parsedAfter.lastTransactionHash !== BigInt(`0x${step.transaction.hash().toString('hex')}`) ||
        !parsedAfter.account?.addr.equals(input.address)) {
      throw new Error('Historical replay transaction/after-state commitment mismatch.');
    }
    shardAccount = after;
  }
  const state = loadShardAccount(shardAccount.beginParse());
  const account = state.account!;
  const active = account.storage.state.type === 'active' ? account.storage.state.state : null;
  return Object.freeze({
    shardAccountBoc: shardAccount.toBoc().toString('base64'),
    balance: account.storage.balance.coins.toString(), lastTxLt: input.cursor.lt,
    lastTxHash: final.hash().toString('base64'),
    accountState: active ? 'active' : account.storage.state.type === 'frozen' ? 'frozen' : 'uninitialized',
    codeBoc: active?.code?.toBoc().toString('base64') ?? null,
    dataBoc: active?.data?.toBoc().toString('base64') ?? null,
    // Preserve the complete final boundary only after the original transaction
    // and both full Account commitments have passed the checks above.
    replayBoundary: Object.freeze({
      beforeShardAccountBoc: finalBeforeShardAccount.toBoc().toString('base64'),
      afterShardAccountBoc: shardAccount.toBoc().toString('base64'),
      transactionBoc: final.toBoc().toString('base64'),
      blockBoc: input.steps[input.steps.length - 1].block.toBoc().toString('base64'),
      configBoc: input.steps[input.steps.length - 1].config.toBoc().toString('base64'),
    }),
  });
}

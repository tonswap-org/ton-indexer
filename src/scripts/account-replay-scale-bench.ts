/** Measures the kept T3 hub replay at scale: the cost of the first T3 answer after a restart (walk back over every
 * retained hub row, then replay them forward) on a synthetic hub history, the steady per-row cost, and the memory one
 * receipt holds. The history is the original native hub history of a T3 capture followed by `rows` synthetic hub
 * transactions that carry no receipt: each links to the previous one, commits its own before and after account
 * cells and keeps the hub's data, so every per-row check of the replay runs on it. Rows are read from an in-memory
 * store that returns a fresh copy per read, as the database does; nothing is read from a chain. Receipt memory is
 * measured by inserting synthetic receipts (original record cells, logical-time keys) into the replay's own maps
 * and trees. Synthetic rows are not consensus and qualify nothing; they only time the replay.
 *
 *   tsx --expose-gc src/scripts/account-replay-scale-bench.ts <rows> <receipts>
 */
import assert from 'node:assert/strict';
import { beginCell, Cell, Dictionary, loadShardAccount, loadTransaction, storeAccount, storeTransaction, type Message } from '@ton/core';
import type { AccountStateResponse, ChainHead, ChainSource } from '../data/dataSource';
import { CurrentT3ReceiptReplay, SparseT3Tree } from '../ledger/currentT3Receipts';
import { t3ReceiptLog } from '../ledger/currentT3Wire';
import type { OrderTransactionEvidence } from '../orders/evidence';
import { createAccountReplayIndex } from '../runtime/accountReplayIndex';
import { boundaryState, createPhysicalEvidenceReader, type PhysicalEvidenceStore } from '../runtime/physicalEvidence';
import { currentT3Fixture } from './support/currentT3Fixture';

type Stored = { lt: string; hash: string; evidence: OrderTransactionEvidence; seqno: number };
const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1e6; };
const heap = () => { (globalThis as { gc?: () => void }).gc?.(); return process.memoryUsage().heapUsed; };
const hex = (cell: Cell) => cell.hash().toString('hex');

/** The original hub rows of the capture up to its first sandbox balance injection (where one row's before state is
 * not the previous row's after state), then `count` synthetic hub rows after the last of them. */
function hubHistory(count: number) {
  const f = currentT3Fixture('case-01.json', 'recovery');
  const all: OrderTransactionEvidence[] = f.hubRows.map((r: any) => ({ account: f.hub, transactionBoc: r.row.boc, beforeShardAccountBoc: r.row.before.originalShardAccount, afterShardAccountBoc: r.row.after.originalShardAccount }));
  const linked = all.findIndex((row, i) => i > 0 && !Cell.fromBase64(row.beforeShardAccountBoc).equals(Cell.fromBase64(all[i - 1].afterShardAccountBoc)));
  const rows = linked < 0 ? all : all.slice(0, linked);
  const template = loadTransaction(Cell.fromBase64(rows.at(-1)!.transactionBoc).beginParse());
  let previousBoc = rows.at(-1)!.afterShardAccountBoc, previous = loadShardAccount(Cell.fromBase64(previousBoc).beginParse());
  let previousAccount = Cell.fromBase64(previousBoc).refs[0], lt = template.lt, hash = previous.lastTransactionHash, now = template.now;
  for (let i = 0; i < count; i++) {
    // About one hub transaction a second, a few million logical-time units apart.
    lt += 3_000_000n + BigInt(i % 7919); now += 1;
    const account = { ...previous.account!, storage: { ...previous.account!.storage, lastTransLt: lt + 1n } };
    const accountCell = beginCell().storeBit(true).store(storeAccount(account)).endCell();
    const tx = beginCell().store(storeTransaction({ ...template, lt, prevTransactionLt: previous.lastTransactionLt, prevTransactionHash: hash, now,
      outMessagesCount: 0, outMessages: Dictionary.empty<number, Message>(), stateUpdate: { oldHash: previousAccount.hash(), newHash: accountCell.hash() } })).endCell();
    const shard = { account, lastTransactionLt: lt, lastTransactionHash: BigInt('0x' + hex(tx)) };
    const after = beginCell().storeRef(accountCell).storeUint(shard.lastTransactionHash, 256).storeUint(lt, 64).endCell().toBoc().toString('base64');
    rows.push({ account: f.hub, transactionBoc: tx.toBoc().toString('base64'), beforeShardAccountBoc: previousBoc, afterShardAccountBoc: after });
    previousBoc = after; previous = shard; previousAccount = accountCell; hash = shard.lastTransactionHash;
  }
  return { f, rows, utime: now };
}

/** Retained rows of one account in logical-time order, answered like the database answers them. */
function memoryStore(rows: OrderTransactionEvidence[]) {
  const list: Stored[] = rows.map((evidence, index) => {
    const tx = loadTransaction(Cell.fromBase64(evidence.transactionBoc).beginParse());
    return { lt: tx.lt.toString(), hash: hex(Cell.fromBase64(evidence.transactionBoc)), evidence, seqno: Math.floor(index / 4) + 1 };
  });
  const position = new Map(list.map((row, index) => [`${row.lt}:${row.hash}`, index]));
  const copy = (row: Stored) => ({ lt: row.lt, hash: row.hash, evidence: { ...row.evidence }, seqno: row.seqno });
  // First index whose lt is above `lt`.
  const above = (lt: bigint) => { let low = 0, high = list.length; while (low < high) { const mid = (low + high) >> 1; if (BigInt(list[mid].lt) <= lt) low = mid + 1; else high = mid; } return low; };
  const stats = { reads: 0 };
  const store: PhysicalEvidenceStore = {
    async evidenceBoundary(_account, lt, hash) { stats.reads++; const i = position.get(`${lt}:${hash}`); return i === undefined ? null : copy(list[i]); },
    async evidenceChain(_account, lt, limit) { stats.reads++; const end = above(BigInt(lt)); return list.slice(Math.max(0, end - limit), end).reverse().map(copy); },
    async evidenceAfter(_account, lt, limit) { stats.reads++; const start = above(BigInt(lt)); return list.slice(start, start + limit).map(copy); },
    async retain() {},
  };
  return { store, list, stats };
}

async function main() {
  const count = Number(process.argv[2] ?? 100_000), receipts = Number(process.argv[3] ?? 100_000);
  assert(Number.isSafeInteger(count) && count >= 0 && Number.isSafeInteger(receipts) && receipts >= 0);
  let t = cpu(), wall = Date.now();
  const { f, rows, utime } = hubHistory(count), { store, list, stats } = memoryStore(rows);
  console.log(JSON.stringify({ step: 'synthetic history', hubRows: rows.length, original: rows.length - count, cpuSeconds: +(cpu() - t).toFixed(2), wallSeconds: (Date.now() - wall) / 1000 }));
  const headSeqno = list.at(-1)!.seqno, head: ChainHead = { workchain: -1, shard: '-9223372036854775808', seqno: headSeqno, rootHashHex: '0'.repeat(64), fileHashHex: '0'.repeat(64), utime };
  const source = new Proxy({}, { get: () => () => { throw Error('the bench reads no chain'); } }) as unknown as ChainSource;
  const current = boundaryState(f.hub, list.at(-1)!.evidence.afterShardAccountBoc, headSeqno);
  const key = `t3-receipts|${f.binding.hub}|${f.binding.hubCodeHash}|${f.binding.configHash}`, make = () => new CurrentT3ReceiptReplay(f.binding);

  // The walk back alone: what a restarted index reads before it can replay forward.
  let reader = createPhysicalEvidenceReader(source, store, head, { newTransactions: 64 });
  t = cpu(); wall = Date.now(); let walked = 0, from: AccountStateResponse = current.state;
  for (;;) {
    const page = await reader.history(f.hub, from, 1024); walked += page.rows.length;
    assert.deepEqual(page.gaps.filter(gap => gap.code !== 'archive_history_limit'), []);
    if (page.complete) break;
    from = { shardAccountBoc: page.rows.at(-1)!.evidence.beforeShardAccountBoc } as AccountStateResponse;
  }
  const walk = { rows: walked, cpuSeconds: +(cpu() - t).toFixed(2), wallSeconds: (Date.now() - wall) / 1000 };
  console.log(JSON.stringify({ step: 'walk back', ...walk, rowsPerCpuSecond: Math.round(walked / walk.cpuSeconds) }));

  // First answer after a restart: a fresh index walks back and replays every row forward.
  const index = createAccountReplayIndex();
  reader = createPhysicalEvidenceReader(source, store, head, { newTransactions: 64 }); stats.reads = 0;
  t = cpu(); wall = Date.now();
  const first = await index.at(key, f.hub, make, reader, current, replay => replay.settle(current));
  assert(first.replay, JSON.stringify(first.gaps));
  const restart = { rows: rows.length, cpuSeconds: +(cpu() - t).toFixed(2), wallSeconds: (Date.now() - wall) / 1000, storeReads: stats.reads };
  console.log(JSON.stringify({ step: 'first answer after restart', ...restart, rowsPerCpuSecond: Math.round(rows.length / restart.cpuSeconds) }));

  // Steady state: the kept replay extends by the last 1,000 rows only.
  const tail = Math.min(1000, count), cut = list.length - tail - 1, steadyIndex = createAccountReplayIndex(), partial = list.slice(0, cut + 1);
  const early = memoryStore(partial.map(row => row.evidence)), earlyCurrent = boundaryState(f.hub, list[cut].evidence.afterShardAccountBoc, list[cut].seqno);
  assert((await steadyIndex.at(key, f.hub, make, createPhysicalEvidenceReader(source, early.store, { ...head, seqno: list[cut].seqno }, { newTransactions: 64 }), earlyCurrent, replay => replay.settle(earlyCurrent))).replay);
  t = cpu(); wall = Date.now();
  const steady = await steadyIndex.at(key, f.hub, make, createPhysicalEvidenceReader(source, store, head, { newTransactions: 64 }), current, replay => replay.settle(current));
  assert(steady.replay, JSON.stringify(steady.gaps));
  const step = { rows: tail, cpuSeconds: +(cpu() - t).toFixed(3), wallSeconds: (Date.now() - wall) / 1000 };
  console.log(JSON.stringify({ step: 'kept replay extends', ...step, rowsPerCpuSecond: Math.round(tail / step.cpuSeconds) }));

  // Original hub rows with receipts, replayed whole: the per-row cost of receipt-bearing traffic.
  const original = f.hubRows.map((r: any) => r.raw), withLogs = original.filter((raw: any) => raw.outMessages.some((m: any) => t3ReceiptLog(m))).length;
  const last = f.hubRows.at(-1)!, originalCurrent = (await f.stateAt(f.hub, last.raw.lt, last.raw.hash))!;
  t = cpu(); const rounds = 20;
  for (let i = 0; i < rounds; i++) { const replay = make(); await replay.extend(original, f.stateAt, originalCurrent.seqno); replay.settle(originalCurrent); }
  const receiptRows = { rows: original.length * rounds, receiptRows: withLogs * rounds, cpuSeconds: +(cpu() - t).toFixed(3) };
  console.log(JSON.stringify({ step: 'original hub rows', ...receiptRows, rowsPerCpuSecond: Math.round(receiptRows.rows / receiptRows.cpuSeconds) }));

  // Memory per receipt: what the replay keeps for each logged receipt, inserted with logical-time keys a few million
  // apart as one hub's receipts are. First the sparse-tree nodes alone, then the record cell with its owner and
  // emitter entries.
  const replay = make() as any, logs = original.flatMap((raw: any) => raw.outMessages.map(t3ReceiptLog)).filter(Boolean) as { slot: number; cell: Cell }[];
  assert(logs.length, 'the capture logs receipts');
  const boc = logs.map(r => ({ slot: r.slot, boc: r.cell.toBoc() })), keys: bigint[] = [];
  for (let i = 0, k = 40_000_000_000_000n; i < receipts; i++) keys.push(k += 3_000_000n + BigInt(i % 7919));
  let before = heap(); t = cpu();
  for (let i = 0; i < receipts; i++) { const r = boc[i % boc.length]; replay.trees[r.slot].set(keys[i], logs[i % logs.length].cell); }
  const treeSeconds = cpu() - t, treeBytes = heap() - before;
  const nodes = replay.trees.reduce((sum: number, tree: SparseT3Tree) => sum + tree.nodes, 0);
  before = heap();
  for (let i = 0; i < receipts; i++) {
    const r = boc[i % boc.length], cell = Cell.fromBoc(r.boc)[0], k = keys[i];
    replay.records[r.slot].set(k, cell);
    const owner = `${r.slot}:0:${(i >> 1).toString(16).padStart(64, '0')}`;
    replay.owners.set(owner, (replay.owners.get(owner) ?? new Set()).add(k));
    replay.emitters.set(`${r.slot}:${k}`, [{ lt: (k + 1n).toString(), hash: hex(cell) }]);
  }
  const recordBytes = heap() - before;
  console.log(JSON.stringify({ step: 'receipt memory', receipts, treeNodes: nodes, treeNodesPerReceipt: receipts ? +(nodes / receipts).toFixed(1) : 0,
    bytesPerNode: nodes ? Math.round(treeBytes / nodes) : 0, bytesPerRecord: receipts ? Math.round(recordBytes / receipts) : 0,
    bytesPerReceipt: receipts ? Math.round((treeBytes + recordBytes) / receipts) : 0, estimatedBytes: replay.bytes, measuredBytes: treeBytes + recordBytes,
    treeInsertMicrosecondsPerReceipt: receipts ? Math.round(treeSeconds * 1e6 / receipts) : 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });

/** Measures the kept order factory replay at scale: the cost of the first order collection after a restart (walk back
 * over every retained factory row, then replay them forward) on a synthetic factory history, and the steady per-row
 * cost. The history is the original native factory history of an expired-order capture followed by `rows` synthetic
 * factory transactions that create no order: each links to the previous one, commits its own before and after
 * account cells and keeps the factory's data, so every per-row check of the replay runs on it. Rows are read from an
 * in-memory store that returns a fresh copy per read, as the database does; nothing is read from a chain. Synthetic
 * rows are not consensus and qualify nothing; they only time the replay.
 *
 *   tsx src/scripts/account-replay-scale-bench.ts <rows>
 */
import assert from 'node:assert/strict';
import type { AccountStateResponse, ChainHead, ChainSource } from '../data/dataSource';
import { createAccountReplayIndex } from '../runtime/accountReplayIndex';
import { OrderFactoryReplay } from '../runtime/orderChain';
import { boundaryState, createPhysicalEvidenceReader } from '../runtime/physicalEvidence';
import { MemoryReplayStore } from '../runtime/replayStore';
import { factoryHistory, memoryStore } from './support/orderFactoryHistory';

const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1e6; };

async function main() {
  const count = Number(process.argv[2] ?? 100_000);
  assert(Number.isSafeInteger(count) && count >= 0);
  let t = cpu(), wall = Date.now();
  const { f, rows, utime } = factoryHistory(count), { store, list, stats } = memoryStore(rows);
  console.log(JSON.stringify({ step: 'synthetic history', factoryRows: rows.length, original: rows.length - count, cpuSeconds: +(cpu() - t).toFixed(2), wallSeconds: (Date.now() - wall) / 1000 }));
  const headSeqno = list.at(-1)!.seqno, head: ChainHead = { workchain: -1, shard: '-9223372036854775808', seqno: headSeqno, rootHashHex: '0'.repeat(64), fileHashHex: '0'.repeat(64), utime };
  const source = new Proxy({}, { get: () => () => { throw Error('the bench reads no chain'); } }) as unknown as ChainSource;
  const current = boundaryState(f.factory, list.at(-1)!.evidence.afterShardAccountBoc, headSeqno);
  const key = `orders|${f.release.factory}|${f.release.factoryCodeHash}|${f.release.orderCodeHash}`, make = () => new OrderFactoryReplay(f.release);

  // The walk back alone: what a restarted index reads before it can replay forward.
  let reader = createPhysicalEvidenceReader(source, store, head, { newTransactions: 64 });
  t = cpu(); wall = Date.now(); let walked = 0, from: AccountStateResponse = current.state;
  for (;;) {
    const page = await reader.history(f.factory, from, 1024); walked += page.rows.length;
    assert.deepEqual(page.gaps.filter(gap => gap.code !== 'archive_history_limit'), []);
    if (page.complete) break;
    from = { shardAccountBoc: page.rows.at(-1)!.evidence.beforeShardAccountBoc } as AccountStateResponse;
  }
  const walk = { rows: walked, cpuSeconds: +(cpu() - t).toFixed(2), wallSeconds: (Date.now() - wall) / 1000 };
  console.log(JSON.stringify({ step: 'walk back', ...walk, rowsPerCpuSecond: Math.round(walked / walk.cpuSeconds) }));

  // First answer after a restart: a fresh index walks back and replays every row forward.
  const derived = new MemoryReplayStore(), index = createAccountReplayIndex(derived);
  reader = createPhysicalEvidenceReader(source, store, head, { newTransactions: 64 }); stats.reads = 0;
  t = cpu(); wall = Date.now();
  const first = await index.at(key, f.factory, make, reader, current, () => {});
  assert(first.replay, JSON.stringify(first.gaps));
  const restart = { rows: rows.length, cpuSeconds: +(cpu() - t).toFixed(2), wallSeconds: (Date.now() - wall) / 1000, storeReads: stats.reads };
  console.log(JSON.stringify({ step: 'one-time migration', ...restart, rowsPerCpuSecond: Math.round(rows.length / restart.cpuSeconds) }));

  const reopened = createAccountReplayIndex(derived); stats.reads = 0;
  t = cpu(); wall = Date.now();
  assert((await reopened.at(key, f.factory, make, reader, current, () => {})).replay);
  console.log(JSON.stringify({ step: 'first replay after reopening', cpuSeconds: cpu() - t, wallSeconds: (Date.now() - wall) / 1000, historyReads: stats.reads }));

  // Steady state: the kept replay extends by the last 1,000 rows only.
  const tail = Math.min(1000, count), cut = list.length - tail - 1, steadyIndex = createAccountReplayIndex(), partial = list.slice(0, cut + 1);
  const early = memoryStore(partial.map(row => row.evidence)), earlyCurrent = boundaryState(f.factory, list[cut].evidence.afterShardAccountBoc, list[cut].seqno);
  assert((await steadyIndex.at(key, f.factory, make, createPhysicalEvidenceReader(source, early.store, { ...head, seqno: list[cut].seqno }, { newTransactions: 64 }), earlyCurrent, () => {})).replay);
  t = cpu(); wall = Date.now();
  const steady = await steadyIndex.at(key, f.factory, make, createPhysicalEvidenceReader(source, store, head, { newTransactions: 64 }), current, () => {});
  assert(steady.replay, JSON.stringify(steady.gaps));
  const step = { rows: tail, cpuSeconds: +(cpu() - t).toFixed(3), wallSeconds: (Date.now() - wall) / 1000 };
  console.log(JSON.stringify({ step: 'kept replay extends', ...step, rowsPerCpuSecond: Math.round(tail / step.cpuSeconds) }));
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });

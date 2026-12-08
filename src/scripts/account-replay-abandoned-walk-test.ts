import assert from 'node:assert/strict';
import type { ChainSource } from '../data/dataSource';
import { CurrentT3ReceiptReplay } from '../ledger/currentT3Receipts';
import { ACCOUNT_REPLAY_VERSION, createAccountReplayIndex } from '../runtime/accountReplayIndex';
import { boundaryState, createPhysicalEvidenceReader } from '../runtime/physicalEvidence';
import { MemoryReplayStore, type ReplayStore } from '../runtime/replayStore';
import { hubHistory, memoryStore } from './account-replay-scale-bench';

export async function abandonedWalk() {
  const { f, rows, utime } = hubHistory(100), { list, store } = memoryStore(rows), db = new MemoryReplayStore();
  const stop = new AbortController();
  const cut: ReplayStore = { sourceRevision: a => db.sourceRevision(a), transaction: async (s, a, v, fn) => {
    let staged = false;
    const result = await db.transaction(s, a, v, tx => fn({ ...tx, write: async changes => {
      await tx.write(changes);
      staged ||= changes.has('walk');
    } }));
    if (staged) stop.abort(Error('cut after first backward page'));
    return result;
  } };
  const key = 'abandoned';
  const read = (db: ReplayStore, index: number, signal?: AbortSignal) => {
    const row = list[index];
    const head = { workchain: -1, shard: '-9223372036854775808', seqno: row.seqno, utime, rootHashHex: '0'.repeat(64), fileHashHex: '1'.repeat(64) };
    const state = boundaryState(f.hub, row.evidence.afterShardAccountBoc, row.seqno);
    return createAccountReplayIndex(db).at(key, f.hub, () => new CurrentT3ReceiptReplay(f.binding),
      createPhysicalEvidenceReader({} as ChainSource, store, head, { newTransactions: 0, signal }), state, r => r.settle(state), signal);
  };
  await assert.rejects(read(cut, list.length - 1, stop.signal), /cut after first backward page/);
  assert((await read(db, list.length - 5)).replay, 'another pinned head can supersede a partial walk');
  const entries = () => db.transaction(key, f.hub, ACCOUNT_REPLAY_VERSION, tx => tx.scan('segment/', null, 64));
  assert.equal((await entries()).length, 0, 'the earlier abandoned tip left segment rows behind');
  assert((await read(db, list.length - 1)).replay, 'the original target still extends correctly later');
  assert.equal((await entries()).length, 0);
}
if (require.main === module) abandonedWalk().catch(error => { console.error(error); process.exitCode = 1; });

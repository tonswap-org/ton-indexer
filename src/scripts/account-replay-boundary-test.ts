import assert from 'node:assert/strict';
import type { ChainSource } from '../data/dataSource';
import { CurrentT3ReceiptReplay } from '../ledger/currentT3Receipts';
import { createAccountReplayIndex } from '../runtime/accountReplayIndex';
import { boundaryState, createPhysicalEvidenceReader } from '../runtime/physicalEvidence';
import type { ReplayStore } from '../runtime/replayStore';
import { hubHistory, memoryStore } from './account-replay-scale-bench';
import { embeddedReplayDatabase, retainedInPostgres, replaceOriginal, replayNamespace } from './support/replayStoreBackends';

export async function persistentBoundaryMismatch() {
  const database = await embeddedReplayDatabase();
  try {
    const ns = replayNamespace(), { f, rows, utime } = hubHistory(4), memory = memoryStore(rows);
    const physical = retainedInPostgres(memory.store, database.pool, ns);
    const last = memory.list.at(-1)!;
    const head = { workchain: -1, shard: '-9223372036854775808', seqno: last.seqno, utime,
      rootHashHex: '0'.repeat(64), fileHashHex: '1'.repeat(64) };
    const current = boundaryState(f.hub, last.evidence.afterShardAccountBoc, head.seqno);
    let corrupt = true;
    // The derived shard commitment is unreadable after each restart, including after a rebuild.
    const underlying = physical.replayStore;
    const store: ReplayStore = { sourceRevision: a => underlying.sourceRevision(a),
      transaction: (scope, account, version, fn) => underlying.transaction(scope, account, version, tx => fn({
        ...tx, get: async keys => {
          const values = await tx.get(keys);
          if (corrupt && values.has('shard')) values.set('shard', Buffer.from('bad boundary'));
          return values;
        },
      })),
    };
    const read = () => createAccountReplayIndex(store).at('boundary-test', f.hub, () => new CurrentT3ReceiptReplay(f.binding),
      createPhysicalEvidenceReader({} as ChainSource, physical, head, { newTransactions: 0 }), current, replay => replay.settle(current));
    const attempts = [];
    for (let i = 0; i < 4; i++) {
      const before = memory.stats.reads;
      const answer = await read();
      attempts.push({ code: answer.gaps?.[0]?.code, reads: memory.stats.reads - before });
    }
    console.log('Repeated boundary mismatch across fresh indexes', attempts);
    assert.deepEqual(attempts.map(a => a.code), ['replay_reseed_pending', 'replay_reseed_blocked', 'replay_reseed_blocked', 'replay_reseed_blocked']);
    assert(attempts[0].reads > 0 && attempts[1].reads > 0);
    assert(attempts.slice(2).every(a => a.reads === 0));
    corrupt = false;
    await replaceOriginal(database.pool, ns, f.hub);
    assert((await read()).replay, 'corrected original evidence starts an independent replay');
    for (let incident = 0; incident < 2; incident++) {
      corrupt = true;
      assert.equal((await read()).gaps?.[0]?.code, 'replay_reseed_pending', 'a later independent mismatch can be repaired');
      corrupt = false;
      assert((await read()).replay, 'a successful repair reaches the originally requested head');
    }
  } finally { await database.close(); }
}
if (require.main === module) persistentBoundaryMismatch().catch(error => { console.error(error); process.exitCode = 1; });

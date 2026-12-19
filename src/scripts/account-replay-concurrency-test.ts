import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { ChainHead, ChainSource } from '../data/dataSource';
import { ACCOUNT_REPLAY_LIMITS, ACCOUNT_REPLAY_VERSION, createAccountReplayIndex } from '../runtime/accountReplayIndex';
import { MemoryReplayStore, type ReplayStore } from '../runtime/replayStore';
import { OrderFactoryReplay } from '../runtime/orderChain';
import { boundaryState, createPhysicalEvidenceReader, type PhysicalEvidenceStore } from '../runtime/physicalEvidence';
import { factoryHistory, memoryStore } from './support/orderFactoryHistory';
import { replayBackendFromEnv } from './support/replayStoreBackends';

function latch() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release };
}
async function main() {
  const backend = await replayBackendFromEnv();
  try { await scenarios(backend); } finally { await backend?.close(); }
  console.log('replay store', backend?.mode ?? 'memory');
}
async function scenarios(backend: Awaited<ReturnType<typeof replayBackendFromEnv>>) {
  const durable = () => backend ? backend.store() : new MemoryReplayStore();
  const { f, rows, utime } = factoryHistory(50), { store, list, stats } = memoryStore(rows);
  const source = new Proxy({}, { get: () => () => { throw Error('Unexpected chain access'); } }) as unknown as ChainSource;
  const at = (i: number, physical = store, signal?: AbortSignal) => {
    const row = list[i], head: ChainHead = { workchain: -1, seqno: row.seqno, utime, shard: '-9223372036854775808', rootHashHex: '0'.repeat(64), fileHashHex: '1'.repeat(64) };
    return [createPhysicalEvidenceReader(source, physical, head, { newTransactions: 0, signal }), boundaryState(f.factory, row.evidence.afterShardAccountBoc, row.seqno)] as const;
  };
  const key = 'test/' + f.factory, make = () => new OrderFactoryReplay(f.release);
  // The factory's recorded order creations (all original; the synthetic suffix creates none), the same between
  // these two authenticated heads.
  const expected = '2a5856ae96246a11b5b44276b5a0c7422bddd1ca5b88d71980c253c3f0aff0fb';
  const early = rows.length - 17, latest = rows.length - 1;
  const run = async (db: ReplayStore, i: number, pause?: () => Promise<void>,
    source?: { physical?: PhysicalEvidenceStore; signal?: AbortSignal }) => {
    const physical = source?.physical ?? store;
    const [reader, current] = at(i, backend ? backend.physical(db, physical) : physical, source?.signal);
    return createAccountReplayIndex(db).at(key, f.factory, make, reader, current, async replay => {
      if (pause) await pause();
      const { recorded, overflow, fromLt } = await replay.selection(32);
      assert(recorded.length > 0);
      return createHash('sha256').update(JSON.stringify({ recorded, overflow, fromLt })).digest('hex');
    }, source?.signal);
  };
  const db = durable(), cold = await Promise.all([run(db, early), run(db, early)]);
  assert.deepEqual(cold.map(v => v.replay), [expected, expected]);
  const entered = latch(), resume = latch();
  const earlier = run(db, early, async () => { entered.release(); await resume.promise; });
  await entered.promise;
  const newer = run(db, latest); resume.release();
  assert.equal((await earlier).replay, expected); assert.equal((await newer).replay, expected);
  assert.deepEqual((await run(db, early)).gaps, [{ code: 'replay_ahead_of_head', account: f.factory }]);
  stats.reads = 0; assert.equal((await run(db, latest)).replay, expected); assert.equal(stats.reads, 0);
  let injected = false;
  const crash: ReplayStore = { sourceRevision: a => db.sourceRevision(a), transaction: (s, a, v, fn) => db.transaction(s, a, v, tx => fn({
    ...tx, advance: async cursor => { if (!injected) { injected = true; throw Error('before cursor advance'); } await tx.advance(cursor); },
  })) };
  backend?.alias(crash, db);
  if (backend) await backend.replace(db, f.factory); else (db as MemoryReplayStore).invalidate(f.factory);
  assert((await run(crash, latest)).gaps?.length); assert(injected);
  assert.equal((await run(db, latest)).replay, expected);

  // Stop immediately after the first backward page commits, before any decoder
  // state exists. A new worker must finish that exact target, then extend it.
  const staging = durable(), aborted = new AbortController();
  const interrupt: ReplayStore = { sourceRevision: a => staging.sourceRevision(a), transaction: async (s, a, v, fn) => {
    let staged = false;
    const result = await staging.transaction(s, a, v, tx => fn({ ...tx, write: async changes => {
      await tx.write(changes); staged ||= !!changes.get('walk');
    } }));
    if (staged) aborted.abort(Error('stopped after backward page'));
    return result;
  } };
  backend?.alias(interrupt, staging);
  await assert.rejects(run(interrupt, early, undefined, { signal: aborted.signal }), /stopped after backward page/);
  await staging.transaction(key, f.factory, ACCOUNT_REPLAY_VERSION, async tx => {
    const state = await tx.get(['walk', 'checkpoint']);
    assert.equal(tx.cursor, null); assert(state.get('walk')); assert(!state.has('checkpoint'));
  });
  const starts: string[] = [];
  const watched: PhysicalEvidenceStore = { ...store, evidenceChain: async (...args) => {
    starts.push(args[1]); return store.evidenceChain!(...args);
  } };
  assert.equal((await run(staging, latest, undefined, { physical: watched })).replay, expected);
  assert.equal(starts[0], list[early - ACCOUNT_REPLAY_LIMITS.walk].lt);
  stats.reads = 0; assert.equal((await run(staging, latest)).replay, expected); assert.equal(stats.reads, 0);

  const compareGap = async (physical: PhysicalEvidenceStore, current: ReturnType<typeof at>[1], gaps: unknown[]) => {
    const db = durable(), b = await createAccountReplayIndex(db).at(key, f.factory, make, at(latest, backend ? backend.physical(db, physical) : physical)[0], current, () => {});
    assert.equal(JSON.stringify(b), JSON.stringify({ gaps }));
  };
  const zero = boundaryState(f.factory, list[0].evidence.beforeShardAccountBoc, list[0].seqno);
  await compareGap(store, zero, [{ code: 'replay_history_unavailable', account: f.factory }]);
  const bad = list[latest - ACCOUNT_REPLAY_LIMITS.walk], badSeqno = list[latest].seqno;
  for (const missing of [false, true]) {
    const physical: PhysicalEvidenceStore = { ...store, evidenceChain: async (...args) => (await store.evidenceChain!(...args)).flatMap(r =>
      r.lt !== bad.lt ? [r] : missing ? [] : [{ ...r, seqno: badSeqno }]), evidenceBoundary: async (...args) =>
      args[1] === bad.lt ? (missing ? null : { ...bad, seqno: badSeqno }) : store.evidenceBoundary(...args) };
    await compareGap(physical, at(latest)[1], [{ code: missing ? 'archive_work_limit' : 'archive_evidence_unavailable', account: f.factory, lt: bad.lt },
      { code: 'replay_history_incomplete', account: f.factory }]);
  }
  console.log('Recorded order creations, overlapping workers, zero-history restart, revision/rollback, interrupted backward staging at an advancing head, empty history and partial gap bytes matched the recorded selection and gaps.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

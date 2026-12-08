import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Cell } from '@ton/core';
import { CurrentT3ReceiptReplay } from '../ledger/currentT3Receipts';
import type { ChainHead, ChainSource } from '../data/dataSource';
import { ACCOUNT_REPLAY_LIMITS, ACCOUNT_REPLAY_VERSION, createAccountReplayIndex } from '../runtime/accountReplayIndex';
import { MemoryReplayStore, type ReplayStore } from '../runtime/replayStore';
import { boundaryState, createPhysicalEvidenceReader, type PhysicalEvidenceStore } from '../runtime/physicalEvidence';
import { hubHistory, memoryStore } from './account-replay-scale-bench';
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
  const { f, rows, utime } = hubHistory(50), { store, list, stats } = memoryStore(rows);
  const source = new Proxy({}, { get: () => () => { throw Error('Unexpected chain access'); } }) as unknown as ChainSource;
  const at = (i: number, physical = store, signal?: AbortSignal) => {
    const row = list[i], head: ChainHead = { workchain: -1, seqno: row.seqno, utime, shard: '-9223372036854775808', rootHashHex: '0'.repeat(64), fileHashHex: '1'.repeat(64) };
    return [createPhysicalEvidenceReader(source, physical, head, { newTransactions: 0, signal }), boundaryState(f.hub, row.evidence.afterShardAccountBoc, row.seqno)] as const;
  };
  const key = 'test/' + f.hub, make = () => new CurrentT3ReceiptReplay(f.binding);
  // Original receipt selections and the digest of their full witnesses and emitting transaction pointers.
  // The synthetic suffix changes neither set between these two authenticated heads.
  const owner = '0:43a8e6c4c9cf0a60eb8708a9b47af04da74849f5d7aba7c79221d85832321e31';
  const selectors = [
    { slot: 0, query: '7', amount: '75000000000', intent: 'te6cckEBAQEAKAAAS1QzUE0IAIdRzYmTnhTB1w4RU2j14JtOkJPrr1dPjyRDsLBkZDxjovtf6g==' },
    { slot: 0, query: '7', amount: '2000000', intent: 'te6cckEBAQEAKAAAS1QzTU4IAIdRzYmTnhTB1w4RU2j14JtOkJPrr1dPjyRDsLBkZDxjSZ+c3Q==' },
    { slot: 1, query: '7', amount: '75000000000', intent: 'te6cckEBAQEAKAAAS1QzUE0IAIdRzYmTnhTB1w4RU2j14JtOkJPrr1dPjyRDsLBkZDxjovtf6g==' },
    { slot: 2, query: '7', amount: '1000000', intent: 'te6cckEBAQEAKAAAS1QzTU4IAIdRzYmTnhTB1w4RU2j14JtOkJPrr1dPjyRDsLBkZDxjSZ+c3Q==' },
    { slot: 3, query: '91', amount: '1000000000', intent: 'te6cckEBAQEAKQAATVQzUkQAgAh1HNiZOeFMHXDhFTaPXgm06Qk+uvV0+PJEOwsGRkPGMAkxzr8=' },
  ].map(s => ({ ...s, intent: Cell.fromBase64(s.intent) }));
  const expected = '025c96fa7dc6b28ab712b3bdb6a42f6e9d157e432e7baafb84aac68f7417153e';
  const early = rows.length - 17, latest = rows.length - 1;
  const run = async (db: ReplayStore, i: number, pause?: () => Promise<void>,
    source?: { physical?: PhysicalEvidenceStore; signal?: AbortSignal }) => {
    const physical = source?.physical ?? store;
    const [reader, current] = at(i, backend ? backend.physical(db, physical) : physical, source?.signal);
    return createAccountReplayIndex(db).at(key, f.hub, make, reader, current, async replay => {
      replay.settle(current); if (pause) await pause();
      const values = [];
      for (const s of selectors) {
        const candidates = await replay.selected(s.slot, owner, s.query, s.amount, s.intent, 33);
        const emitters = [];
        for (const c of candidates) emitters.push((await replay.firstEmitters(s.slot, BigInt(c.key))).selected);
        values.push({ candidates, emitters });
      }
      return createHash('sha256').update(JSON.stringify(values)).digest('hex');
    }, source?.signal);
  };
  const db = durable(), cold = await Promise.all([run(db, early), run(db, early)]);
  assert.deepEqual(cold.map(v => v.replay), [expected, expected]);
  const entered = latch(), resume = latch();
  const earlier = run(db, early, async () => { entered.release(); await resume.promise; });
  await entered.promise;
  const newer = run(db, latest); resume.release();
  assert.equal((await earlier).replay, expected); assert.equal((await newer).replay, expected);
  assert.deepEqual((await run(db, early)).gaps, [{ code: 'replay_ahead_of_head', account: f.hub }]);
  stats.reads = 0; assert.equal((await run(db, latest)).replay, expected); assert.equal(stats.reads, 0);
  let injected = false;
  const crash: ReplayStore = { sourceRevision: a => db.sourceRevision(a), transaction: (s, a, v, fn) => db.transaction(s, a, v, tx => fn({
    ...tx, advance: async cursor => { if (!injected) { injected = true; throw Error('before cursor advance'); } await tx.advance(cursor); },
  })) };
  backend?.alias(crash, db);
  if (backend) await backend.replace(db, f.hub); else (db as MemoryReplayStore).invalidate(f.hub);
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
  await staging.transaction(key, f.hub, ACCOUNT_REPLAY_VERSION, async tx => {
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
    const db = durable(), b = await createAccountReplayIndex(db).at(key, f.hub, make, at(latest, backend ? backend.physical(db, physical) : physical)[0], current, () => {});
    assert.equal(JSON.stringify(b), JSON.stringify({ gaps }));
  };
  const zero = boundaryState(f.hub, list[0].evidence.beforeShardAccountBoc, list[0].seqno);
  await compareGap(store, zero, [{ code: 'replay_history_unavailable', account: f.hub }]);
  const bad = list[latest - ACCOUNT_REPLAY_LIMITS.walk], badSeqno = list[latest].seqno;
  for (const missing of [false, true]) {
    const physical: PhysicalEvidenceStore = { ...store, evidenceChain: async (...args) => (await store.evidenceChain!(...args)).flatMap(r =>
      r.lt !== bad.lt ? [r] : missing ? [] : [{ ...r, seqno: badSeqno }]), evidenceBoundary: async (...args) =>
      args[1] === bad.lt ? (missing ? null : { ...bad, seqno: badSeqno }) : store.evidenceBoundary(...args) };
    await compareGap(physical, at(latest)[1], [{ code: missing ? 'archive_work_limit' : 'archive_evidence_unavailable', account: f.hub, lt: bad.lt },
      { code: 'replay_history_incomplete', account: f.hub }]);
  }
  console.log('Published witnesses, overlapping workers, zero-history restart, revision/rollback, interrupted backward staging at an advancing head, empty history and partial gap bytes matched the recorded witnesses and gaps.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

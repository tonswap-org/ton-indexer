import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Cell } from '@ton/core';
import { CurrentT3ReceiptReplay } from '../ledger/currentT3Receipts';
import { t3Receipt } from '../ledger/currentT3Wire';
import type { ChainHead, ChainSource } from '../data/dataSource';
import { ACCOUNT_REPLAY_LIMITS, ACCOUNT_REPLAY_VERSION, createAccountReplayIndex } from '../runtime/accountReplayIndex';
import { MemoryReplayStore, type ReplayStore } from '../runtime/replayStore';
import { boundaryState, createPhysicalEvidenceReader, type PhysicalEvidenceStore } from '../runtime/physicalEvidence';
import { hubHistory, memoryStore } from './account-replay-scale-bench';
import { replayBackendFromEnv } from './support/replayStoreBackends';

const reference = resolve(process.argv[2] ?? '.local/replay/base', 'src');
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
  const old = require(resolve(reference, 'runtime/accountReplayIndex')).createAccountReplayIndex();
  const original = () => new (require(resolve(reference, 'ledger/currentT3Receipts')).CurrentT3ReceiptReplay)(f.binding);
  const early = rows.length - 17, latest = rows.length - 1;
  const expected = async (i: number) => {
    const [reader, current] = at(i), result = await old.at(key, f.hub, original, reader, current, (replay: any) => replay.settle(current));
    assert(result.replay, JSON.stringify(result.gaps));
    const selections = new Map<string, { slot: number; owner: string; query: string; amount: string; intent: Cell }>();
    for (let slot = 0; slot < 4; slot++) for (const c of result.replay.candidates(slot)) {
      const rec = t3Receipt(slot, Cell.fromBase64(c.recordBoc));
      const item = rec.kind === 'credit' ? rec.credit : rec.attempt;
      const intent = rec.kind === 'credit' ? rec.credit.intent : rec.attempt.customPayload; if (!intent) continue;
      selections.set([slot, item.owner, item.queryId, item.amount, intent.hash()].join('/'), { slot, owner: item.owner, query: String(item.queryId), amount: String(item.amount), intent });
    }
    assert(selections.size);
    const selectors = [...selections.values()], values = selectors.map(s => {
      const candidates = result.replay.candidates(s.slot, s.owner, (cell: Cell) => {
        const r = t3Receipt(s.slot, cell), a = r.kind === 'credit' ? r.credit : r.attempt;
        return String(a.queryId) === s.query && String(a.amount) === s.amount && (r.kind === 'credit' ? r.credit.intent : r.attempt.customPayload)?.equals(s.intent);
      });
      return { candidates, emitters: candidates.map((c: any) => result.replay.emitted(s.slot, BigInt(c.key))) };
    });
    return { selectors, json: JSON.stringify(values) };
  };
  const first = await expected(early), last = await expected(latest);
  const [oldReader, oldHead] = at(early), stale = await old.at(key, f.hub, original, oldReader, oldHead, () => undefined);
  const run = async (db: ReplayStore, i: number, baseline: typeof first, pause?: () => Promise<void>,
    source?: { physical?: PhysicalEvidenceStore; signal?: AbortSignal }) => {
    const physical = source?.physical ?? store;
    const [reader, current] = at(i, backend ? backend.physical(db, physical) : physical, source?.signal);
    return createAccountReplayIndex(db).at(key, f.hub, make, reader, current, async replay => {
      replay.settle(current); if (pause) await pause();
      const values = [];
      for (const s of baseline.selectors) {
        const candidates = await replay.selected(s.slot, s.owner, s.query, s.amount, s.intent, 33);
        const emitters = [];
        for (const c of candidates) emitters.push((await replay.firstEmitters(s.slot, BigInt(c.key))).selected);
        values.push({ candidates, emitters });
      }
      return JSON.stringify(values);
    }, source?.signal);
  };
  const db = durable(), cold = await Promise.all([run(db, early, first), run(db, early, first)]);
  assert.deepEqual(cold.map(v => v.replay), [first.json, first.json]);
  const entered = latch(), resume = latch();
  const earlier = run(db, early, first, async () => { entered.release(); await resume.promise; });
  await entered.promise;
  const newer = run(db, latest, last); resume.release();
  assert.equal((await earlier).replay, first.json); assert.equal((await newer).replay, last.json);
  assert.deepEqual((await run(db, early, first)).gaps, stale.gaps);
  stats.reads = 0; assert.equal((await run(db, latest, last)).replay, last.json); assert.equal(stats.reads, 0);
  let injected = false;
  const crash: ReplayStore = { sourceRevision: a => db.sourceRevision(a), transaction: (s, a, v, fn) => db.transaction(s, a, v, tx => fn({
    ...tx, advance: async cursor => { if (!injected) { injected = true; throw Error('before cursor advance'); } await tx.advance(cursor); },
  })) };
  backend?.alias(crash, db);
  if (backend) await backend.replace(db, f.hub); else (db as MemoryReplayStore).invalidate(f.hub);
  assert((await run(crash, latest, last)).gaps?.length); assert(injected);
  assert.equal((await run(db, latest, last)).replay, last.json);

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
  await assert.rejects(run(interrupt, early, first, undefined, { signal: aborted.signal }), /stopped after backward page/);
  await staging.transaction(key, f.hub, ACCOUNT_REPLAY_VERSION, async tx => {
    const state = await tx.get(['walk', 'checkpoint']);
    assert.equal(tx.cursor, null); assert(state.get('walk')); assert(!state.has('checkpoint'));
  });
  const starts: string[] = [];
  const watched: PhysicalEvidenceStore = { ...store, evidenceChain: async (...args) => {
    starts.push(args[1]); return store.evidenceChain!(...args);
  } };
  assert.equal((await run(staging, latest, last, undefined, { physical: watched })).replay, last.json);
  assert.equal(starts[0], list[early - ACCOUNT_REPLAY_LIMITS.walk].lt);
  stats.reads = 0; assert.equal((await run(staging, latest, last)).replay, last.json); assert.equal(stats.reads, 0);

  const compareGap = async (physical: PhysicalEvidenceStore, current: ReturnType<typeof at>[1], gaps: unknown[]) => {
    const base = require(resolve(reference, 'runtime/accountReplayIndex')).createAccountReplayIndex();
    const a = await base.at(key, f.hub, original, at(latest, physical)[0], current, () => {});
    const db = durable(), b = await createAccountReplayIndex(db).at(key, f.hub, make, at(latest, backend ? backend.physical(db, physical) : physical)[0], current, () => {});
    assert.deepEqual(a.gaps, gaps); assert.equal(JSON.stringify(b), JSON.stringify(a));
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
  console.log('Published witnesses, overlapping workers, zero-history restart, revision/rollback, interrupted backward staging at an advancing head, empty history and partial gap bytes matched 01e900b.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

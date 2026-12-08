/** Real mint collector on the benchmark's linked rows. A gate at the original
 * wallet lookup lets a later head commit while the older response is in flight.
 * The test fails if that request never reaches the gate, or if the process
 * would end with the race still pending (Node exits 0 on an unsettled await). */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { atReplayTime, realTimeReplayPool, withReplayClock } from './account-replay-clock';
import type { ChainSource } from '../data/dataSource';
import { verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { boundaryState, type PhysicalEvidenceStore } from '../runtime/physicalEvidence';
import { createAccountReplayIndex, shareAccountReplays } from '../runtime/accountReplayIndex';
import { collectT3OperationEvidence as current } from '../runtime/t3OperationEvidence';
import { MemoryReplayStore } from '../runtime/replayStore';
import { t3OperationFixture } from './current-t3-operation-evidence-test';
import { hubHistory } from './account-replay-scale-bench';
import { replayBackendFromEnv } from './support/replayStoreBackends';

function latch() {
  let release!: () => void;
  return { promise: new Promise<void>(resolve => { release = resolve; }), release };
}
let finished = false;
process.on('exit', () => {
  if (!finished && !process.exitCode) { console.error('Route race ended with its requests still pending'); process.exitCode = 1; }
});
async function main() {
  const backend = await replayBackendFromEnv();
  if (backend) backend.database.pool = realTimeReplayPool(backend.database.pool);
  try { await races(backend); } finally { await backend?.close(); }
  console.log('replay store', backend?.mode ?? 'memory');
  finished = true;
}
async function races(backend: Awaited<ReturnType<typeof replayBackendFromEnv>>) {
  const f = t3OperationFixture(), request = f.makeRequest('mint'), chain = hubHistory(12), from = chain.rows.length - 8, latest = chain.rows.length;
  const original = chain.rows.length - 12;
  type Row = { lt: string; hash: string; evidence: OrderTransactionEvidence; seqno: number };
  const buckets = new Map<string, Row[]>(), insert = (evidence: OrderTransactionEvidence, seqno: number) => {
    const row = verifyOrderTransaction(evidence), list = buckets.get(evidence.account) ?? [];
    list.push({ evidence, lt: String(row.tx.lt), hash: row.hash, seqno }); buckets.set(evidence.account, list);
  };
  for (const row of f.rows) if (row.evidence.account !== f.hub) insert(row.evidence, 1);
  for (const list of buckets.values()) list.sort((a,b) => BigInt(a.lt) < BigInt(b.lt) ? -1 : 1);
  let visible = 0;
  const publish = (size: number) => { while (visible < size) { insert(chain.rows[visible], Math.max(1, visible - original + 2)); visible++; } };
  const source = (size: number): ChainSource => {
    const row = chain.rows[size - 1], seqno = Math.max(1, size - original + 1);
    const head = { ...f.head, seqno, utime: f.unixTime + size - original }, hub = boundaryState(f.hub, row.afterShardAccountBoc, seqno).state;
    return { ...f.source, head: async () => head, getAccountState: (account, options) => account === f.hub ?
      Promise.resolve({ ...hub, anchor: { shardBlock: { ...head, workchain: 0 }, genUtime: head.utime } }) :
      f.source.getAccountState(account, { ...options, at: f.head }),
      runGetMethod: (account, method, args, options) => f.source.runGetMethod(account, method, args, { ...options, at: f.head }) };
  };
  const srcWallet = request.request.kind !== 'redeem' && request.request.sourceWallet;
  // Pause the source-wallet lookup while another worker advances the shared replay.
  const storeFor = (gate?: () => Promise<void>): PhysicalEvidenceStore => ({
    evidenceBoundary: async (a, lt, hash) => {
      if (a === srcWallet && gate) await gate();
      return (buckets.get(a) ?? []).find(r => r.lt === lt && r.hash === hash) ?? null;
    },
    retain: async () => { throw Error('Unexpected missing physical row'); },
    evidenceAfter: async (a, lt, n) => (buckets.get(a) ?? []).filter(r => BigInt(r.lt) > BigInt(lt)).slice(0,n),
    evidenceChain: async (a, lt, n) => {
      if (a === srcWallet && gate) await gate();
      return (buckets.get(a) ?? []).filter(r => BigInt(r.lt) <= BigInt(lt)).reverse().slice(0,n);
    },
  });
  const early = 'e9d29daf375417caaea7e0bc315feb88eeb7d4f7dbac32dd1d70ad100c3e0669';
  const last = 'e9e8274986214c78bd99ad8febdc2c7c7e13320d77399deb8f7b22ac574122e3';
  const behind = 'fc46823b63f08d140f4f6b0c2ce8fca748fd2f7ffd042b4731db0e038253adb7';
  // ACCOUNT_REPLAY_DUMP=<directory> writes each full answer there as <name>.json and lists every answer that differs
  // from its recorded digest before failing (as the differential does), so a re-record can be checked field by field.
  const dump = process.env.ACCOUNT_REPLAY_DUMP, mismatched: string[] = [];
  const matches = (actual: string, recorded: string, name: string) => {
    if (dump && actual !== recorded) { mismatched.push(name); return; }
    assert.equal(actual, recorded, name);
  };
  const collect = async (name: string, size: number, store: PhysicalEvidenceStore) => {
    const bytes = JSON.stringify(await atReplayTime(f.unixTime + 12, () => current(f.manifest, source(size), store, request)));
    if (dump) writeFileSync(join(dump, `${name}.json`), bytes);
    return createHash('sha256').update(bytes).digest('hex');
  };
  publish(from);
  const db = backend ? backend.store() : new MemoryReplayStore();
  // Each worker has its own index (its own process); they share only the store.
  const worker = (physical: PhysicalEvidenceStore) => {
    const store = backend ? backend.physical(db, physical) : physical;
    shareAccountReplays(store, createAccountReplayIndex(db)); return store;
  };
  const a = worker(storeFor()), b = worker(storeFor());
  const races = await Promise.all([collect('early-a', from, a), collect('early-b', from, b)]);
  races.forEach((result, i) => matches(result, early, `early answer on cold worker ${i}`));
  const reached = latch(), resume = latch(), slow = worker(storeFor(async () => { reached.release(); await resume.promise; }));
  const inFlight = collect('early-in-flight', from, slow);
  const first = await Promise.race([reached.promise.then(() => 'gate'), inFlight.then(() => 'answered', () => 'failed')]);
  assert.equal(first, 'gate', 'the earlier request is held at its source-wallet lookup');
  publish(latest);
  try { matches(await collect('last', latest, b), last, 'later answer'); } finally { resume.release(); }
  matches(await inFlight, early, 'earlier answer held during the append');
  matches(await collect('behind', from, a), behind, 'answer on the superseded head');
  assert.deepEqual(mismatched, [], `answers that differ from their recorded digest (dumped to ${dump})`);
  console.log('Full mint JSON matched the recorded answers on both cold workers, at the earlier and later heads, after appending during the earlier request, and on an already superseded head.');
}
withReplayClock(main).catch(error => { console.error(error); process.exitCode = 1; });

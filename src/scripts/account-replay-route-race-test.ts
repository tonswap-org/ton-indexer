/** Real mint collector on the benchmark's linked rows. A gate at the original
 * wallet lookup lets a later head commit while the older response is in flight.
 * The test fails if that request never reaches the gate, or if the process
 * would end with the race still pending (Node exits 0 on an unsettled await). */
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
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
  // The current collector looks up the exact source-wallet transaction the request
  // names (evidenceBoundary); 01e900b walked the wallet's chain (evidenceChain).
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
  const root = resolve(process.argv[2] ?? '.local/replay/base');
  const old = require(resolve(root,'src/runtime/t3OperationEvidence')).collectT3OperationEvidence;
  const collect = async (fn: typeof current, size: number, store: PhysicalEvidenceStore) =>
    JSON.stringify(await fn(f.manifest, source(size), store, request));
  Date.now = () => (f.unixTime + 12) * 1000;
  publish(from);
  const base = storeFor(), early = await collect(old, from, base); assert(JSON.parse(early).coverage.complete);
  const db = backend ? backend.store() : new MemoryReplayStore();
  // Each worker has its own index (its own process); they share only the store.
  const worker = (physical: PhysicalEvidenceStore) => {
    const store = backend ? backend.physical(db, physical) : physical;
    shareAccountReplays(store, createAccountReplayIndex(db)); return store;
  };
  const a = worker(storeFor()), b = worker(storeFor());
  const races = await Promise.all([collect(current, from, a), collect(current, from, b)]);
  assert(races.every(result => result === early));
  const reached = latch(), resume = latch(), slow = worker(storeFor(async () => { reached.release(); await resume.promise; }));
  const inFlight = collect(current, from, slow);
  const first = await Promise.race([reached.promise.then(() => 'gate'), inFlight.then(() => 'answered', () => 'failed')]);
  assert.equal(first, 'gate', 'the earlier request is held at its source-wallet lookup');
  publish(latest); const last = await collect(old, latest, base); assert(JSON.parse(last).coverage.complete);
  try { assert.equal(await collect(current, latest, b), last); } finally { resume.release(); }
  assert.equal(await inFlight, early);
  const behind = await collect(old, from, base); assert(JSON.parse(behind).coverage.gaps.some((g: { code: string }) => g.code === 'replay_ahead_of_head'));
  assert.equal(await collect(current, from, a), behind);
  console.log('Full mint JSON matched 01e900b on both cold workers, at the earlier and later heads, after appending during the earlier request, and on an already superseded head.');
}
const now = Date.now;
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { Date.now = now; });

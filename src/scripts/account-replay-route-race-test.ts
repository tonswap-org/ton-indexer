/** Real order collector on the factory's linked rows. A gate at the first order
 * account read lets a later head commit while the older response is in flight.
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
import { collectCurrentOrders } from '../runtime/orderChain';
import { MemoryReplayStore } from '../runtime/replayStore';
import { factoryHistory } from './support/orderFactoryHistory';
import { replayBackendFromEnv } from './support/replayStoreBackends';
import { syntheticBlockChain } from './support/syntheticBlockChain';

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
  const chain = factoryHistory(12), f = chain.f, from = chain.rows.length - 8, latest = chain.rows.length;
  const original = chain.rows.length - 12, captured = syntheticBlockChain({ rows: f.rows, account: async () => null,
    getter: async () => { throw Error('no getter is read'); } });
  type Row = { lt: string; hash: string; evidence: OrderTransactionEvidence; seqno: number };
  const buckets = new Map<string, Row[]>(), insert = (evidence: OrderTransactionEvidence, seqno: number) => {
    const row = verifyOrderTransaction(evidence), list = buckets.get(evidence.account) ?? [];
    list.push({ evidence, lt: String(row.tx.lt), hash: row.hash, seqno }); buckets.set(evidence.account, list);
  };
  for (const row of f.rows) if (row.account !== f.factory) insert(row, 1);
  for (const list of buckets.values()) list.sort((a,b) => BigInt(a.lt) < BigInt(b.lt) ? -1 : 1);
  let visible = 0;
  const publish = (size: number) => { while (visible < size) { insert(chain.rows[visible], Math.max(1, visible - original + 2)); visible++; } };
  const utime = (size: number) => Math.max(captured.head.utime, chain.utime) + size - original;
  const source = (size: number, gate?: () => Promise<void>): ChainSource => {
    const row = chain.rows[size - 1], seqno = Math.max(1, size - original + 1);
    const head = { ...captured.head, seqno, utime: utime(size) }, factory = boundaryState(f.factory, row.afterShardAccountBoc, seqno).state;
    return { ...captured.source, head: async () => head, getAccountState: async (account, options) => {
      if (account === f.factory) return { ...factory, anchor: { shardBlock: { ...head, workchain: 0 }, genUtime: head.utime } };
      // Pause the first order account read while another worker advances the shared replay.
      if (gate) await gate();
      return captured.source.getAccountState(account, { ...options, at: captured.head });
    } };
  };
  const store: PhysicalEvidenceStore = {
    evidenceBoundary: async (a, lt, hash) => (buckets.get(a) ?? []).find(r => r.lt === lt && r.hash === hash) ?? null,
    retain: async () => { throw Error('Unexpected missing physical row'); },
    evidenceAfter: async (a, lt, n) => (buckets.get(a) ?? []).filter(r => BigInt(r.lt) > BigInt(lt)).slice(0,n),
    evidenceChain: async (a, lt, n) => (buckets.get(a) ?? []).filter(r => BigInt(r.lt) <= BigInt(lt)).reverse().slice(0,n),
  };
  // The recorded answers' digests over the retained corpus. ACCOUNT_REPLAY_RECORD=<file> takes each from its first answer
  // instead and writes the three there (the recapture re-records them from the corpus it packs); every later answer of
  // the same kind must still match it.
  const pins: Record<'early' | 'last' | 'behind', string> = {
    early: '01d4dd01b86f331687a998b5e533b8c77197c73dd314f0ad24920e9380b748fd',
    last: '4775466bbf6ab429a8030ec6bc550f259cb60ec9904d31d9483e2e9ee2b3dd27',
    behind: '91069a9e5216445e0d5dd713b037b667d4819d0a0834e84609ff0b850a6b2134',
  };
  // ACCOUNT_REPLAY_DUMP=<directory> writes each full answer there as <name>.json and lists every answer that differs
  // from its recorded digest before failing (as the differential does), so a re-record can be checked field by field.
  const dump = process.env.ACCOUNT_REPLAY_DUMP, record = process.env.ACCOUNT_REPLAY_RECORD, mismatched: string[] = [], taken = new Set<string>();
  const matches = (actual: string, kind: keyof typeof pins, name: string) => {
    if (record && !taken.has(kind)) { taken.add(kind); pins[kind] = actual; }
    if (dump && actual !== pins[kind]) { mismatched.push(name); return; }
    assert.equal(actual, pins[kind], name);
  };
  const collect = async (name: string, size: number, physical: PhysicalEvidenceStore, gate?: () => Promise<void>) => {
    const bytes = JSON.stringify(await atReplayTime(utime(latest), () => collectCurrentOrders(source(size, gate), f.release, physical,
      { now: () => utime(latest) * 1000 })));
    if (dump) writeFileSync(join(dump, `${name}.json`), bytes);
    return createHash('sha256').update(bytes).digest('hex');
  };
  publish(from);
  // Each worker has its own index (its own process); they share only the store.
  const worker = (db: ReturnType<NonNullable<typeof backend>['store']> | MemoryReplayStore) => {
    const physical = backend ? backend.physical(db, { ...store }) : { ...store };
    shareAccountReplays(physical, createAccountReplayIndex(db)); return physical;
  };
  const fresh = () => backend ? backend.store() : new MemoryReplayStore();
  const shared = fresh(), races = await Promise.all([collect('early-a', from, worker(shared)), collect('early-b', from, worker(shared))]);
  races.forEach((result, i) => matches(result, 'early', `early answer on cold worker ${i}`));
  // On a new store the held request is the first collection, so it reads every recorded order account; the later
  // collection then retires the ended ones at its own head.
  const held = fresh(), reached = latch(), resume = latch();
  const inFlight = collect('early-in-flight', from, worker(held), async () => { reached.release(); await resume.promise; });
  const first = await Promise.race([reached.promise.then(() => 'gate'), inFlight.then(() => 'answered', () => 'failed')]);
  assert.equal(first, 'gate', 'the earlier request is held at its first order account read');
  publish(latest);
  try { matches(await collect('last', latest, worker(held)), 'last', 'later answer'); } finally { resume.release(); }
  matches(await inFlight, 'early', 'earlier answer held during the append');
  matches(await collect('behind', from, worker(held)), 'behind', 'answer on the superseded head');
  assert.deepEqual(mismatched, [], `answers that differ from their recorded digest (dumped to ${dump})`);
  if (record) writeFileSync(record, JSON.stringify(pins, null, 2) + '\n');
  console.log('Full order snapshot JSON matched the recorded answers on both cold workers, at the earlier and later heads, after appending during the earlier request, and on an already superseded head.');
}
withReplayClock(main).catch(error => { console.error(error); process.exitCode = 1; });

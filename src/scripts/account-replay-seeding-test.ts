/** First seeding and restarts of kept replays (evidence-review-2, FINDINGS item 5):
 *
 * - A hub seeding cut by the request deadline over and over, with a restart
 *   between requests, continues from committed progress: no original row is
 *   read more than a constant number of times, so finishing costs O(H) reads,
 *   not H^2 / (2 * rows per request). Two workers seeding together likewise.
 * - An order factory whose lifetime children were pruned by earlier
 *   collections answers its first collection after a restart complete, with
 *   no `order_account_limit` and no child read, instead of starting over.
 *
 * `--reference <dir>` runs the same checks on a 01e900b source tree, where a
 * restart is a new in-memory index; there they fail. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { ChainHead, ChainSource } from '../data/dataSource';
import { orderHash, type OrderRelease } from '../orders/discovery';
import { verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { ACCOUNT_REPLAY_LIMITS } from '../runtime/accountReplayIndex';
import type { PhysicalEvidenceStore } from '../runtime/physicalEvidence';
import { PostgresReplayStore } from '../runtime/pgReplayStore';
import { hubHistory, memoryStore } from './account-replay-scale-bench';
import { embeddedReplayDatabase, nativeReplayDatabase, replayNamespace, retainedInPostgres, type ReplayDatabase } from './support/replayStoreBackends';
import { syntheticBlockChain } from './support/syntheticBlockChain';

const flag = process.argv.indexOf('--reference'), referenceDir = flag >= 0 ? resolve(process.argv[flag + 1], 'src') : undefined;
const mod = (name: string) => require(join(referenceDir ?? resolve(__dirname, '..'), name));
const index = mod('runtime/accountReplayIndex'), physical = mod('runtime/physicalEvidence'), orders = mod('runtime/orderChain');
const receipts = mod('ledger/currentT3Receipts');

/** A durable replay namespace, opened as a new process would open it. */
function durable(database: ReplayDatabase | undefined) {
  const namespace = replayNamespace();
  return {
    /** A fresh index: over the same stored namespace, or (reference) a new in-memory one. */
    index: () => database ? index.createAccountReplayIndex(new PostgresReplayStore(database.pool, namespace)) : index.createAccountReplayIndex(),
    /** Physical evidence as served, retained in the namespace's release table (the cursor needs it). */
    physical: (store: PhysicalEvidenceStore) => database ? retainedInPostgres(store, database.pool, namespace) : store,
    /** A physical store whose replays come from a fresh index (a restarted process). */
    restarted: (store: PhysicalEvidenceStore) => {
      if (database) return retainedInPostgres(store, database.pool, namespace, ACCOUNT_REPLAY_LIMITS) as PhysicalEvidenceStore;
      return { ...store } as PhysicalEvidenceStore;
    },
  };
}

async function deadlineCutSeeding(database: ReplayDatabase | undefined) {
  const rowsPerRequest = 40, count = Number(process.env.SEEDING_ROWS ?? 320);
  const { f, rows, utime } = hubHistory(count), { store: memory, list } = memoryStore(rows), latest = list.length - 1;
  const source = new Proxy({}, { get: () => () => { throw Error('Unexpected chain access'); } }) as unknown as ChainSource;
  const head: ChainHead = { workchain: -1, seqno: list[latest].seqno, utime, shard: '-9223372036854775808', rootHashHex: '0'.repeat(64), fileHashHex: '1'.repeat(64) };
  const current = physical.boundaryState(f.hub, list[latest].evidence.afterShardAccountBoc, list[latest].seqno);
  const make = () => new receipts.CurrentT3ReceiptReplay(f.binding);
  for (const workers of [1, 2]) {
    const space = durable(database), reads = new Map<string, number>();
    let indexes = Array.from({ length: workers }, () => space.index()), requests = 0, answered = false;
    while (!answered) {
      assert(++requests <= 400, 'seeding makes progress');
      // A restart between every two requests (reference: the kept index survives, which only helps it).
      if (database && requests % 2 === 0) indexes = indexes.map(() => space.index());
      const results = await Promise.all(indexes.map(async replays => {
        const controller = new AbortController();
        let served = 0;
        const count = <T>(found: T[]): T[] => {
          for (const row of found as ({ lt: string } | null)[]) if (row) { reads.set(row.lt, (reads.get(row.lt) ?? 0) + 1); served++; }
          if (served >= rowsPerRequest) controller.abort(new DOMException('Request deadline', 'TimeoutError'));
          return found;
        };
        const counted: PhysicalEvidenceStore = {
          evidenceBoundary: async (account, lt, hash) => count([await memory.evidenceBoundary(account, lt, hash)])[0],
          evidenceChain: async (...args) => count(await memory.evidenceChain!(...args)),
          evidenceAfter: async (...args) => count(await memory.evidenceAfter!(...args)),
          retain: async () => {},
        };
        const reader = physical.createPhysicalEvidenceReader(source, space.physical(counted), head, { newTransactions: 0, signal: controller.signal });
        try {
          const result = await replays.at('seeding/' + f.hub, f.hub, make, reader, current, (replay: any) => { replay.settle(current); }, controller.signal);
          if (result.replay) return true;
          assert.deepEqual(result.gaps.map((g: { code: string }) => g.code), ['replay_ahead_of_head'], 'only a racing worker can be ahead');
          return false;
        } catch (error) {
          if (!controller.signal.aborted) throw error;
          return false;
        }
      }));
      answered = results.some(Boolean);
    }
    const most = Math.max(...reads.values()), total = [...reads.values()].reduce((a, b) => a + b, 0);
    console.log(`${workers} worker(s), ${list.length} hub rows, ${rowsPerRequest} rows per request: ${requests} rounds, ${total} row reads, at most ${most} of one row`);
    // Backward once and forward once, each possibly repeated by one cut page, per worker.
    assert(most <= 4 * workers, `an original row was read ${most} times: seeding re-walks history`);
    assert(total <= 4 * workers * list.length, `${total} row reads for ${list.length} rows`);
  }
}

async function restartedFactory(database: ReplayDatabase | undefined) {
  const pooled = JSON.parse(gunzipSync(readFileSync(join(__dirname, 'fixtures/current-order-expired-native/originals.json.gz'))).toString());
  const expand = (v: any): any => Array.isArray(v) ? v.map(expand) : !v || typeof v !== 'object' ? v
    : Object.keys(v).length === 1 && Number.isInteger(v.originalString) ? pooled.strings[v.originalString] : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)]));
  const c = expand(pooled.cases.at(-1).original), manifest = c.manifest;
  const release: OrderRelease = { releaseId: manifest.releaseId, manifestHash: orderHash(manifest), network: 'ton:localnet', factory: c.original.factory,
    factoryCodeHash: manifest.contracts.SpotOrderFactory.codeHash, orderCodeHash: manifest.templates.SpotOrder };
  const rows = (c.completeTransactions as OrderTransactionEvidence[]).slice().sort((a, b) => verifyOrderTransaction(a).tx.lt < verifyOrderTransaction(b).tx.lt ? -1 : 1);
  const chain = syntheticBlockChain({ rows, account: async () => null, getter: async () => { throw Error('no getter is read'); } });
  const limits = { ...orders.ORDER_COLLECTION_LIMITS, orders: 1 }, space = durable(database);
  const collect = async (store: PhysicalEvidenceStore) => {
    const children: string[] = [];
    const source: ChainSource = { ...chain.source, getAccountState: async (address, read) => {
      if (address !== release.factory) children.push(address);
      return chain.source.getAccountState(address, read);
    } };
    const snapshot = await orders.collectCurrentOrders(source, release, store, { now: () => chain.head.utime * 1000, limits });
    return { snapshot, children };
  };
  let store = space.restarted(chain.store);
  const seeded = await collect(store);
  assert.equal(seeded.snapshot.coverage.complete, false, 'the first answer after seeding lists one of several lifetime children');
  assert(seeded.snapshot.coverage.gaps.some((g: { code: string }) => g.code === 'order_account_limit'), 'and says so');
  let collections = 1, last = seeded;
  while (!last.snapshot.coverage.complete) { assert(++collections <= 64, 'pruning makes progress'); last = await collect(store); }
  assert.deepEqual(last.snapshot.coverage.gaps, []);
  store = space.restarted(chain.store);
  const restarted = await collect(store);
  assert.deepEqual(restarted.snapshot.coverage.gaps, [], 'the first answer after a restart keeps the pruned list');
  assert.equal(restarted.snapshot.coverage.complete, true);
  assert.deepEqual(restarted.children, [], 'and reads no ended child again');
  assert.deepEqual(restarted.snapshot.orders, last.snapshot.orders);
  console.log(`Order factory: ${seeded.children.length} child read(s) per collection while pruning, complete after ${collections} collections; after a restart complete at once with no child read.`);
}

async function main() {
  const database = referenceDir ? undefined : process.env.ACCOUNT_REPLAY_STORE === 'native' ? await nativeReplayDatabase() : await embeddedReplayDatabase();
  try { await restartedFactory(database); await deadlineCutSeeding(database); } finally { await database?.close(); }
  console.log(`Seeding and restarts passed on ${referenceDir ? 'reference ' + referenceDir : database!.kind + ' PostgreSQL'}.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { createReleaseLedgerPool, type ReleasePoolOptions } from '../ledger/releasePool';
import { RELEASE_IDENTITY_DDL, readLedgerCatalog } from '../ledger/schemaReadiness';
import { releaseDatabaseSchema } from '../releaseState';
import { bindOrderRelease, orderHash, type OrderRelease } from '../orders/discovery';
import { verifiedOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import type { OpenOrderItem, OpenOrderSnapshot } from '../orders/openOrders';
import { PostgresOrderStore } from '../runtime/orderStore';
import { PostgresReplayStore } from '../runtime/pgReplayStore';
import { createOperationEvidenceGate } from '../runtime/operationEvidenceGate';
import { createOrdersRuntime } from '../runtime/ordersRuntime';
import type { RuntimeDeps } from '../runtime/worker';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';
import { syntheticBlockChain } from './support/syntheticBlockChain';
import { embeddedReplayPool } from './support/embeddedReplayPool';
import { atReplayTime, realReplayTime, realTimeReplayPool, withReplayClock } from './account-replay-clock';

// Synthetic publication shared with the persistence and cursor checks.
const row = (release: OrderRelease, nonce: number, owner = `0:${'1'.repeat(64)}`): OpenOrderItem => ({ address: `0:${nonce.toString(16).padStart(64, '0')}`, codeHash: release.orderCodeHash,
  factory: release.factory, owner, nonce: String(nonce), termsHash: 'b'.repeat(64), terms: {}, creations: [{ factoryLt: '100', factoryHash: 'c'.repeat(64) }], creationsComplete: true,
  creationLt: '100', creationTxHash: 'c'.repeat(64), creation: { factoryLt: '100', factoryHash: 'c'.repeat(64), messageHash: 'd'.repeat(64) },
  observed: { lastTxLt: '101', lastTxHash: 'e'.repeat(64) }, stage: 'ACTIVE', executedSlices: 0, execId: 0, lastExecutedAt: 0, attemptAt: 0,
  cancelRequested: false, refundSeen: false, refundKind: 0, refusal: 0, inputWallet: null, keeper: null, prevKeeper: null,
  soldInRaw: '0', inFlightRaw: '0', unexecutedInRaw: '1', cash: { output: 'unverified', inputRefund: 'unverified' } });
export const orderSnapshotFixture = (release: OrderRelease, seqno: number, complete = false, blockRootHash = seqno.toString(16).padStart(64, '0'), unixTime = Math.floor(Date.now() / 1000)): OpenOrderSnapshot => {
  const asOf = { masterchainSeqno: seqno, unixTime, blockRootHash };
  const content = { schema: 'tonswap-open-orders-v1' as const, releaseId: release.releaseId, manifestHash: release.manifestHash, asOf,
    coverage: { factoryAddress: release.factory, codeHash: release.factoryCodeHash, asOf, factoryHistoryHash: 'f'.repeat(64),
      fromLt: '50', toLt: '100', toHash: 'c'.repeat(64), complete,
      gaps: complete ? [] : [{ code: 'factory_history_incomplete', account: release.factory, lt: '49' }] },
    orders: [row(release, 1), row(release, 2), row(release, 3), row(release, 4, `0:${'2'.repeat(64)}`)] };
  return { ...content, snapshotId: orderHash(content) };
};
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

async function testDatabase(hash: string, url?: string) {
  const schema = releaseDatabaseSchema(hash);
  if (url) {
    assert(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname), 'isolated loopback PostgreSQL required');
    const admin = new Pool({ connectionString: url, max: 1 });
    const open = async (options: ReleasePoolOptions) => realTimeReplayPool(await realReplayTime(() => createReleaseLedgerPool(url, hash, options)));
    const setup = await open({ size: 2 });
    return { setup, open, native: true, async close() {
      try { await setup.end(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await admin.end(); }
    } };
  }
  // PGlite serializes all SQL on one session. Model the configured checkouts
  // outside that session so a paused worker leaves it available for page SQL.
  const db = new PGlite(), embedded = embeddedReplayPool(db);
  const ddl = readFileSync(join(__dirname, '../../sql/ledger.sql'), 'utf8');
  await db.exec('CREATE SCHEMA ' + schema + '; SET search_path=' + schema);
  await db.exec(RELEASE_IDENTITY_DDL);
  await db.query('INSERT INTO release_identity(manifest_hash) VALUES($1)', [hash]);
  const setup: LedgerSqlPool = { ...embedded, async connect() {
    const client = await embedded.connect();
    return { ...client, async query(sql, params) {
      if (sql === ddl) { await db.exec(ddl); return { rows: [] }; }
      return client.query(sql, params);
    } };
  } };
  const real = realTimeReplayPool(setup);
  return { setup: real, open: async (_options: ReleasePoolOptions) => real, native: false, close: () => db.close() };
}

/** Real factory fan-out and two operation-gate callbacks, through the runtime's
 * pool factory. A native run blocks replay views on their real shared head row. */
export function replayPoolCapacity(url = process.env.INDEXER_TEST_DATABASE_URL) {
  return withReplayClock(() => checkCapacity(url));
}
async function checkCapacity(url?: string) {
  const pooled = JSON.parse(gunzipSync(readFileSync(join(__dirname, 'fixtures/current-order-expired-native/originals.json.gz'))).toString());
  const capture = JSON.parse(JSON.stringify(pooled.cases.at(-1).original), (_, v) =>
    Number.isInteger(v?.originalString) ? pooled.strings[v.originalString] : v);
  const base = runtimeManifestFixture();
  const build = randomBytes(32).toString('hex'); // A private release schema for every native run.
  const manifest = runtimeManifestFixture({
    releaseId: 'testnet-unit-' + build.slice(0, 12), source: { ...base.source, build },
    contracts: { ...base.contracts, SpotOrderFactory: { address: capture.original.factory, codeHash: capture.manifest.contracts.SpotOrderFactory.codeHash } },
    templates: { ...base.templates, SpotOrder: capture.manifest.templates.SpotOrder },
  });
  const release = bindOrderRelease(manifest);
  const database = await testDatabase(manifest.manifestHash, url);
  const resume = signal(), evidenceReady = signal(), fanout = signal(), publishedAgain = signal();
  let failure!: (reason: Error) => void;
  const failed = new Promise<never>((_, reject) => { failure = reject; });
  failed.catch(() => {}); // Also observe failures during setup and teardown.
  const gate = createOperationEvidenceGate(), evidenceContext = new AsyncLocalStorage<boolean>();
  const jobs: Promise<void>[] = [], children = new Set<string>();
  const evidencePids = new Set<number>(), childPids = new Set<number>(), pagePids = new Set<number>();
  const pools: Array<{ size: number; ended: boolean }> = [];
  const snapshotQueued = signal();
  let reading: Promise<void> | undefined;
  let workerPool!: LedgerSqlPool, runtime: ReturnType<typeof createOrdersRuntime> | undefined;
  let blocker: Awaited<ReturnType<LedgerSqlPool['connect']>> | undefined;
  let childCheckouts = 0, heldEvidence = 0, resumed = false;
  try {
    await new PostgresLedgerStore(database.setup).initialize();
    const catalog = await readLedgerCatalog(database.setup, releaseDatabaseSchema(manifest.manifestHash));
    const rows: OrderTransactionEvidence[] = capture.completeTransactions;
    const chain = syntheticBlockChain({ rows, network: 'testnet', utime: Math.floor(Date.now() / 1000),
      account: async () => null, getter: async () => { throw Error('unexpected getter'); } });
    const store = new PostgresOrderStore(database.setup, release);
    for (const row of rows.filter(row => row.account === release.factory)) {
      const tx = verifiedOrderTransaction(row);
      await store.retain(row, chain.seqnoOf(row.account, tx.tx.lt, tx.hash)!);
    }
    const published = orderSnapshotFixture(release, 1, false, undefined, chain.head.utime);
    await store.publish(published, chain.head.utime * 1000);
    async function holdEvidence() {
      if (++heldEvidence === 2) evidenceReady.resolve();
      await resume.promise;
    }
    async function occupyWorkers() {
      if (database.native) {
        blocker = await database.setup.connect();
        await blocker.query('BEGIN');
        const head = await blocker.query('SELECT id FROM current_account_replays WHERE manifest_hash=$1 AND account=$2 AND active FOR UPDATE',
          [manifest.manifestHash, release.factory]);
        assert.equal(head.rows.length, 1);
      }
      const replay = new PostgresReplayStore(workerPool, manifest.manifestHash);
      for (const id of [1, 2]) {
        const account = '0:' + id.toString(16).padStart(64, '0');
        const job = gate.run(() => evidenceContext.run(true, () => replay.transaction('evidence', account, 'v1', async () => {
          if (database.native) await holdEvidence();
        })),
          () => Error('operation evidence rejected'));
        jobs.push(job); job.catch(failure);
      }
    }
    let occupying: Promise<void> | undefined;
    const source = { ...chain.source, getAccountState: async (...args: Parameters<typeof chain.source.getAccountState>) => {
      if (args[0] !== release.factory) {
        children.add(args[0]);
        await (occupying ??= occupyWorkers());
        await evidenceReady.promise;
      }
      return chain.source.getAccountState(...args);
    } };
    runtime = createOrdersRuntime({
      manifest: { runtime: manifest, releaseId: manifest.releaseId, manifestHash: manifest.manifestHash },
      config: { network: 'testnet', databaseUrl: url ?? 'embedded' }, source,
      logger: { warn(message: string, fields: unknown) { failure(Error(message + ' ' + JSON.stringify(fields))); } },
    } as unknown as RuntimeDeps, { catalog, poolFactory: async (_url, _hash, options) => {
      const state = { size: options!.size!, ended: false };
      const real = await database.open(options!);
      pools.push(state);
      const waiting: Array<() => void> = [];
      let active = 0;
      async function checkout(transaction: boolean) {
        const isEvidence = !!evidenceContext.getStore();
        const childView = transaction && !isEvidence && children.size > 0 && !resumed;
        if (childView && ++childCheckouts === 4) fanout.resolve();
        if (!database.native && active === state.size) await new Promise<void>(resolve => waiting.push(resolve));
        else if (!database.native) active++;
        const physical = database.native ? await real.connect() : undefined;
        if (database.native) active++;
        if (isEvidence) {
          if (physical) evidencePids.add(Number((await physical.query('SELECT pg_backend_pid() AS pid')).rows[0].pid));
          else await holdEvidence(); // The only PGlite SQL session must stay free.
        }
        if (childView && !database.native) await resume.promise;
        if (childView && physical) childPids.add(Number((await physical.query('SELECT pg_backend_pid() AS pid')).rows[0].pid));
        const client = physical ?? await real.connect();
        return {
          async query(sql: string, params?: any[]) {
            const result = await client.query(sql, params);
            if (sql.startsWith('INSERT INTO current_order_publication')) publishedAgain.resolve();
            return result;
          },
          release(destroy?: boolean) {
            client.release?.(destroy);
            const next = waiting.shift(); if (next) next(); else active--;
          },
        };
      }
      const pool: LedgerSqlPool = {
        connect: () => checkout(true),
        async query(sql, params) {
          const full = active === state.size;
          const pending = checkout(false);
          const isPage = children.size > 0 && !resumed && /FROM current_order_(publication|snapshots)/.test(sql);
          if (isPage && full) snapshotQueued.resolve();
          const client = await pending;
          try {
            if (isPage && database.native) pagePids.add(Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid));
            return await client.query(sql, params);
          } finally { client.release(); }
        },
        async end() { if (database.native) await real.end(); assert.equal(active, 0); state.ended = true; },
      };
      if (options!.role === 'worker') workerPool = pool;
      return pool;
    } });
    atReplayTime(chain.head.utime, () => runtime!.start());
    const deadline = setTimeout(() => failure(Error('collector did not request four child replay views')), 30_000);
    try {
      await Promise.race([fanout.promise, failed]);
      assert(children.size >= 4);
      assert.equal(heldEvidence, 2);
      if (database.native) {
        assert.equal(evidencePids.size, 2, 'two evidence operations hold distinct PostgreSQL backends');
        let blocked = 0;
        for (let attempts = 0; !blocked && attempts < 100; attempts++) {
          const wait = await database.setup.query("SELECT pid FROM pg_stat_activity WHERE pid=ANY($1::int[]) AND wait_event_type='Lock' AND query LIKE '%current_account_replays%FOR UPDATE'", [[...childPids]]);
          blocked = wait.rows.length;
          if (!blocked) await delay(10);
        }
        assert(blocked > 0, 'a factory child is blocked on the replay row in PostgreSQL');
      }
      reading = atReplayTime(chain.head.utime, async () => {
        const first = await runtime!.page({ limit: 1 });
        assert.equal(first.body.snapshotId, published.snapshotId); assert(first.body.nextCursor);
        const second = await runtime!.page({ limit: 1, cursor: first.body.nextCursor });
        assert.equal(second.body.snapshotId, published.snapshotId);
        assert.deepEqual([first.body.orders[0].nonce, second.body.orders[0].nonce], ['1', '2']);
      });
      await Promise.race([reading, failed, snapshotQueued.promise.then(() => {
        assert.fail(`snapshot checkout queued with ${childCheckouts} factory child views and ${heldEvidence} evidence callbacks`);
      })]);
      if (database.native) {
        assert.equal(pagePids.size, 1);
        for (const pid of pagePids) assert(!childPids.has(pid) && !evidencePids.has(pid), 'pages use a separate PostgreSQL backend');
      }
      console.log({ backend: database.native ? 'native' : 'embedded', children: children.size, childCheckouts, heldEvidence,
        capacities: pools.map(p => p.size), pagesServedDuringFanout: 2 });
      assert.equal(pools.reduce((sum, pool) => sum + pool.size, 0), 4, 'four orders connections in total');
    } finally {
      resumed = true; resume.resolve(); evidenceReady.resolve();
      if (blocker) { try { await blocker.query('ROLLBACK'); } finally { blocker.release?.(); blocker = undefined; } }
      // Finish publication before shutdown to drain every child reservation.
      try {
        if (childCheckouts >= 4) await Promise.race([publishedAgain.promise, failed]);
        await reading?.catch(() => {});
      } finally { clearTimeout(deadline); }
    }
  } finally {
    resumed = true; resume.resolve(); evidenceReady.resolve();
    await Promise.allSettled(jobs); await gate.stop();
    try { await runtime?.stop(); } finally { await database.close(); }
    assert(pools.every(pool => pool.ended), 'shutdown closes every orders pool');
  }
}
if (require.main === module) replayPoolCapacity().catch(error => { console.error(error); process.exitCode = 1; });

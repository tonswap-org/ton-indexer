/** COMMIT and ROLLBACK are statements on the replay transaction's client too. When the callback settles while one of
 * its statements still runs (an overlap the guard refused inside Promise.all, or a statement it did not await), the
 * store waits for that statement before ending the transaction, and a callback that returned early is refused and
 * rolled back, not committed: pg 8 queues the second statement (deprecated), pg 9 refuses it, and a failing un-awaited
 * write would turn COMMIT into a silent rollback reported as success. Embedded PGlite always; native PostgreSQL when
 * INDEXER_TEST_DATABASE_URL is set. */
import assert from 'node:assert/strict';
import type { LedgerSqlClient, LedgerSqlPool } from '../ledger/store';
import { PostgresReplayStore } from '../runtime/pgReplayStore';
import { embeddedReplayDatabase, nativeReplayDatabase, replayNamespace, type ReplayDatabase } from './support/replayStoreBackends';

const account = '0:' + 'c'.repeat(64), scope = 'guard-test', version = 'test-v1';
const value = (text: string) => new Map([['k/root', Buffer.from(text)]]);

/** The pool with each connected client's statements counted; `most` is the largest number running at once on one client. */
function watched(pool: LedgerSqlPool) {
  const seen = { most: 0 };
  const wrap = (client: LedgerSqlClient): LedgerSqlClient => {
    let running = 0;
    return {
      query: async (sql, params) => {
        seen.most = Math.max(seen.most, ++running);
        try { return await client.query(sql, params); } finally { running--; }
      },
      release: destroy => client.release?.(destroy),
    };
  };
  const view: LedgerSqlPool = { query: (sql, params) => pool.query(sql, params), connect: async () => wrap(await pool.connect()), end: () => pool.end() };
  return { pool: view, seen };
}

async function scenarios(database: ReplayDatabase) {
  const manifest = replayNamespace();
  await database.pool.query(`INSERT INTO current_transaction_evidence(manifest_hash,account,lt,hash,containing_seqno,evidence)
    VALUES($1,$2,1,$3,1,'{}')`, [manifest, account, '1'.padStart(64, '0')]);
  const { pool, seen } = watched(database.pool), store = new PostgresReplayStore(pool, manifest);
  const stored = () => store.transaction(scope, account, version, async tx => (await tx.get(['k/root'])).get('k/root')?.toString() ?? null);
  await store.transaction(scope, account, version, async tx => { await tx.write(value('kept')); });
  assert.equal(seen.most, 1);

  // The second statement is refused while the first runs; ROLLBACK is sent only after the first finished.
  await assert.rejects(store.transaction(scope, account, version, async tx => {
    await tx.write(value('overlap')); await Promise.all([tx.scan('k/', null, 10), tx.get(['k/root'])]);
  }), /must not overlap/);
  assert.equal(seen.most, 1, 'ROLLBACK was sent beside a running statement');
  assert.equal(await stored(), 'kept');

  // A callback that catches the refusal and returns while its first statement still runs is not committed either.
  await assert.rejects(store.transaction(scope, account, version, async tx => {
    await tx.write(value('caught'));
    await Promise.all([tx.scan('k/', null, 10), tx.get(['k/root'])]).catch(() => undefined);
    return 'returned';
  }), /must finish before/);
  assert.equal(seen.most, 1, 'COMMIT or ROLLBACK was sent beside a running statement');
  assert.equal(await stored(), 'kept');

  // A statement the callback did not await: refused and rolled back once it finished, never committed.
  await assert.rejects(store.transaction(scope, account, version, async tx => {
    await tx.write(value('early')); void tx.write(value('unawaited')); return 'returned';
  }), /must finish before/);
  assert.equal(seen.most, 1, 'COMMIT or ROLLBACK was sent beside a running statement');
  assert.equal(await stored(), 'kept');

  // Awaited statements still commit, and nothing runs once the callback has ended.
  let leaked!: Parameters<Parameters<PostgresReplayStore['transaction']>[3]>[0];
  await store.transaction(scope, account, version, async tx => { await tx.write(value('next')); leaked = tx; });
  assert.equal(await stored(), 'next');
  await assert.rejects(leaked.get(['k/root']), /has ended/);
  assert.equal(seen.most, 1);
}

async function main() {
  const embedded = await embeddedReplayDatabase();
  try { await scenarios(embedded); } finally { await embedded.close(); }
  console.log('Embedded PostgreSQL: COMMIT and ROLLBACK wait for a running statement; an early return is rolled back.');
  if (!process.env.INDEXER_TEST_DATABASE_URL) { console.log('Native PostgreSQL skipped (INDEXER_TEST_DATABASE_URL absent).'); return; }
  const native = await nativeReplayDatabase();
  try { await scenarios(native); } finally { await native.close(); }
  console.log('Native PostgreSQL: the same.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

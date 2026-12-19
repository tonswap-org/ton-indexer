import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';
import { PostgresLedgerStore, ledgerTransaction, type LedgerSqlPool } from '../ledger/store';

function latch() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

async function main() {
  const url = process.env.INDEXER_TEST_DATABASE_URL;
  if (url) assert(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname), 'isolated loopback database required');
  const native = url ? new Pool({ connectionString: url, max: 2 }) : undefined;
  const embedded = native ? undefined : new PGlite();
  let checkouts = 0;
  const pool: LedgerSqlPool = {
    async connect() {
      checkouts++;
      return native ? native.connect() : { query: (sql, params) => embedded!.query(sql, params) };
    },
    async query() { throw Error('Protected SQL bypassed the lock-owning connection'); },
    end: () => native ? native.end() : embedded!.close(),
  };
  const store = new PostgresLedgerStore(pool), owner = randomUUID();
  const readRows = () => store.pool.query('SELECT id FROM sibling_rollback_test ORDER BY id');
  const brokenReady = latch(), healthyReady = latch(), begin = latch();
  const dirty = latch(), queued = latch(), allowFailure = latch();
  try {
    assert(await store.withAccountLock('testnet', owner, async () => {
      await store.pool.query('CREATE TEMP TABLE sibling_rollback_test (id integer PRIMARY KEY)');
      await store.pool.query('INSERT INTO sibling_rollback_test VALUES (1)');
      const broken = store.withAccountLock('testnet', owner + '/a', async () => {
        brokenReady.open();
        await begin.promise;
        await assert.rejects(ledgerTransaction(pool, async client => {
          await client.query('INSERT INTO sibling_rollback_test VALUES (2)');
          dirty.open();
          await allowFailure.promise;
          await client.query('INSERT INTO sibling_rollback_test VALUES (1)');
        }), { code: '23505' });
      });
      const healthy = store.withAccountLock('testnet', owner + '/b', async () => {
        healthyReady.open();
        await dirty.promise;
        const read = readRows();
        const write = ledgerTransaction(pool, client => client.query('INSERT INTO sibling_rollback_test VALUES (3)'));
        queued.open();
        const [result] = await Promise.all([read, write]);
        assert.deepEqual(result.rows.map(row => row.id), [1], 'sibling read observed uncommitted work');
      });
      const completed = Promise.all([broken, healthy]);
      // Also report an early SQL failure while the controller is awaiting a latch.
      const earlyFailure = completed.then(() => { throw Error('Both siblings finished before release'); });
      void earlyFailure.catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Two distinct wallet locks did not make progress')), 15_000);
      });
      try {
        await Promise.race([Promise.all([brokenReady.promise, healthyReady.promise]), deadline, earlyFailure]);
        assert.equal(checkouts, 1, 'two paused wallet scopes must share the outer checkout');
        assert.equal(await store.withAccountLock('testnet', owner + '/a', async () => assert.fail('same key reentered')), false);
        if (native) {
          const other = await native.connect();
          try {
            const { rows } = await other.query(
              "SELECT pg_try_advisory_lock(hashtextextended('ledger:' || current_schema() || ':testnet:' || $1, 0)) AS locked",
              [owner + '/a']);
            assert.equal(rows[0].locked, false, 'an independent backend acquired the active wallet lock');
          } finally { other.release(true); }
        }
        begin.open();
        await Promise.race([queued.promise, deadline, earlyFailure]);
        allowFailure.open();
        assert.deepEqual(await Promise.race([completed, deadline]), [true, true]);
        assert.deepEqual((await readRows()).rows.map(row => row.id), [1, 3], 'rollback must preserve the sibling commit');
        assert.equal(checkouts, 1);
      } finally {
        clearTimeout(timer);
        begin.open(); dirty.open(); allowFailure.open();
        await Promise.allSettled([broken, healthy]);
      }
    }));
  } finally {
    await pool.end();
  }
  console.log('Sibling read and commit survived a real duplicate-key rollback on one lock-owning connection.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

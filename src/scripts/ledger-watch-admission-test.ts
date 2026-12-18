import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';
import { LEDGER_WATCH_TTL_SECONDS, PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { LedgerService } from '../ledger/service';
import { fakeChainSource } from './support/fakeChainSource';
import { loadOpcodes } from '../utils/opcodes';

const owner = `0:${'1'.repeat(64)}`, other = `0:${'2'.repeat(64)}`;
const logger = { info() {}, warn() {}, error() {}, debug() {} };
async function suite(pool: LedgerSqlPool, native: boolean) {
  const store = new PostgresLedgerStore(pool); await store.initialize();
  const service = new LedgerService('localnet', store, fakeChainSource(), loadOpcodes(), logger, 2, {maxWatchedAccounts: 1});
  let enqueued = 0;
  (service as any).enqueue = () => { enqueued++; };
  try {
    const pages = await Promise.all([service.page(owner), service.page(owner)]);
    assert(pages.every(page => !page.coverage.issues.includes('watch_capacity_reached')));
    assert.equal(enqueued, 1, 'concurrent first reads coalesce one admission/enqueue');
    assert.equal(Number((await pool.query('SELECT count(*)::int AS count FROM ledger_watch_accounts')).rows[0].count), 1);
    const old = new Date(Date.now() - 60_000).toISOString();
    await pool.query('UPDATE ledger_watch_accounts SET requested_at=$1', [old]);
    await service.discoveries(owner, {since: old});
    assert(Date.parse((await pool.query('SELECT requested_at FROM ledger_watch_accounts')).rows[0].requested_at) > Date.parse(old));
    assert((await service.page(other)).coverage.issues.includes('watch_capacity_reached'));
    // Capacity is the number of live watches, not of accounts ever watched: once
    // the first owner's watch lapses its slot is free and its row is gone.
    const lapse = (account: string) => pool.query(`UPDATE ledger_watch_accounts SET requested_at=now()-make_interval(secs => $2) WHERE account=$1`, [account, LEDGER_WATCH_TTL_SECONDS + 1]);
    const watched = async () => (await pool.query('SELECT account FROM ledger_watch_accounts ORDER BY account')).rows.map(row => row.account);
    await lapse(owner);
    assert(!(await service.page(other)).coverage.issues.includes('watch_capacity_reached'), 'a lapsed watch holds no capacity');
    assert.equal(await store.watchLive('localnet', owner), false); assert.equal(await store.watchLive('localnet', other), true);
    assert.deepEqual(await watched(), [other], 'the lapsed watch is removed, the admitted one remains');
    assert.deepEqual(await store.activeWatches('localnet'), [other]);
    // A lapsed owner that returns is admitted like a new one: refused while the
    // slot is taken, admitted once it is free again.
    assert((await service.page(owner)).coverage.issues.includes('watch_capacity_reached'));
    await lapse(other);
    assert(!(await service.page(owner)).coverage.issues.includes('watch_capacity_reached'));
    assert.deepEqual(await watched(), [owner]);
    // Expiry is bounded per call and never removes a live watch.
    const lapsed = [3, 4, 5].map(n => `0:${String(n).repeat(64)}`);
    for (const account of lapsed) {
      await pool.query('INSERT INTO ledger_accounts(network,account) VALUES($1,$2)', ['localnet', account]);
      await pool.query(`INSERT INTO ledger_watch_accounts(network,account,requested_at) VALUES($1,$2,now()-make_interval(secs => $3))`, ['localnet', account, LEDGER_WATCH_TTL_SECONDS + 1]);
    }
    assert.equal(await store.expireWatches('localnet', 2), 2); assert.equal(await store.expireWatches('localnet', 2), 1); assert.equal(await store.expireWatches('localnet', 2), 0);
    assert.deepEqual(await watched(), [owner]);
    // Unfinished work is retried only while its watch is live. A lapsed owner
    // leaves the scheduler; the stored chains stay for its next request.
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const retrying = new LedgerService('localnet', store, fakeChainSource(), loadOpcodes(), logger, 2, { maxWatchedAccounts: 2,
      ownerRefresh: async () => { await gate; return { status: 'kept', retry: true, timings: {} as any, generation: null, confirmedRegressions: 0 }; } });
    try {
      assert.equal(await retrying.requestSync(owner), true); assert.equal(await retrying.requestSync(other), true);
      await lapse(other); release();
      const scheduled = (retrying as any).scheduled as Map<string, number>;
      for (let i = 0; i < 200 && scheduled.has(other); i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(scheduled.has(other), false, 'a lapsed watch is not retried'); assert.equal(scheduled.has(owner), true, 'a live watch is retried');
      assert.equal(Number((await pool.query('SELECT count(*)::int AS count FROM ledger_accounts WHERE account=$1', [other])).rows[0].count), 1, 'expiry keeps the account');
    } finally { await retrying.stop(); }
    await pool.query('DELETE FROM ledger_watch_accounts WHERE account<>$1', [owner]);
    // Each visitor holds its own share of the live watches: one that asks for more gives up its oldest and never
    // takes the place another visitor needs.
    {
      await pool.query('DELETE FROM ledger_watch_accounts');
      const shared = new LedgerService('localnet', store, fakeChainSource(), loadOpcodes(), logger, 2, { maxWatchedAccounts: 3, maxWatchesPerClient: 2 });
      (shared as any).enqueue = () => {};
      const owners = [6, 7, 8].map(n => `0:${String(n).repeat(64)}`), late = `0:${'9'.repeat(64)}`;
      try {
        for (const account of owners) assert(!(await shared.page(account, {}, 'visitor-a')).coverage.issues.includes('watch_capacity_reached'), 'a visitor\'s own newest request is admitted');
        assert.deepEqual(await watched(), owners.slice(1), 'beyond its share the visitor gave up the watch it asked for longest ago');
        assert(!(await shared.page(late, {}, 'visitor-b')).coverage.issues.includes('watch_capacity_reached'), 'one visitor cannot hold every watch');
        // A watch another visitor still asks for stays when the first gives it up.
        await shared.page(owners[1], {}, 'visitor-b');
        await pool.query('DELETE FROM ledger_watch_accounts WHERE account=$1', [late]);
        await shared.page(owners[0], {}, 'visitor-a');
        assert.deepEqual(await watched(), owners, 'visitor-b keeps the watch visitor-a released');
        assert.deepEqual((await pool.query(`SELECT account FROM ledger_watch_clients WHERE client='visitor-a' ORDER BY account`)).rows.map(row => row.account), [owners[0], owners[2]]);
        // The service's own requests are exempt from the share.
        for (const account of [late, ...owners]) await shared.requestSync(account);
      } finally { await shared.stop(); }
      await pool.query('DELETE FROM ledger_watch_accounts WHERE account<>$1', [owner]);
      await store.admitWatch('localnet', owner, 1);
    }
    if (native) {
      const client = await pool.connect();
      const schema = (await client.query('SELECT current_schema() AS schema')).rows[0].schema;
      const key = `ledger:${schema}:localnet:watch-admission`;
      await client.query('BEGIN'); await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key]);
      let completed = false; const before = enqueued;
      const waiting = service.page(owner).then(page => {completed = true; return page;});
      await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(completed, false, 'busy admission waits instead of reporting capacity');
      await client.query('COMMIT'); client.release?.();
      assert(!(await waiting).coverage.issues.includes('watch_capacity_reached'));
      assert.equal(enqueued, before + 1, 'the lock waiter still enqueues');
      await pool.query('DELETE FROM ledger_watch_accounts');
      const second = new PostgresLedgerStore(pool);
      assert.deepEqual(await Promise.all([store.admitWatch('localnet', owner, 1), second.admitWatch('localnet', owner, 1)]), [true,true]);
      assert.equal(await store.admitWatch('localnet', other, 1), false);
    }
  } finally { await service.stop(); }
}
async function main() {
  const db = new PGlite(); let tail = Promise.resolve();
  const acquire = async () => {const prior = tail; let release!: () => void; tail = new Promise<void>(resolve => {release = resolve;}); await prior; return release;};
  const query = async (sql: string, params?: any[]) => !params && sql.includes(';') ? {rows: (await db.exec(sql)).at(-1)?.rows ?? []} : db.query(sql, params);
  const pool: LedgerSqlPool = { query: async (sql, params) => {const unlock = await acquire(); try{return await query(sql,params);} finally{unlock();}},
    connect: async () => {const unlock = await acquire(); return {query, release: unlock};}, end: () => db.close() };
  try {await suite(pool, false);} finally{await pool.end();}
  const connectionString = process.env.INDEXER_TEST_DATABASE_URL;
  if (connectionString) {
    if (!['127.0.0.1','localhost','[::1]'].includes(new URL(connectionString).hostname)) throw new Error('Watch native tests require loopback PostgreSQL');
    const schema = `watch_${randomUUID().replace(/-/g, '')}`, admin = new Pool({connectionString, max: 1});
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(connectionString); url.searchParams.set('options', `-c search_path=${schema}`);
    const native = new Pool({connectionString: url.toString(), max: 6});
    try{await suite(native, true);} finally{await native.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
  }
  console.log('Watch admission coalescing, requested time, live-watch capacity, expiry and retry stop passed; native blocking lock runs only with INDEXER_TEST_DATABASE_URL.');
}
main().catch(error => {console.error(error);process.exitCode=1;});

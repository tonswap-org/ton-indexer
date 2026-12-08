import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { isLedgerStorageError, ledgerTransaction, PostgresLedgerStore, type LedgerSqlPool, type OwnerCheckRecord } from '../ledger/store';
import { releasePoolConnectionTest } from './release-pool-connection-test';
import { assertLedgerDatabaseReady, type LedgerCatalog } from '../ledger/schemaReadiness';
import { droppingPool } from './support/droppedConnection';
import { PostgresMarketStore } from '../ledger/marketStore';
import type { CurrentDlmmMarketProjection } from '../ledger/currentDlmmMarketTypes';

async function interruptedUnlocks() {
  let checkedOut = false, failUnlock = true;
  const released: boolean[] = [];
  const pool: LedgerSqlPool = {
    async query() { throw Error('expected a checked-out connection'); },
    async end() {},
    async connect() {
      assert.equal(checkedOut, false, 'the preceding attempt must return the connection slot');
      checkedOut = true;
      return {
        async query(sql) {
          if (sql.includes('current_schema()')) return { rows: [{ schema: 'test' }] };
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
          if (sql.includes('pg_advisory_unlock')) {
            if (failUnlock) throw Error('unlock interrupted');
            return { rows: [{ pg_advisory_unlock: true }] };
          }
          return { rows: [] };
        },
        release(destroy = false) { assert(checkedOut); checkedOut = false; released.push(destroy); },
      };
    },
  };
  const ledger = new PostgresLedgerStore(pool), market = new PostgresMarketStore<CurrentDlmmMarketProjection>(pool, 'dlmm-market-ledger-v2');
  for (const work of [() => ledger.withAccountLock('localnet', 'account', async () => {}), () => ledger.initialize(), () => market.initialize()]) {
    failUnlock = true;
    await assert.rejects(work, /unlock interrupted/);
    assert.equal(released.at(-1), true, 'a session whose advisory lock may still be held must be discarded');
    failUnlock = false;
    await work();
    assert.equal(released.at(-1), false, 'cleanly unlocked connections remain reusable');
  }
}

/** A connection lost inside a ledger transaction or under an account lock (support/droppedConnection): the caller
 * sees the failure that ended the work, never the lost connection's failing ROLLBACK or unlock, the connection is
 * destroyed, and nothing of the transaction is committed. */
async function droppedConnections(base: LedgerSqlPool) {
  const { pool, control } = droppingPool(base), store = new PostgresLedgerStore(pool), account = `0:${'5'.repeat(64)}`;
  for (const at of [/^BEGIN$/, /INSERT INTO ledger_runs/, /^COMMIT$/]) {
    control.at = at;
    const failure = await store.begin('testnet', account, randomUUID()).then(() => undefined, (error: unknown) => error);
    assert(control.thrown, 'the connection was dropped at ' + at);
    assert.equal(failure, control.thrown, 'the error that ended the transaction reaches the caller (dropped at ' + at + ')');
    assert.equal(control.released.at(-1), true, 'a connection whose ROLLBACK failed is destroyed (dropped at ' + at + ')');
    assert(isLedgerStorageError(failure));
    control.thrown = undefined;
    assert.equal(await store.account('testnet', account), null, 'nothing of the dropped transaction is committed (dropped at ' + at + ')');
  }
  const generation = randomUUID();
  await store.begin('testnet', account, generation);
  control.at = /FROM ledger_runs WHERE generation/;
  await assert.rejects(store.append(generation, [], []), error => error === control.thrown);
  assert.equal(control.released.at(-1), true, 'append discards the failed connection');
  control.at = /SELECT current_schema/;
  await assert.rejects(store.withAccountLock('testnet', account, async () => assert.fail()), error => error === control.thrown);
  assert.equal(control.released.at(-1), true, 'a connection lost before the lock key was resolved must be discarded');
  // The work under an account lock fails (here a chain read) and the lock's connection is lost meanwhile: the work's
  // own error is reported, not the unlock's, so the failure is not mislabelled as the database's.
  const sourceFailure = new Error('chain source offline');
  const failure = await store.withAccountLock('testnet', account, async () => { control.at = /pg_advisory_unlock/; throw sourceFailure; })
    .then(() => undefined, (error: unknown) => error);
  assert(control.thrown, 'the lock connection was dropped');
  assert.equal(failure, sourceFailure, 'the work\'s error reaches the caller, not the failed unlock');
  assert.equal(control.released.at(-1), true, 'a connection whose advisory unlock failed is destroyed');
  assert.equal(isLedgerStorageError(failure), false);
}

async function cleanupFailureCases() {
  let discard: boolean | undefined;
  const unconfirmed: LedgerSqlPool = {
    connect: async () => ({ query: unconfirmed.query, release: destroyed => { discard = destroyed; } }),
    query: async () => ({ rows: [{ pg_advisory_unlock: false }] }), end: async () => {},
  };
  await assert.rejects(new PostgresMarketStore(unconfirmed, 'dlmm-market-ledger-v2').initialize(),
    error => error instanceof Error && /unlock/i.test(error.message) && isLedgerStorageError(error),
    'the database could not confirm its own advisory unlock');
  assert.equal(discard, true);
  const causes = [Error('market schema query failed'), Error('readiness statement failed')];
  for (const [index, primary] of causes.entries()) {
    const releases: (boolean | undefined)[] = [];
    const pool: LedgerSqlPool = {
      query: async () => { throw Error('unexpected direct query'); }, end: async () => {},
      async connect() {
        return { release: discard => { releases.push(discard); }, async query(sql) {
          if (sql === 'ROLLBACK' || sql.includes('pg_advisory_unlock')) throw Error('cleanup failed');
          if (sql.startsWith('BEGIN') || sql.includes('pg_advisory_lock')) return { rows: [] };
          throw primary;
        } };
      },
    };
    const work = index === 0 ? new PostgresMarketStore(pool, 'dlmm-market-ledger-v2').initialize()
      : assertLedgerDatabaseReady(pool, '0'.repeat(64), {} as LedgerCatalog);
    await assert.rejects(work, error => error === primary);
    assert.deepEqual(releases, [true]);
  }
}

async function lockSessionOwnership() {
  const commands: string[] = [];
  const unlocked: string[] = [];
  const releases: boolean[] = [];
  let unconfirmedKey: string | undefined;
  let checkouts = 0;
  const pool: LedgerSqlPool = {
    async connect() {
      checkouts++;
      return { release(destroy = false) { releases.push(destroy); }, async query(sql, params) {
        commands.push(sql);
        if (sql.includes('current_schema()')) return { rows: [{ schema: 'release' }] };
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (sql.includes('pg_advisory_unlock')) {
          unlocked.push(params![0]);
          return { rows: [{ pg_advisory_unlock: params![0] !== unconfirmedKey }] };
        }
        return { rows: [] };
      } };
    },
    async query() { throw Error('A protected statement used another session'); },
    async end() {},
  };
  const store = new PostgresLedgerStore(pool);
  let resume!: () => void, lateWrite!: Promise<unknown>;
  const later = new Promise<void>(resolve => { resume = resolve; });
  await store.withAccountLock('testnet', 'owner', async () => {
    await Promise.all([
      // The market publisher uses the underlying pool for its transaction.
      ledgerTransaction(pool, async client => { await client.query('market write'); }),
      store.pool.query('owner write'),
    ]);
    assert(await store.withAccountLock('testnet', 'dependency', async () => {
      await store.pool.query('dependency write');
      lateWrite = later.then(() => store.pool.query('stale dependency write'));
    }));
    resume();
    await assert.rejects(lateWrite, isLedgerStorageError);
    await store.pool.query('owner finishing');
  });
  assert.equal(checkouts, 1, 'all protected SQL uses the actual advisory-lock backend');
  assert.deepEqual(commands.slice(commands.indexOf('BEGIN'), commands.indexOf('COMMIT') + 1), ['BEGIN', 'market write', 'COMMIT']);
  assert(commands.includes('owner finishing') && commands.includes('dependency write') && !commands.includes('stale dependency write'));

  await store.withAccountLock('testnet', 'owner', async () => {
    // PostgreSQL grants a repeated session lock to its current backend.
    // Distinct callbacks on that backend must still compete for the wallet.
    const results = await Promise.all([
      store.withAccountLock('testnet', 'wallet', async () => { await setImmediate(); }),
      store.withAccountLock('testnet', 'wallet', async () => {}),
    ]);
    assert.deepEqual(results, [true, false], 'only the first sibling may refresh the same wallet');
    assert(await store.withAccountLock('testnet', 'wallet', async () => {}));

    commands.length = 0;
    await Promise.all(['first', 'second'].map(wallet => store.withAccountLock('testnet', wallet, async () => {
      await ledgerTransaction(pool, async client => {
        await client.query(wallet + ' debit');
        await setImmediate();
        await client.query(wallet + ' credit');
      });
    })));
    for (const wallet of ['first', 'second']) {
      const debit = commands.indexOf(wallet + ' debit');
      assert.deepEqual(commands.slice(debit - 1, debit + 3), ['BEGIN', wallet + ' debit', wallet + ' credit', 'COMMIT']);
    }
  });
  assert.equal(checkouts, 2, 'nested callbacks and their transactions need only the outer checkout');

  const sourceError = new Error('wallet read failed');
  for (const failedUnlock of [false, true]) {
    unconfirmedKey = failedUnlock ? 'ledger:release:testnet:failed' : undefined;
    commands.length = unlocked.length = releases.length = 0;
    let sibling!: Promise<boolean>;
    await assert.rejects(store.withAccountLock('testnet', 'owner', async () => {
      sibling = store.withAccountLock('testnet', 'pending', async () => {
        await setImmediate();
        assert.deepEqual(releases, [], 'the owner must stay checked out while the sibling awaits its source');
        await store.pool.query('pending wallet write');
      });
      await Promise.all([sibling, store.withAccountLock('testnet', 'failed', async () => { throw sourceError; })]);
    }), error => error === sourceError);
    if (failedUnlock) {
      await assert.rejects(sibling, isLedgerStorageError);
      assert(!commands.includes('pending wallet write'));
    } else {
      assert(await sibling);
      assert.deepEqual(unlocked, ['failed', 'pending', 'owner'].map(key => 'ledger:release:testnet:' + key));
    }
    assert.deepEqual(releases, [failedUnlock]);
  }
}

async function main() {
  await lockSessionOwnership();
  await releasePoolConnectionTest();
  await cleanupFailureCases();
  await interruptedUnlocks();
  const db = new PGlite();
  const pool: LedgerSqlPool = {
    query: async (sql, params) => !params && sql.includes(';') ? { rows: (await db.exec(sql)).at(-1)?.rows ?? [] } : db.query(sql, params),
    connect: async () => pool, end: () => db.close(),
  };
  const store = new PostgresLedgerStore(pool), owner = `0:${'1'.repeat(64)}`;
  try {
    await store.initialize();
    await droppedConnections(pool);
    assert.equal(await store.ownerCheck('testnet', owner), null);
    const generation = randomUUID();
    await store.begin('testnet', owner, generation);
    await store.project(generation, { events: [], projectionScope: { kind: 'owner', owner, physicalAccounts: [owner] } }, [], []);
    await store.complete('testnet', owner, generation);
    const before = (await db.query('SELECT to_jsonb(a) AS account,to_jsonb(r) AS run,to_jsonb(c) AS coverage FROM ledger_accounts a JOIN ledger_runs r ON r.generation=a.current_generation JOIN ledger_projection_coverage c USING(generation)')).rows;
    const record: OwnerCheckRecord = { checkedAt: '2026-10-13T04:05:06.123Z', boundary: { seqno: 100, utime: 1791850000 },
      headVector: [{ account: owner, headLt: null, headHash: null }], pendingAccounts: [], bindings: { wallet: true }, unresolved: false, errorCode: null };
    await store.saveOwnerCheck('testnet', owner, record);
    assert.deepEqual(await store.ownerCheck('testnet', owner), record);
    const changed = { ...record, checkedAt: '2026-10-13T04:06:06.123Z', boundary: { seqno: 101, utime: 1791850001 },
      pendingAccounts: [owner], bindings: { wallet: false }, unresolved: true, errorCode: 'source_unavailable' };
    await store.saveOwnerCheck('testnet', owner, changed);
    assert.deepEqual(await store.ownerCheck('testnet', owner), changed);
    assert.equal((await db.query<{ count: number }>('SELECT count(*)::int AS count FROM ledger_owner_checks')).rows[0].count, 1);
    assert.equal(await store.ownerCheck('mainnet', owner), null);
    assert.deepEqual((await db.query('SELECT to_jsonb(a) AS account,to_jsonb(r) AS run,to_jsonb(c) AS coverage FROM ledger_accounts a JOIN ledger_runs r ON r.generation=a.current_generation JOIN ledger_projection_coverage c USING(generation)')).rows, before,
      'owner rechecks never alter immutable publication or coverage');
    console.log('owner check insert/update round trip, network isolation, publication immutability and dropped connections passed');
  } finally { await db.close(); }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

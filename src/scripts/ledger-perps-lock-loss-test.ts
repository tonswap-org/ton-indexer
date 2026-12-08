/** A worker waiting for a chain head must lose write authority if its backend
 * dies and a second worker takes over the generation. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';
import { PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { createReleaseLedgerPool } from '../ledger/releasePool';
import { PerpsRangeService } from '../ledger/perpsRange';
import { releaseDatabaseSchema } from '../releaseState';
import { loadOpcodes } from '../utils/opcodes';
import { fixtureChainSource } from './support/chainFixture';

async function database() {
  const url = process.env.INDEXER_TEST_DATABASE_URL;
  const ddl = readFileSync(resolve(__dirname, '../../sql/ledger.sql'), 'utf8');
  if (url) {
    assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname));
    const hash = randomBytes(32).toString('hex');
    const admin = new Pool({ connectionString: url, max: 1 });
    const pool = await createReleaseLedgerPool(url, hash);
    await pool.query(ddl);
    return { pool, terminate: async (pid: number) => {
      assert.equal((await admin.query('SELECT pg_terminate_backend($1, 5000) AS killed', [pid])).rows[0].killed, true);
    }, close: async () => {
      try { await pool.end(); await admin.query('DROP SCHEMA "' + releaseDatabaseSchema(hash) + '" CASCADE'); }
      finally { await admin.end(); }
    } };
  }
  // PGlite has one session. Clear exactly its advisory locks at the simulated
  // disconnect; the caller below rejects subsequent queries on that wrapper.
  const db = new PGlite();
  await db.exec(ddl);
  const pool: LedgerSqlPool = { query: (sql, args) => db.query(sql, args),
    connect: async () => ({ query: pool.query }), end: () => db.close() };
  return { pool, terminate: async (_pid: number) => { await db.query('SELECT pg_advisory_unlock_all()'); }, close: pool.end };
}

async function main() {
  const db = await database();
  let enterHead!: () => void, resumeHead!: () => void;
  const arrived = new Promise<void>(resolve => { enterHead = resolve; });
  const resume = new Promise<void>(resolve => { resumeHead = resolve; });
  const lost = Object.assign(Error('simulated lock backend lost'), { code: '57P01' });
  let terminate: (() => Promise<void>) | undefined;
  const firstPool: LedgerSqlPool = { ...db.pool, connect: async () => {
    const client = await db.pool.connect();
    let gone = false;
    return {
      async query(sql, params) {
        if (gone) throw lost;
        const answer = await client.query(sql, params);
        if (sql.includes('pg_try_advisory_lock') && answer.rows[0]?.locked) {
          const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
          terminate = async () => { await db.terminate(pid); gone = !process.env.INDEXER_TEST_DATABASE_URL; };
        }
        return answer;
      },
      release: destroy => client.release?.(destroy),
    };
  } };
  const first = new PerpsRangeService('localnet', new PostgresLedgerStore(firstPool), fixtureChainSource({
    head: async () => { enterHead(); await resume; return { seqno: 1, utime: 1 }; },
  }), loadOpcodes(), {});
  const replacementError = Error('replacement chain read failed');
  const second = new PerpsRangeService('localnet', new PostgresLedgerStore(db.pool), fixtureChainSource({
    head: async () => { throw replacementError; },
  }), loadOpcodes(), {});
  let stale: Promise<unknown> | undefined;
  try {
    await first.stop(); // Use explicit collect() calls, without the background queue.
    const owner = '0:' + '1'.repeat(64);
    await first.page(owner, { scope: 'perps', fromUtime: 1, toUtime: 2 });
    const gen = (await db.pool.query('SELECT generation FROM ledger_perps_ranges WHERE account=$1', [owner])).rows[0].generation;
    const row = async () => (await db.pool.query('SELECT status,error_code,backoff_seconds FROM ledger_perps_ranges WHERE generation=$1', [gen])).rows[0];
    stale = first.collect(gen).then(() => undefined, error => error);
    await Promise.race([arrived, stale.then(() => assert.fail('first worker never reached its head read'))]);
    assert(terminate);
    await terminate();
    await assert.rejects(second.collect(gen), error => error === replacementError);
    const terminal = await row();
    assert.equal(terminal.status, 'failed');
    resumeHead();
    await stale;
    assert.deepEqual(await row(), terminal, 'the old worker overwrote the replacement worker\'s terminal result');
  } finally {
    resumeHead();
    await stale;
    await Promise.all([first.stop(), second.stop()]);
    await db.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

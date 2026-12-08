import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { createReleaseLedgerPool } from '../ledger/releasePool';
import { ledgerTransaction } from '../ledger/store';
import { createRuntimeMetrics } from '../runtimeMetrics';
import { releaseDatabaseSchema } from '../releaseState';
import { terminatedBackend } from './support/droppedConnection';

async function scripted() {
  const hash = 'a'.repeat(64), schema = releaseDatabaseSchema(hash);
  const driver = require('pg'), realPool = driver.Pool;
  let raw!: ScriptedPool;
  const fatal = terminatedBackend();
  let failure: Error | undefined;
  class Client extends EventEmitter {
    destroyed = false;
    async query(sql: string) {
      // A FATAL response can reject a running statement before pg emits its later socket error.
      if (sql === 'terminated statement') throw fatal;
      if (failure && sql.includes('pg_advisory_xact_lock')) { this.emit('error', fatal); throw failure; }
      if (sql.includes('current_schema')) return { rows: [{ schema, path: schema }] };
      if (sql.startsWith('SELECT manifest_hash')) return { rows: [{ manifest_hash: hash }] };
      return { rows: [] };
    }
    release(discard?: boolean) { this.destroyed = !!discard; raw.emit('release', discard, this); }
  }
  class ScriptedPool extends EventEmitter {
    client = new Client();
    constructor() { super(); raw = this; }
    async connect() {
      if (this.client.destroyed) this.client = new Client();
      this.emit('acquire', this.client);
      return this.client;
    }
    async end() {}
  }
  driver.Pool = ScriptedPool;
  try {
    const pool = await createReleaseLedgerPool('postgres://localhost/test', hash);
    try {
      raw.emit('error', fatal, raw.client);
      const checkedOut = await pool.connect(), lost = raw.client;
      lost.emit('error', fatal);
      await assert.rejects(checkedOut.query('SELECT 1'), error => error === fatal);
      checkedOut.release?.();
      assert(lost.destroyed);
      assert.equal(lost.listenerCount('error'), 0);
      await pool.query('SELECT 1');
      assert.notEqual(raw.client, lost);
      assert.equal(raw.client.listenerCount('error'), 0);
      const terminated = raw.client;
      await assert.rejects(pool.query('terminated statement'), error => error === fatal);
      assert(terminated.destroyed, 'a statement-level FATAL must not reenter the idle pool while its socket is closing');
      await pool.query('SELECT 1');
      assert.notEqual(raw.client, terminated);
    } finally { await pool.end(); }
    failure = Error('original startup statement failure');
    await assert.rejects(createReleaseLedgerPool('postgres://localhost/test', hash), error => error === failure);
    assert(raw.client.destroyed);
  } finally { driver.Pool = realPool; }
}

async function native(url: string) {
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname), 'isolated loopback PostgreSQL required');
  const hash = randomBytes(32).toString('hex'), schema = releaseDatabaseSchema(hash);
  const admin = new Pool({ connectionString: url, max: 1 });
  const metrics = createRuntimeMetrics();
  const pool = await createReleaseLedgerPool(url, hash, { size: 1, metrics });
  const until = async (check: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 500; i++) { if (await check()) return; await delay(10); }
    assert.fail('PostgreSQL did not reach the expected connection state');
  };
  const reported = (state: string) => metrics.prometheus().includes('state="' + state + '"} 1');
  const pidQuery = 'SELECT pg_backend_pid() AS pid';
  const kill = async (pid: number) => assert((await admin.query('SELECT pg_terminate_backend($1) AS killed', [pid])).rows[0].killed);
  const terminateDuring = async (pid: number, sql: string) => {
    await until(async () => !!(await admin.query(
      "SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query=$2 AND wait_event='PgSleep'", [pid, sql])).rowCount);
    await kill(pid);
  };
  const wasTerminated = (error: unknown) => error instanceof Error && 'code' in error && error.code === '57P01';
  try {
    for (const mode of ['idle', 'between', 'statement'] as const) {
      const pid = (await pool.query(pidQuery)).rows[0].pid;
      if (mode === 'idle') {
        await kill(pid);
        await until(() => reported('idle'));
      } else {
        const work = ledgerTransaction(pool, async client => {
          assert.equal((await client.query(pidQuery)).rows[0].pid, pid);
          if (mode === 'between') { await kill(pid); await until(() => reported('checked_out')); return client.query('SELECT 1'); }
          const pending = client.query('SELECT pg_sleep(10)');
          const rejected = assert.rejects(pending, wasTerminated);
          try { await terminateDuring(pid, 'SELECT pg_sleep(10)'); } finally { await rejected; }
          return pending;
        });
        await assert.rejects(work, wasTerminated);
      }
      assert.notEqual((await pool.query(pidQuery)).rows[0].pid, pid);
    }
    const pid = (await pool.query(pidQuery)).rows[0].pid;
    // Hold the opening wire command before it returns to ledgerTransaction. Every
    // query and release still goes through the size-one production release pool.
    const openingSql = 'BEGIN; SELECT pg_sleep(10)';
    const opening = ledgerTransaction({ ...pool, async connect() {
      const client = await pool.connect();
      return { ...client, query: (sql, params) => client.query(sql === 'BEGIN' ? openingSql : sql, params) };
    } }, async () => assert.fail('The callback ran after the opening BEGIN was terminated'));
    const rejected = assert.rejects(opening, wasTerminated);
    try { await terminateDuring(pid, openingSql); } finally { await rejected; }
    assert.notEqual((await pool.query(pidQuery)).rows[0].pid, pid);
  } finally {
    try { await pool.end(); await admin.query('DROP SCHEMA "' + schema + '" CASCADE'); }
    finally { await admin.end(); }
  }
}

export async function releasePoolConnectionTest() {
  await scripted();
  const url = process.env.INDEXER_TEST_DATABASE_URL;
  if (url) await native(url);
  else console.log('Native PostgreSQL release pool backend termination skipped (INDEXER_TEST_DATABASE_URL absent).');
  console.log('Release pool handles idle and checked-out connection errors and preserves startup failures.');
}
if (require.main === module) releasePoolConnectionTest().catch(error => { console.error(error); process.exitCode = 1; });

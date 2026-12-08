import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';
import type { LedgerSqlPool } from '../ledger/store';
import { embeddedReplayPool } from './support/embeddedReplayPool';
import { droppingPool } from './support/droppedConnection';
import { persistentBoundaryMismatch } from './account-replay-boundary-test';
import { abandonedWalk } from './account-replay-abandoned-walk-test';
import { t3OperationFixture } from './current-t3-operation-evidence-test';
import { bindOrderRelease } from '../orders/discovery';
import { verifiedOrderTransaction } from '../orders/evidence';
import { PostgresOrderStore } from '../runtime/orderStore';
import { canonicalPhysicalMessage, createPhysicalEvidenceReader, type PhysicalBoundary } from '../runtime/physicalEvidence';
import type { ChainSource } from '../data/dataSource';
import { loadCommonMessageInfo } from '@ton/core';
import { PostgresReplayStore } from '../runtime/pgReplayStore';
import { MemoryReplayStore, type ReplayStore, type ReplayCursor } from '../runtime/replayStore';

const sql = readFileSync(resolve(__dirname, '../../sql/ledger.sql'), 'utf8');
const manifest = 'a'.repeat(64), account = '0:' + 'b'.repeat(64);
const cursor = (n: number): ReplayCursor => ({ lt: String(n), hash: n.toString(16).padStart(64, '0'), seqno: n });
const scope = 'receipt-test', version = 'test-v1';
const values = (key: string, value: string) => new Map([[key, Buffer.from(value)]]);
const step = async (store: ReplayStore, n: number) => store.transaction(scope, account, version, async tx => {
  await tx.write(values('root', 'root-' + n));
  await tx.advance(cursor(n));
});
const state = (store: ReplayStore, v = version) => store.transaction(scope, account, v, async tx =>
  [tx.cursor, (await tx.get(['root'])).get('root')?.toString()]);
const expected = (n: number) => [cursor(n), 'root-' + n];
const generation = (store: ReplayStore, v = version) => store.transaction(scope, account, v, async tx => tx.generation);

async function operations(store: ReplayStore) {
  const original = await generation(store);
  await step(store, 1);
  await Promise.all([1, 2].map(() => store.transaction(scope, account, version, async tx => {
    const n = Number(tx.cursor!.lt) + 1;
    await tx.write(values('root', 'root-' + n));
    await tx.advance(cursor(n));
  })));
  assert.deepEqual(await state(store), expected(3));
  for (const advanceFirst of [false, true]) {
    await assert.rejects(store.transaction(scope, account, version, async tx => {
      await tx.write(values('root', 'uncommitted'));
      if (advanceFirst) await tx.advance(cursor(4));
      throw Error('injected between update and commit');
    }), /injected/);
    assert.deepEqual(await state(store), expected(3));
  }
  await store.transaction(scope, account, version, async tx => {
    const binary = Buffer.from([0, 127, 128, 255]);
    await tx.write(new Map([['p:02', binary], ['p:01', binary], ['p:00', binary], ['p;', binary]]));
    assert.deepEqual(await tx.scan('p:', null, 1), [{ key: 'p:00', value: binary }]);
    assert.deepEqual((await tx.scan('p:', 'p:00', 9)).map(x => x.key), ['p:01', 'p:02']);
    assert.deepEqual(await tx.scan('p:', 'q', 9), []);
    assert.deepEqual(await tx.scan('q', null, 9), []);
    await tx.write(new Map([['p:01', null]]));
    assert.deepEqual((await tx.scan('p:', null, 9)).map(x => x.key), ['p:00', 'p:02']);
    const v = await tx.get(['p:02', 'absent']); assert.equal(v.size, 1); assert.deepEqual(v.get('p:02'), binary);
  });
  assert.deepEqual(await state(store, 'new-schema'), [null, undefined]);
  assert.notEqual(await generation(store, 'new-schema'), original);
  assert.deepEqual(await state(store), expected(3));
  await assert.rejects(store.transaction(scope, account, version, async tx => {
    await tx.reset();
    assert.notEqual(tx.generation, original);
    assert.equal(tx.cursor, null); assert.equal((await tx.get(['root'])).size, 0);
    throw Error('injected reset rollback');
  }), /reset rollback/);
  assert.deepEqual(await state(store), expected(3));
  assert.equal(await generation(store), original);
  await store.transaction(scope, account, version, tx => tx.reset());
  assert.deepEqual(await state(store), [null, undefined]);
  assert.notEqual(await generation(store), original);
  await step(store, 3);
}

const insertSource = (pool: LedgerSqlPool, n: number) => {
  const r = cursor(n);
  return pool.query(`INSERT INTO current_transaction_evidence(manifest_hash,account,lt,hash,containing_seqno,evidence)
    VALUES($1,$2,$3,$4,$5,'{}') ON CONFLICT DO NOTHING`, [manifest, account, r.lt, r.hash, r.seqno]);
};

async function sqlOperations(pool: LedgerSqlPool) {
  // This tests storage with synthetic row identities. Native evidence suites
  // separately exercise the authenticated decoder that authorizes an advance.
  const store = new PostgresReplayStore(pool, manifest), revision = await store.sourceRevision(account);
  for (let n = 1; n <= 5; n++) await insertSource(pool, n);
  await operations(store);
  await assert.rejects(store.transaction(scope, account, version, async tx => {
    await tx.write(values('root', 'bad-seqno')); await tx.advance({ ...cursor(4), seqno: 10 });
  }), /original retained boundary/);
  assert.deepEqual(await state(new PostgresReplayStore(pool, manifest)), expected(3));
  await insertSource(pool, 1);
  assert.equal(await store.sourceRevision(account), revision);
  const priorGeneration = await generation(store);
  // The cursor row stays at 3. Replacing the oldest row must still invalidate
  // credits which were derived from it, even if that row's LT/hash are unchanged.
  await pool.query('UPDATE current_transaction_evidence SET evidence=$1 WHERE lt=1', [{ replaced: true }]);
  assert.notEqual(await store.sourceRevision(account), revision);
  assert.notEqual(await generation(store), priorGeneration);
  assert.deepEqual(await state(store), [null, undefined]);
  await step(store, 3);
  await pool.query('DELETE FROM current_transaction_evidence WHERE lt=1');
  await insertSource(pool, 1);
  assert.deepEqual(await state(store), [null, undefined]);
  await step(store, 3);
  // A transaction which rolls back its source mutation also rolls back the
  // associated invalidation trigger's revision.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM current_transaction_evidence WHERE lt=3');
    await client.query('ROLLBACK');
  } finally { client.release?.(); }
  assert.deepEqual(await state(store), expected(3));
  assert.deepEqual(await state(new PostgresReplayStore(pool, 'f'.repeat(64))), [null, undefined]);
  // One client runs one statement at a time: overlapping statements of a replay transaction are refused (the driver
  // would queue them, deprecated in pg 8 and an error in pg 9) and the transaction rolls back; none runs after it ends.
  await assert.rejects(store.transaction(scope, account, version, async tx => {
    await tx.write(values('root', 'overlap')); await Promise.all([tx.scan('k/', null, 10), tx.get(['root'])]);
  }), /must not overlap/);
  assert.deepEqual(await state(store), expected(3));
  let leaked!: Parameters<Parameters<ReplayStore['transaction']>[3]>[0];
  await store.transaction(scope, account, version, async tx => { leaked = tx; });
  await assert.rejects(leaked.get(['root']), /has ended/);
}

/** A connection lost inside a replay transaction, at each kind of statement: the caller sees the failure that ended
 * the transaction, never the dead connection's failing ROLLBACK, the client is destroyed rather than reused, and the
 * committed state is untouched. */
async function droppedConnections(base: LedgerSqlPool) {
  const { pool, control } = droppingPool(base), store = new PostgresReplayStore(pool, manifest);
  const before = await state(store);
  for (const at of [/^BEGIN$/, /^LOCK TABLE/, /FROM current_account_replays WHERE/, /INSERT INTO current_account_replay_entries/,
    /^UPDATE current_account_replays r SET last_lt/, /^COMMIT$/]) {
    control.at = at;
    const failure = await store.transaction(scope, account, version, async tx => {
      await tx.write(values('root', 'dropped'));
      await tx.advance(cursor(Number(tx.cursor!.lt) + 1));
    }).then(() => undefined, (error: unknown) => error);
    assert(control.thrown, 'the connection was dropped at ' + at);
    assert.equal(failure, control.thrown, 'the error that ended the transaction reaches the caller (dropped at ' + at + ')');
    assert.equal(control.released.at(-1), true, 'a connection whose ROLLBACK failed is destroyed (dropped at ' + at + ')');
    control.thrown = undefined;
    assert.deepEqual(await state(store), before, 'nothing of the dropped transaction is committed (dropped at ' + at + ')');
    assert.notEqual(control.released.at(-1), true, 'a healthy connection goes back to the pool');
  }
}

/** The same against a real server: another session terminates the backend of a replay transaction while one of its
 * statements waits on a lock that session holds. pg reports 57P01 for that statement and an uncoded error for the
 * ROLLBACK after it. */
async function killedNativeStatement(url: string) {
  const pool = new Pool({ connectionString: url, max: 2 });
  // One session holds the lock while another observes and terminates the blocked writer.
  const admin = new Pool({ connectionString: url, max: 2 });
  // A dead connection makes pg emit 'error' on its client (and on the pool once idle); without listeners Node exits.
  pool.on('error', () => undefined); pool.on('connect', client => client.on('error', () => undefined));
  try {
    const store = new PostgresReplayStore(pool as unknown as LedgerSqlPool, manifest), before = await state(store);
    const id = await generation(store), holder = await admin.connect();
    try {
      await holder.query('BEGIN');
      await holder.query("INSERT INTO current_account_replay_entries(replay_id,key,value) VALUES($1,'root','\\x00')", [id]);
      const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const write = store.transaction(scope, account, version, async tx => { await tx.write(values('root', 'killed')); })
        .then(() => undefined, (error: unknown) => error);
      let waiting: number | undefined;
      for (let i = 0; i < 400 && waiting === undefined; i++) {
        waiting = (await admin.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [holderPid])).rows[0]?.pid;
        if (waiting === undefined) await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert(waiting !== undefined, 'a statement of the replay transaction waits on the held lock');
      assert.equal((await admin.query('SELECT pg_terminate_backend($1) AS terminated', [waiting])).rows[0].terminated, true);
      const failure = await write as { code?: string; message?: string };
      assert.equal(failure?.code, '57P01', 'the terminated statement\'s own error reaches the caller, not the ROLLBACK\'s: ' + failure?.message);
    } finally {
      try { await holder.query('ROLLBACK'); }
      finally { holder.release(true); }
    }
    assert.deepEqual(await state(store), before, 'the next transaction runs on a new connection and sees the committed state');
  } finally { await pool.end(); await admin.end(); }
}

async function numericBoundaryRanges(pool: LedgerSqlPool) {
  const fixture = t3OperationFixture(), release = bindOrderRelease(fixture.manifest), store = new PostgresOrderStore(pool, release);
  const owner = fixture.rows[0].evidence.account;
  const source = fixture.rows.filter(r => r.evidence.account === owner);
  const keys = source.map(r => verifiedOrderTransaction(r.evidence).tx.lt).sort((a, b) => a < b ? -1 : 1);
  assert.notDeepEqual(keys.map(String), keys.map(String).sort(), 'fixture crosses an LT decimal width');
  for (const row of source) await store.retain(row.evidence, row.seqno);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // At this tiny fixture size a sequential scan is also cheap. Prove the
    // actual range queries can satisfy each ORDER BY from the same primary key.
    await client.query('SET LOCAL enable_seqscan=off');
    await client.query('SET LOCAL enable_bitmapscan=off');
    const inspected = new PostgresOrderStore({ ...pool, query: async (q, args) => {
      const explain = await client.query('EXPLAIN (COSTS OFF) ' + q, args);
      const plan = explain.rows.map(r => r['QUERY PLAN']).join('\n');
      assert.match(plan, /Index Scan(?: Backward)? using current_transaction_evidence_pkey/); assert.doesNotMatch(plan, /Sort/);
      return client.query(q, args);
    } }, release);
    assert.deepEqual((await inspected.evidenceAfter(owner, '0', 64)).map(row => row.lt), keys.map(String));
    assert.deepEqual((await inspected.evidenceChain(owner, String(keys.at(-1)), 64)).map(row => row.lt), keys.map(String).reverse());
  } finally { try { await client.query('ROLLBACK'); } finally { client.release?.(); } }
  // The short ranges the message probes read are numeric too, at cutoffs on
  // either side of the fixture's width change, in the database's collation.
  const ordered = keys.map(String);
  for (const lt of ['1', '9000000', '999999999']) {
    const after = ordered.filter(v => BigInt(v) > BigInt(lt)).slice(0, 4), chain = ordered.filter(v => BigInt(v) <= BigInt(lt)).reverse().slice(0, 4);
    assert.deepEqual((await store.evidenceAfter(owner, lt, 4)).map(row => row.lt), after);
    assert.deepEqual((await store.evidenceChain(owner, lt, 4)).map(row => row.lt), chain);
  }
  await messageProbes(pool, fixture);
}

/** Every internal message between two retained accounts of the native T3
 * capture is matched to its consumer and its sender from retained rows alone:
 * the chain source throws on any read. In decimal-text order a probe across an
 * LT width change misses the neighbour (the consumer at 49000000 of a message
 * created at 47000002 sorts after 101000000 and later rows; the sender at
 * 11000000 of a message created at 11000001 sorts below 7000000). */
async function messageProbes(pool: LedgerSqlPool, fixture: ReturnType<typeof t3OperationFixture>) {
  const release = bindOrderRelease(fixture.manifest), store = new PostgresOrderStore(pool, release);
  for (const row of fixture.rows) await store.retain(row.evidence, row.seqno);
  const source = new Proxy({}, { get: (_, name) => { throw Error('chain read ' + String(name) + ' in a retained message probe'); } }) as ChainSource;
  const reader = createPhysicalEvidenceReader(source, store, fixture.head, { newTransactions: 0 });
  const id = (row: PhysicalBoundary) => verifiedOrderTransaction(row.evidence).hash;
  const emitted = new Map<string, PhysicalBoundary>();
  for (const row of fixture.rows) for (const cell of verifiedOrderTransaction(row.evidence).outgoing.values())
    emitted.set(canonicalPhysicalMessage(cell).hash().toString('hex'), row);
  let probes = 0, crossing = 0;
  for (const receiver of fixture.rows) {
    const incoming = verifiedOrderTransaction(receiver.evidence).incoming;
    if (!incoming) continue;
    const info = loadCommonMessageInfo(incoming.beginParse()), origin = emitted.get(canonicalPhysicalMessage(incoming).hash().toString('hex'));
    if (info.type !== 'internal' || !origin) continue;
    const received = verifiedOrderTransaction(receiver.evidence).tx.lt, sent = verifiedOrderTransaction(origin.evidence).tx.lt;
    const consumer = await reader.consumer(receiver.evidence.account, incoming, origin);
    const sender = await reader.sender(origin.evidence.account, receiver);
    assert.equal(id(consumer), id(receiver), 'retained consumer of a message created at ' + info.createdLt);
    assert.equal(id(sender), id(origin), 'retained sender of a message created at ' + info.createdLt);
    for (const [probe, lt] of [[consumer, received], [sender, sent]] as const) {
      const exact = await reader.exact(probe.evidence.account, String(lt), id(probe));
      // Compare a digest to keep large original BOCs out of assertion diagnostics.
      assert.equal(createHash('sha256').update(JSON.stringify(probe.evidence)).digest('hex'),
        createHash('sha256').update(JSON.stringify(exact.evidence)).digest('hex'), 'probe and exact evidence bytes');
    }
    probes++;
    if (new Set([sent, info.createdLt, received].map(v => String(v).length)).size > 1) crossing++;
  }
  assert(probes >= 80 && crossing > 0, `message probes ${probes}, across an LT width ${crossing}`);
}

async function childWriter(directory: string) {
  // libpq accepts both URI schemes; anything else is a PGlite data directory.
  const native = /^postgres(ql)?:\/\//.test(directory), db = native ? undefined : new PGlite(directory);
  const pool = native ? new Pool({ connectionString: directory, max: 1 }) as unknown as LedgerSqlPool : embeddedReplayPool(db!);
  const store = new PostgresReplayStore(pool, manifest);
  await store.transaction(scope, account, version, async tx => {
    assert.deepEqual(tx.cursor, cursor(3));
    await tx.write(values('root', 'never-committed'));
    process.send!('entries written');
    // Keep the worker alive with the SQL transaction open until SIGKILL.
    await new Promise<never>(() => { setInterval(() => {}, 60_000); });
  });
}

/** A separate Node process holds an open native transaction with derived
 * entries written and the cursor not yet advanced, and is killed with SIGKILL. */
async function killedNativeWriter(url: string, pool: LedgerSqlPool) {
  const store = new PostgresReplayStore(pool, manifest);
  assert.deepEqual(await state(store), expected(3));
  const writer = fork(__filename, ['--child-writer', url], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const closed = once(writer, 'exit');
  try {
    const first = await Promise.race([once(writer, 'message'), closed]);
    assert.equal(first[0], 'entries written', 'child reached its open uncommitted SQL write');
  } finally { writer.kill('SIGKILL'); await closed; }
  assert.deepEqual(await state(store), expected(3), 'first read after native writer SIGKILL');
  await step(store, 4);
  assert.deepEqual(await state(store), expected(4));
  await pool.query('TRUNCATE current_transaction_evidence CASCADE');
  assert.deepEqual(await state(store), [null, undefined]);
}

async function embeddedTests() {
  const scratch = resolve('.local'); mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(resolve(scratch, 'replay-pglite-'));
  try {
    let db = new PGlite(directory);
    await db.exec(sql); await db.exec(sql);
    let pool = embeddedReplayPool(db);
    await sqlOperations(pool); await droppedConnections(pool); await numericBoundaryRanges(pool); await pool.end();
    const writer = fork(__filename, ['--child-writer', directory], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const closed = once(writer, 'exit');
    try {
      const first = await Promise.race([once(writer, 'message'), closed]);
      assert.equal(first[0], 'entries written', 'child reached its open uncommitted SQL write');
    } finally {
      writer.kill('SIGKILL'); await closed;
    }
    db = new PGlite(directory); pool = embeddedReplayPool(db);
    try {
      const resumed = new PostgresReplayStore(pool, manifest);
      assert.deepEqual(await state(resumed), expected(3), 'first read after writer SIGKILL');
      await step(resumed, 4);
      assert.deepEqual(await state(resumed), expected(4));
      await pool.query('TRUNCATE current_transaction_evidence CASCADE');
      assert.deepEqual(await state(resumed), [null, undefined]);
    } finally { await pool.end(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

async function main() {
  const mem = new MemoryReplayStore();
  await operations(mem); const old = await generation(mem); mem.invalidate(account);
  assert.deepEqual(await state(mem), [null, undefined]); assert.notEqual(await generation(mem), old);
  await embeddedTests();
  await persistentBoundaryMismatch();
  await abandonedWalk();
  console.log('Memory and embedded PostgreSQL passed replay atomicity, dropped connections, forked-writer SIGKILL/disk reopen, cursor/source binding, version isolation, re-ingestion invalidation and ordered byte reads.');
  const url = process.env.INDEXER_TEST_DATABASE_URL;
  if (!url) { console.log('Native PostgreSQL independent connections skipped (INDEXER_TEST_DATABASE_URL absent).'); return; }
  const conn = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(conn.hostname)) throw Error('Expected isolated loopback PostgreSQL');
  const schema = 'replay_' + randomUUID().replaceAll('-', ''), admin = new Pool({ connectionString: url, max: 1 });
  let created = false;
  try {
    await admin.query('CREATE SCHEMA ' + schema); created = true;
    conn.searchParams.set('options', '-c search_path=' + schema);
    const pool = new Pool({ connectionString: conn.toString(), max: 6 });
    try {
      await pool.query(sql); await sqlOperations(pool); await numericBoundaryRanges(pool);
      await killedNativeWriter(conn.toString(), pool);
      await killedNativeStatement(conn.toString());
      console.log('Native PostgreSQL independent replay transactions, racing writers, original replacement, SIGKILL between derived writes and cursor, TRUNCATE and a terminated backend passed.');
    } finally { await pool.end(); }
  } finally {
    try { if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  }
}
const run = process.argv[2] === '--child-writer' ? childWriter(process.argv[3]) : main();
run.catch(error => { console.error(error); process.exitCode = 1; });

/** Derived replay state that no request can select again is removed in bounded
 * batches: a generation replaced by a reset, one derived from an original since
 * replaced, and one of other replay code unused for the grace period. Live
 * generations, and other replay code used recently (a rollback), are kept. A
 * dead generation is never selected while its entries are being deleted. */
import assert from 'node:assert/strict';
import type { LedgerSqlPool } from '../ledger/store';
import { PostgresReplayStore, REPLAY_GARBAGE } from '../runtime/pgReplayStore';
import type { ReplayCursor } from '../runtime/replayStore';
import { embeddedReplayDatabase, nativeReplayDatabase, replayNamespace, type ReplayDatabase } from './support/replayStoreBackends';

const account = '0:' + 'b'.repeat(64), other = '0:' + 'c'.repeat(64), scope = 'garbage-test', version = 'test-v1';
const cursor = (n: number): ReplayCursor => ({ lt: String(n), hash: n.toString(16).padStart(64, '0'), seqno: n });
const entries = (tag: string, n = 25) => new Map(Array.from({ length: n }, (_, i) => [`k/${String(i).padStart(3, '0')}`, Buffer.from(tag + i)] as [string, Buffer]));

async function scenario(database: ReplayDatabase) {
  const pool = database.pool, manifest = replayNamespace(), store = new PostgresReplayStore(pool, manifest);
  const originals = async (who: string) => { for (let n = 1; n <= 5; n++) await pool.query(`INSERT INTO current_transaction_evidence(manifest_hash,account,lt,hash,containing_seqno,evidence)
    VALUES($1,$2,$3,$4,$5,'{}') ON CONFLICT DO NOTHING`, [manifest, who, String(n), cursor(n).hash, n]); };
  await originals(account); await originals(other);
  const fill = (who: string, v: string, tag: string, at?: number) => store.transaction(scope, who, v, async tx => {
    await tx.write(entries(tag)); if (at) await tx.advance(cursor(at)); return tx.generation;
  });
  const read = (who: string, v: string) => store.transaction(scope, who, v, async tx => ({ cursor: tx.cursor, generation: tx.generation,
    values: [...(await tx.get([...entries('').keys()])).values()].map(b => b.toString()) }));
  const heads = async () => (await pool.query(`SELECT r.id,r.active,count(e.key)::int AS n FROM current_account_replays r
    LEFT JOIN current_account_replay_entries e ON e.replay_id=r.id WHERE r.manifest_hash=$1 GROUP BY r.id,r.active`, [manifest])).rows as { id: string; active: boolean; n: number }[];

  // 1. Replaced by a reset.
  const reset = await fill(account, version, 'reset-', 2);
  await store.transaction(scope, account, version, tx => tx.reset());
  // 2. Derived from an original since replaced: the other account's revision moves on.
  const replaced = await fill(other, version, 'replaced-', 3);
  await pool.query(`UPDATE current_transaction_evidence SET evidence='{"replaced":true}' WHERE manifest_hash=$1 AND account=$2 AND lt=1`, [manifest, other]);
  // 3. Other replay code, unused for longer than the grace period, and 4. used recently.
  const idle = await fill(account, 'old-code', 'idle-', 3), recent = await fill(account, 'rollback-code', 'recent-', 3);
  await pool.query(`UPDATE current_account_replays SET used_at=now()-$2::interval-interval '1 minute' WHERE id=$1`, [idle, REPLAY_GARBAGE.grace]);
  // 5. Live generations of the running code.
  const live = await fill(account, version, 'live-', 4), liveOther = await fill(other, version, 'other-', 4);
  const before = await heads();
  assert.equal(before.length, 6); assert(before.every(h => h.n === 25));
  assert.equal(before.find(h => h.id === reset)!.active, false);
  assert.equal(before.find(h => h.id === replaced)!.active, false, 'replacing an original deactivates its account\'s heads at once');
  assert.equal(before.find(h => h.id === liveOther)!.active, true);

  // Bounded: two statements of four rows per call.
  const limits = { rows: 4, statements: 2 };
  const first = await store.collectGarbage(version, limits);
  assert.deepEqual(first, { deactivated: 1, entries: 8, heads: 0 });
  // A deactivated generation is never selected again, although its entries remain.
  const reopened = await read(account, 'old-code');
  assert.notEqual(reopened.generation, idle); assert.equal(reopened.cursor, null); assert.deepEqual(reopened.values, []);
  const extra = (await heads()).find(h => h.id === reopened.generation)!;
  assert.equal(extra.n, 0);
  let calls = 1, total = first.entries;
  for (;;) {
    const step = await store.collectGarbage(version, limits); calls++;
    assert(step.entries <= limits.rows * limits.statements, 'each call deletes at most its budget');
    total += step.entries;
    if (!step.entries && !step.heads) break;
    assert(calls < 100);
  }
  assert.equal(total, 3 * 25);
  const after = await heads();
  assert.deepEqual(after.map(h => h.id).sort(), [recent, live, liveOther, reopened.generation].sort(), 'only dead generations were removed');
  assert.deepEqual(await read(account, version), { cursor: cursor(4), generation: live, values: [...entries('live-').values()].map(b => b.toString()) });
  assert.deepEqual((await read(account, 'rollback-code')).values, [...entries('recent-').values()].map(b => b.toString()));
  assert.equal((await read(other, version)).generation, liveOther);
  return calls;
}

/** Rows of current_account_replays that the statements of one collection read: before each statement runs, its
 * EXPLAIN ANALYZE in a savepoint rolled back, so it is measured in the state it meets; the whole collection is rolled
 * back afterwards. Counts returned plus filtered-out rows of every scan of that table. */
async function headsRead(pool: LedgerSqlPool, manifest: string, version: string) {
  let read = 0, statements = 0;
  const walk = (node: any) => {
    if (node['Relation Name'] === 'current_account_replays')
      read += ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1);
    for (const child of node.Plans ?? []) walk(child);
  };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const traced = { ...pool, query: async (sql: string, params?: unknown[]) => {
      statements++;
      await client.query('SAVEPOINT trace');
      const plan = (await client.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql, params)).rows[0]['QUERY PLAN'];
      walk((typeof plan === 'string' ? JSON.parse(plan) : plan)[0].Plan);
      await client.query('ROLLBACK TO SAVEPOINT trace');
      return client.query(sql, params);
    } } as LedgerSqlPool;
    await new PostgresReplayStore(traced, manifest).collectGarbage(version);
  } finally { await client.query('ROLLBACK'); client.release?.(); }
  return { statements, read };
}

/** A collection with nothing to take reads no head, however many heads exist; with one dead head among them it reads
 * that one. Heads are one per wallet, owner and scope, so they grow with users. */
async function scale(database: ReplayDatabase, count = 20_000) {
  const pool = database.pool, manifest = replayNamespace(), store = new PostgresReplayStore(pool, manifest);
  const decoder = await store.transaction(scope, account, version, async tx => { await tx.write(entries('seed-', 1)); return tx.generation; })
    .then(async id => (await pool.query('SELECT decoder_version FROM current_account_replays WHERE id=$1', [id])).rows[0].decoder_version as string);
  await pool.query(`INSERT INTO current_replay_sources(manifest_hash,account) SELECT $1,'0:'||lpad(to_hex(n),64,'0') FROM generate_series(1,$2::int) n`, [manifest, count]);
  await pool.query(`INSERT INTO current_account_replays(manifest_hash,account,scope,decoder_version,source_revision)
    SELECT s.manifest_hash,s.account,'scale',$2,s.revision FROM current_replay_sources s WHERE s.manifest_hash=$1 AND s.account<>$3`, [manifest, decoder, account]);
  await pool.query('ANALYZE current_account_replays'); await pool.query('ANALYZE current_replay_sources');
  const idle = await headsRead(pool, manifest, version);
  assert.deepEqual(await store.collectGarbage(version), { deactivated: 0, entries: 0, heads: 0 });
  assert(idle.read <= 2, `a collection with nothing to take read ${idle.read} of ${count + 1} heads`);
  await pool.query(`UPDATE current_account_replays SET decoder_version='old-code', used_at=now()-$2::interval-interval '1 minute'
    WHERE id=(SELECT id FROM current_account_replays WHERE manifest_hash=$1 AND scope='scale' ORDER BY account LIMIT 1)`, [manifest, REPLAY_GARBAGE.grace]);
  const one = await headsRead(pool, manifest, version);
  // Select, lock and deactivate it, find it inactive, delete it: a few reads of that one head, not of the others.
  assert(one.read <= 8, `a collection of one dead head read ${one.read} of ${count + 1} heads`);
  assert.deepEqual(await store.collectGarbage(version), { deactivated: 1, entries: 0, heads: 1 });
  return { idle, one };
}

/** Native only: a head in use by another connection is skipped, and a use refreshes it. */
async function inUse(database: ReplayDatabase) {
  const pool = database.pool, manifest = replayNamespace(), store = new PostgresReplayStore(pool, manifest);
  const old = await store.transaction(scope, account, 'old-code', async tx => { await tx.write(entries('old-')); return tx.generation; });
  await pool.query(`UPDATE current_account_replays SET used_at=now()-$2::interval-interval '1 minute' WHERE id=$1`, [old, REPLAY_GARBAGE.grace]);
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const worker = store.transaction(scope, account, 'old-code', async tx => { assert.equal(tx.generation, old); entered(); await held; });
  await inside;
  assert.deepEqual(await store.collectGarbage(version), { deactivated: 0, entries: 0, heads: 0 }, 'a locked head is skipped');
  release(); await worker;
  assert.deepEqual(await store.collectGarbage(version), { deactivated: 0, entries: 0, heads: 0 }, 'its use refreshed it');
  assert.equal(await store.transaction(scope, account, 'old-code', async tx => tx.generation), old);
}

async function main() {
  const embedded = await embeddedReplayDatabase();
  try { await scenario(embedded); console.log('Embedded PostgreSQL, 20001 heads:', JSON.stringify(await scale(embedded))); } finally { await embedded.close(); }
  console.log('Embedded PostgreSQL: dead replay generations collected in bounded batches; live and recently used ones kept; a collection reads only what it takes.');
  if (!process.env.INDEXER_TEST_DATABASE_URL) { console.log('Native PostgreSQL skipped (INDEXER_TEST_DATABASE_URL absent).'); return; }
  const native = await nativeReplayDatabase();
  try { await scenario(native); await inUse(native); console.log('Native PostgreSQL, 20001 heads:', JSON.stringify(await scale(native))); } finally { await native.close(); }
  console.log('Native PostgreSQL: the same, and a head in use by another connection is skipped and refreshed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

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
  assert.equal(before.find(h => h.id === replaced)!.active, true, 'a stale revision leaves its head active until collected');

  // Bounded: two statements of four rows per call.
  const limits = { rows: 4, statements: 2 };
  const first = await store.collectGarbage(version, limits);
  assert.deepEqual(first, { deactivated: 2, entries: 8, heads: 0 });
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
  try { await scenario(embedded); } finally { await embedded.close(); }
  console.log('Embedded PostgreSQL: dead replay generations collected in bounded batches; live and recently used ones kept.');
  if (!process.env.INDEXER_TEST_DATABASE_URL) { console.log('Native PostgreSQL skipped (INDEXER_TEST_DATABASE_URL absent).'); return; }
  const native = await nativeReplayDatabase();
  try { await scenario(native); await inUse(native); } finally { await native.close(); }
  console.log('Native PostgreSQL: the same, and a head in use by another connection is skipped and refreshed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

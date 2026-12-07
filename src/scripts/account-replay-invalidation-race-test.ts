/** Replacing an original deactivates its account's replay heads in the same
 * statement (sql/ledger.sql, invalidate_account_replay). These are the
 * interleavings with other connections, on native PostgreSQL only (PGlite has
 * one session): a replay in progress keeps its head until it commits, the
 * writer waits for it; a writer that rolls back leaves the head and its entries
 * as they were, and a collection meanwhile takes nothing; a revision that moves
 * twice leaves two dead heads that collection removes whole; a writer on one
 * account never waits for a replay of another. */
import assert from 'node:assert/strict';
import type { LedgerSqlClient } from '../ledger/store';
import { PostgresReplayStore, REPLAY_GARBAGE } from '../runtime/pgReplayStore';
import type { ReplayCursor } from '../runtime/replayStore';
import { nativeReplayDatabase, replayNamespace, type ReplayDatabase } from './support/replayStoreBackends';

const a = '0:' + 'a'.repeat(64), b = '0:' + 'b'.repeat(64), scope = 'race-test', version = 'test-v1';
const cursor = (n: number): ReplayCursor => ({ lt: String(n), hash: n.toString(16).padStart(64, '0'), seqno: n });
const keys = Array.from({ length: 25 }, (_, i) => `k/${String(i).padStart(3, '0')}`);
const entries = (tag: string) => new Map(keys.map((key, i) => [key, Buffer.from(tag + i)] as [string, Buffer]));
const deadline = <T>(work: Promise<T>, ms: number, what: string) => Promise.race([work,
  new Promise<never>((_, reject) => { setTimeout(() => reject(Error(what + ' did not finish in ' + ms + ' ms')), ms).unref(); })]);

async function setup(database: ReplayDatabase) {
  const pool = database.pool, manifest = replayNamespace(), store = new PostgresReplayStore(pool, manifest);
  for (const who of [a, b]) for (let n = 1; n <= 5; n++) await pool.query(`INSERT INTO current_transaction_evidence(manifest_hash,account,lt,hash,containing_seqno,evidence)
    VALUES($1,$2,$3,$4,$5,'{}')`, [manifest, who, String(n), cursor(n).hash, n]);
  const fill = (who: string, v: string, tag: string, at: number) => store.transaction(scope, who, v, async tx => {
    await tx.write(entries(tag)); await tx.advance(cursor(at)); return tx.generation;
  });
  const read = (who: string, v = version) => store.transaction(scope, who, v, async tx => ({ generation: tx.generation, cursor: tx.cursor,
    values: [...(await tx.get(keys)).values()].map(value => value.toString()) }));
  const head = async (id: string) => (await pool.query(`SELECT r.active,(SELECT count(*)::int FROM current_account_replay_entries e WHERE e.replay_id=r.id) AS n
    FROM current_account_replays r WHERE r.id=$1`, [id])).rows[0] as { active: boolean; n: number } | undefined;
  const age = (id: string) => pool.query(`UPDATE current_account_replays SET used_at=now()-$2::interval-interval '1 minute' WHERE id=$1`, [id, REPLAY_GARBAGE.grace]);
  const replace = (client: LedgerSqlClient, who: string, lt = 1) =>
    client.query(`UPDATE current_transaction_evidence SET evidence=jsonb_build_object('replaced',now()) WHERE manifest_hash=$1 AND account=$2 AND lt=$3`, [manifest, who, lt]);
  const pid = async (client: LedgerSqlClient) => (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
  /** Until the backend waits for a lock held by another transaction. */
  const waitsForLock = async (backend: number) => {
    for (let i = 0; i < 200; i++) {
      const row = (await pool.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1', [backend])).rows[0];
      if (row?.wait_event_type === 'Lock') return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Error('backend ' + backend + ' never waited for a lock');
  };
  const collectAll = async () => {
    const total = { deactivated: 0, entries: 0, heads: 0 };
    for (let i = 0; i < 100; i++) {
      const step = await store.collectGarbage(version);
      total.deactivated += step.deactivated; total.entries += step.entries; total.heads += step.heads;
      if (!step.deactivated && !step.entries && !step.heads) return total;
    }
    throw Error('collection did not finish');
  };
  return { pool, store, fill, read, head, age, replace, pid, waitsForLock, collectAll };
}

/** A replay in progress holds its account's source row: the writer's trigger waits, the replay reads its whole head and
 * commits, and only then is the head deactivated. A collection meanwhile neither waits nor takes anything. */
async function replayInProgress(database: ReplayDatabase) {
  const t = await setup(database);
  const live = await t.fill(a, version, 'live-', 3);
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const replay = t.store.transaction(scope, a, version, async tx => {
    entered(); await held;
    return { generation: tx.generation, values: [...(await tx.get(keys)).values()].map(value => value.toString()) };
  });
  await inside;
  const writer = await t.pool.connect();
  try {
    await writer.query('BEGIN');
    const backend = await t.pid(writer), replaced = t.replace(writer, a);
    await t.waitsForLock(backend);
    assert.deepEqual(await deadline(t.store.collectGarbage(version), 10_000, 'collection beside a waiting writer'), { deactivated: 0, entries: 0, heads: 0 });
    assert.deepEqual(await t.head(live), { active: true, n: 25 }, 'a head in use stays active while the writer waits');
    release();
    assert.deepEqual(await replay, { generation: live, values: [...entries('live-').values()].map(value => value.toString()) });
    await deadline(replaced, 10_000, 'writer after the replay committed');
    await writer.query('COMMIT');
  } finally { writer.release?.(); }
  assert.deepEqual(await t.head(live), { active: false, n: 25 }, 'deactivated once the writer committed');
  const fresh = await t.read(a);
  assert.notEqual(fresh.generation, live); assert.equal(fresh.cursor, null); assert.deepEqual(fresh.values, []);
  assert.deepEqual(await t.collectAll(), { deactivated: 0, entries: 25, heads: 1 });
  assert.equal(await t.head(live), undefined);
}

/** The trigger fired in a transaction that rolls back: the head and its entries are untouched. While the writer is open
 * a collection takes nothing (a head of other code it deactivated is locked, the current head looks active), and a new
 * replay of that account waits for the writer instead of reading the head. */
async function writerRollsBack(database: ReplayDatabase, outcome: 'ROLLBACK' | 'COMMIT') {
  const t = await setup(database);
  const live = await t.fill(a, version, 'live-', 3), idle = await t.fill(a, 'old-code', 'idle-', 3);
  await t.age(idle);
  const writer = await t.pool.connect();
  let reader: ReturnType<typeof t.read> | undefined;
  try {
    await writer.query('BEGIN');
    await t.replace(writer, a);
    assert.deepEqual(await deadline(t.store.collectGarbage(version), 10_000, 'collection beside an open writer'), { deactivated: 0, entries: 0, heads: 0 });
    assert.deepEqual(await t.head(live), { active: true, n: 25 }); assert.deepEqual(await t.head(idle), { active: true, n: 25 });
    const client = await t.pool.connect(), backend = await t.pid(client); client.release?.();
    reader = t.read(a);
    // The pool hands the reader the connection just released, so its backend is known.
    await t.waitsForLock(backend);
    await writer.query(outcome);
  } finally { writer.release?.(); }
  const seen = await reader!;
  if (outcome === 'ROLLBACK') {
    assert.deepEqual(seen, { generation: live, cursor: cursor(3), values: [...entries('live-').values()].map(value => value.toString()) });
    assert.deepEqual(await t.head(live), { active: true, n: 25 }); assert.deepEqual(await t.head(idle), { active: true, n: 25 });
    assert.deepEqual(await t.collectAll(), { deactivated: 1, entries: 25, heads: 1 }, 'only the idle head of other code goes');
    assert.deepEqual(await t.head(live), { active: true, n: 25 });
  } else {
    assert.notEqual(seen.generation, live); assert.equal(seen.cursor, null); assert.deepEqual(seen.values, []);
    const bound = await t.pool.query(`SELECT r.source_revision=s.revision AS current FROM current_account_replays r
      JOIN current_replay_sources s ON s.manifest_hash=r.manifest_hash AND s.account=r.account WHERE r.id=$1`, [seen.generation]);
    assert.equal(bound.rows[0].current, true, 'the waiting replay started under the new revision, not a stale one');
    assert.deepEqual(await t.head(live), { active: false, n: 25 }); assert.deepEqual(await t.head(idle), { active: false, n: 25 });
    assert.deepEqual(await t.collectAll(), { deactivated: 0, entries: 50, heads: 2 });
  }
}

/** Two replacements in quick succession, with a replay between them: both superseded heads are dead and collected whole,
 * the third is live; the other account is untouched throughout. */
async function twoRotations(database: ReplayDatabase) {
  const t = await setup(database);
  const first = await t.fill(a, version, 'first-', 2), other = await t.fill(b, version, 'other-', 4);
  const writer = await t.pool.connect();
  try {
    await t.replace(writer, a);
    const second = await t.fill(a, version, 'second-', 3);
    assert.notEqual(second, first);
    await t.replace(writer, a, 2);
    const third = await t.read(a);
    assert.notEqual(third.generation, second); assert.equal(third.cursor, null);
    assert.deepEqual(await t.head(first), { active: false, n: 25 }); assert.deepEqual(await t.head(second), { active: false, n: 25 });
    assert.deepEqual(await t.collectAll(), { deactivated: 0, entries: 50, heads: 2 });
    assert.equal(await t.head(first), undefined); assert.equal(await t.head(second), undefined);
    assert.deepEqual(await t.head(third.generation), { active: true, n: 0 });
    assert.deepEqual(await t.read(b), { generation: other, cursor: cursor(4), values: [...entries('other-').values()].map(value => value.toString()) });
  } finally { writer.release?.(); }
}

/** A writer replacing one account's original does not wait for a replay of another account. */
async function otherAccount(database: ReplayDatabase) {
  const t = await setup(database);
  await t.fill(b, version, 'other-', 4);
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const replay = t.store.transaction(scope, b, version, async tx => { entered(); await held; return tx.generation; });
  await inside;
  const writer = await t.pool.connect();
  try {
    await deadline(t.replace(writer, a), 10_000, 'writer on another account');
  } finally { writer.release?.(); release(); }
  await replay;
}

async function main() {
  if (!process.env.INDEXER_TEST_DATABASE_URL) { console.log('Native PostgreSQL skipped (INDEXER_TEST_DATABASE_URL absent).'); return; }
  const database = await nativeReplayDatabase();
  try {
    await replayInProgress(database);
    await writerRollsBack(database, 'ROLLBACK');
    await writerRollsBack(database, 'COMMIT');
    await twoRotations(database);
    await otherAccount(database);
  } finally { await database.close(); }
  console.log('Native PostgreSQL: a replay in progress keeps its head until it commits; a rolled-back replacement leaves heads and entries as they were; two quick replacements leave two dead heads collected whole; other accounts are not blocked.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';
import type { ChainHead, RawTransaction } from '../data/dataSource';
import { createRefreshDependency } from '../ledger/chainSync';
import { normalizeLedgerEvent } from '../ledger/normalize';
import { LEDGER_RUN_RETENTION_SECONDS, LedgerCursorError, PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { loadOpcodes } from '../utils/opcodes';
import { fakeChainSource } from './support/fakeChainSource';

// Refreshing a chain must cost its new transactions, not its whole history, and
// the runs a refresh supersedes must not stay for good.
const hash = (n: number) => Buffer.from(BigInt(n).toString(16).padStart(64, '0'), 'hex').toString('base64');
const head = (seqno: number): ChainHead => ({ seqno, utime: 1700000000 + seqno,
  workchain: -1, shard: '-9223372036854775808', rootHashHex: 'a'.repeat(64), fileHashHex: 'b'.repeat(64) });
const tx = (n: number): RawTransaction => ({ lt: String(n), hash: hash(n), prevTransactionLt: String(n - 1), prevTransactionHash: hash(n - 1),
  utime: 1700000000 + n, success: true, status: 'success', totalFeesRaw: '0', outMessages: [] });
const opcodes = loadOpcodes();

async function suite(pool: LedgerSqlPool, label: string) {
  const store = new PostgresLedgerStore(pool); await store.initialize();
  const chain = `0:${'7'.repeat(64)}`, owner = `0:${'8'.repeat(64)}`;
  const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(`SELECT count(*)::int AS n FROM ${sql}`, params as any[])).rows[0].n);
  let length = 300, fetched = 0;
  const refresh = createRefreshDependency({ network: 'testnet', store, opcodes, maxPagesPerAccount: 20, resolveIdentity: async () => null,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    source: fakeChainSource({
      getAccountState: async () => ({ balance: '0', accountState: 'active', lastTxLt: String(length), lastTxHash: hash(length) }),
      getTransactions: async (_account, limit, lt) => { const from = Number(lt), page = Array.from({ length: Math.min(limit, from) }, (_, i) => tx(from - i)); fetched += page.length; return page; },
    }) });
  const first = await refresh(chain, { boundary: head(10) });
  assert(first.complete && first.atBoundary); assert.equal(fetched, 300);
  assert.equal(await count('ledger_transactions WHERE account=$1', [chain]), 300);
  assert.equal(await count('ledger_projection_events'), 0, 'an unprojected run holds no event copy');
  // One new transaction: one page is read and one row written, however long the chain is.
  length = 301; fetched = 0;
  const second = await refresh(chain, { boundary: head(11) });
  assert(second.complete && second.atBoundary); assert.notEqual(second.generation, first.generation);
  assert.equal(fetched, 100, 'the refresh stops at the first stored transaction');
  assert.equal(await count('ledger_transactions WHERE account=$1', [chain]), 301);
  assert.equal(await count('ledger_projection_events'), 0, 'refreshing a chain copies none of its history');
  const perRun = (await pool.query(`SELECT table_name FROM information_schema.columns WHERE table_schema=current_schema() AND column_name='generation'
    AND table_name LIKE 'ledger_%' AND table_name NOT IN ('ledger_runs','ledger_discovery_heads','ledger_discovery_events','ledger_projection_events','ledger_projection_coverage','ledger_perps_ranges')`)).rows;
  assert.deepEqual(perRun, [], 'no table holds one row per run and transaction');
  // Each run still reads exactly its own chain from the shared rows.
  assert.deepEqual((await store.rawHistory(second.generation!)).map(row => row.raw.lt), Array.from({ length: 301 }, (_, i) => String(i + 1)));
  assert.equal((await store.rawHistory(first.generation!)).length, 300, 'a run pinned earlier does not see later transactions');
  // The superseded run stays for readers that hold it, then is deleted. The
  // transactions it shared with the current run stay.
  assert.equal(await store.pruneRuns('testnet'), 0, 'a run inside the retention window is kept');
  assert.equal((await store.rawHistory(first.generation!)).length, 300);
  const age = () => pool.query('UPDATE ledger_runs SET superseded_at=now()-make_interval(secs=>$1) WHERE superseded_at IS NOT NULL', [LEDGER_RUN_RETENTION_SECONDS + 60]);
  await age();
  assert.equal(await store.pruneRuns('testnet'), 1);
  assert.deepEqual((await pool.query('SELECT generation FROM ledger_runs WHERE account=$1', [chain])).rows.map(row => row.generation), [second.generation]);
  assert.equal((await store.rawHistory(second.generation!)).length, 301);
  // Many refreshes leave a bounded set of runs, removed in bounded batches.
  let latest = second.generation!;
  for (let n = 302; n <= 310; n++) { length = n; latest = (await refresh(chain, { boundary: head(n) })).generation!; }
  assert.equal(await count('ledger_runs WHERE account=$1', [chain]), 10); await age();
  assert.equal(await store.pruneRuns('testnet', 4), 4); assert.equal(await store.pruneRuns('testnet', 4), 4); assert.equal(await store.pruneRuns('testnet', 4), 1);
  assert.equal(await store.pruneRuns('testnet', 4), 0);
  assert.deepEqual((await pool.query('SELECT generation FROM ledger_runs WHERE account=$1', [chain])).rows.map(row => row.generation), [latest], 'the run in use is never removed');
  assert.equal((await store.physicalAccount('testnet', chain)).current_generation, latest);
  assert.equal(await count('ledger_transactions WHERE account=$1', [chain]), 310);

  // A published owner ledger: the generation a new publication supersedes keeps
  // serving a reader that pinned it, then goes with its events and coverage.
  const event = await normalizeLedgerEvent('testnet', owner, tx(1), opcodes), publish = async (events: typeof event[]) => {
    const generation = randomUUID();
    await store.begin('testnet', owner, generation, { lt: '1', hash: hash(1) });
    if (!await count('ledger_transactions WHERE account=$1', [owner])) await store.append(generation, [event], [tx(1)]);
    await store.project(generation, { events, projectionScope: { kind: 'owner', owner, physicalAccounts: [owner] } }, [], []);
    await store.complete('testnet', owner, generation);
    return generation;
  };
  const sibling = { ...event, id: `${event.id}:second`, actions: [], totalFeesRaw: '0', movements: [] };
  const old = await publish([event]), current = await publish([event, sibling]);
  assert.equal((await store.page('testnet', owner)).coverage.generation, current);
  assert.equal((await store.page('testnet', owner, { generation: old })).events.length, 1, 'the superseded generation is still served inside retention');
  assert.equal(await store.pruneRuns('testnet'), 0);
  await age();
  assert.equal(await store.pruneRuns('testnet'), 1);
  assert.equal(await count('ledger_projection_events WHERE generation=$1', [old]), 0); assert.equal(await count('ledger_projection_coverage WHERE generation=$1', [old]), 0);
  await assert.rejects(() => store.page('testnet', owner, { generation: old }), LedgerCursorError);
  const page = await store.page('testnet', owner);
  assert.equal(page.coverage.generation, current); assert.equal(page.events.length, 2); assert.equal(page.coverage.snapshotComplete, true);
  assert.equal(await count('ledger_discovery_events WHERE account=$1', [owner]), 2, 'the owner\'s published event log outlives the run that first published it');
  await age(); assert.equal(await store.pruneRuns('testnet'), 0, 'the published generation is never removed');
  console.log(`${label}: a refresh costs its new transactions, runs share stored transactions, and superseded runs are removed after retention in bounded batches.`);
}

async function main() {
  const db = new PGlite();
  const embedded: LedgerSqlPool = { query: async (sql, params) => !params && sql.includes(';') ? { rows: (await db.exec(sql)).at(-1)?.rows ?? [] } : db.query(sql, params),
    connect: async () => embedded, end: () => db.close() };
  try { await suite(embedded, 'Embedded PostgreSQL'); } finally { await embedded.end(); }
  const connectionString = process.env.INDEXER_TEST_DATABASE_URL;
  if (!connectionString) { console.log('Native PostgreSQL not requested.'); return; }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)) throw Error('Native ledger tests require loopback PostgreSQL');
  const schema = `ledger_run_retention_${randomUUID().replace(/-/g, '')}`, admin = new Pool({ connectionString, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connectionString); url.searchParams.set('options', `-c search_path=${schema}`);
  const native = new Pool({ connectionString: url.toString(), max: 4 });
  try { await suite(native as unknown as LedgerSqlPool, 'Native PostgreSQL'); }
  finally { await native.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

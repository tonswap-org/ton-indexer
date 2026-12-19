import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import type { RawTransaction } from '../data/dataSource';
import { normalizeLedgerEvent } from '../ledger/normalize';
import { PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { loadOpcodes } from '../utils/opcodes';

// Serving one page of a published ledger must read that page, not every event
// of the generation: extent and issues are recorded when it is projected.
const hash = (n: number) => Buffer.from(BigInt(n).toString(16).padStart(64, '0'), 'hex').toString('base64');
const tx = (n: number): RawTransaction => ({ lt: String(n), hash: hash(n), prevTransactionLt: String(n - 1), prevTransactionHash: hash(n - 1),
  utime: 1700000000 + n, success: true, status: 'success', totalFeesRaw: '0', outMessages: [] });

async function main() {
  const db = new PGlite(), seen: string[] = [];
  const pool: LedgerSqlPool = { query: async (sql, params) => { seen.push(sql); return !params && sql.includes(';') ? { rows: (await db.exec(sql)).at(-1)?.rows ?? [] } : db.query(sql, params); },
    connect: async () => pool, end: () => db.close() };
  try {
    const store = new PostgresLedgerStore(pool); await store.initialize();
    const owner = `0:${'5'.repeat(64)}`, opcodes = loadOpcodes(), generation = randomUUID(), raws = Array.from({ length: 40 }, (_, i) => tx(i + 1));
    const events = await Promise.all(raws.map(raw => normalizeLedgerEvent('testnet', owner, raw, opcodes)));
    events[3].issues = ['issue_b']; events[20].issues = ['issue_a', 'issue_b'];
    await store.begin('testnet', owner, generation, { lt: '40', hash: hash(40) });
    await store.append(generation, events, raws);
    await store.project(generation, { events, projectionScope: { kind: 'owner', owner, physicalAccounts: [owner] } }, [], []);
    await store.complete('testnet', owner, generation);
    const eventReads = async (read: () => Promise<unknown>) => { const from = seen.length; await read(); return seen.slice(from).filter(sql => sql.includes('FROM ledger_projection_events')); };
    let page!: Awaited<ReturnType<typeof store.page>>;
    const reads = await eventReads(async () => { page = await store.page('testnet', owner, { limit: 5 }); });
    assert.equal(reads.length, 1, 'an unbounded page reads only its own rows');
    assert(!/min\(|max\(|DISTINCT/.test(reads[0]));
    assert.equal(page.events.length, 5); assert(page.nextCursor);
    assert.equal(page.coverage.oldestUtime, 1700000001); assert.equal(page.coverage.newestUtime, 1700000040);
    assert.deepEqual(page.coverage.issues.filter(issue => issue.startsWith('issue_')), ['issue_a', 'issue_b']);
    assert.equal((await eventReads(() => store.page('testnet', owner, { cursor: page.nextCursor! }))).length, 1, 'so does each following page');
    // A date-bounded page reports its own range, and says the same as the record when the range is everything.
    const whole = await store.page('testnet', owner, { fromUtime: 0, toUtime: 2000000000, limit: 5 });
    assert.equal(whole.coverage.oldestUtime, page.coverage.oldestUtime); assert.equal(whole.coverage.newestUtime, page.coverage.newestUtime);
    assert.deepEqual([...whole.coverage.issues].sort(), [...page.coverage.issues].sort());
    const part = await store.page('testnet', owner, { fromUtime: 1700000010, toUtime: 1700000020 });
    assert.equal(part.coverage.oldestUtime, 1700000010); assert.equal(part.coverage.newestUtime, 1700000019);
    assert.deepEqual(part.coverage.issues.filter(issue => issue.startsWith('issue_')), []);
    // An empty ledger has no extent.
    const empty = `0:${'6'.repeat(64)}`, none = randomUUID();
    await store.begin('testnet', empty, none);
    await store.project(none, { events: [], projectionScope: { kind: 'owner', owner: empty, physicalAccounts: [empty] } }, [], []);
    await store.complete('testnet', empty, none);
    const blank = await store.page('testnet', empty);
    assert.equal(blank.coverage.oldestUtime, null); assert.equal(blank.coverage.newestUtime, null); assert.equal(blank.coverage.snapshotComplete, true);
    console.log('ledger page summary ok: a page reads its own rows; extent and issues come from the projection record.');
  } finally { await pool.end(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

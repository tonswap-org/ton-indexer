import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Address } from '@ton/core';
import { PGlite } from '@electric-sql/pglite';
import type { RawTransaction } from '../data/dataSource';
import { normalizeLedgerEvent } from '../ledger/normalize';
import { LEDGER_RUN_RETENTION_SECONDS, LedgerCursorError, PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { MarketCursorError, PostgresMarketStore } from '../ledger/marketStore';
import type { CurrentDlmmMarketProjection } from '../ledger/currentDlmmMarketTypes';
import { currentDlmmMarketOriginals } from './support/currentDlmmFixture';
import { currentDlmmMarketFixture } from './support/currentDlmmMarketFixture';
import { loadOpcodes } from '../utils/opcodes';

// Reads of the PostgreSQL ledger that must not depend on what another account or a concurrent sweep does.
const hash = (n: number) => Buffer.from(BigInt(n).toString(16).padStart(64, '0'), 'hex').toString('base64');
const tx = (n: number): RawTransaction => ({ lt: String(n), hash: hash(n), prevTransactionLt: String(n - 1), prevTransactionHash: hash(n - 1),
  utime: 1700000000 + n, success: true, status: 'success', totalFeesRaw: '0', outMessages: [] });

/** An embedded database whose next query matching `when` first runs `hook` (a sweep between two statements of a read). */
function embedded() {
  const db = new PGlite();
  const hooks: Array<{ when: RegExp; run: () => Promise<unknown> }> = [];
  const pool: LedgerSqlPool = {
    query: async (sql: string, params?: unknown[]) => {
      const index = hooks.findIndex(h => h.when.test(sql));
      if (index >= 0) { const [h] = hooks.splice(index, 1); await h.run(); }
      return !params && sql.includes(';') ? { rows: (await db.exec(sql)).at(-1)?.rows ?? [] } : db.query(sql, params as any[]);
    },
    connect: async () => pool as any, end: () => db.close(),
  } as LedgerSqlPool;
  return { db, pool, hooks };
}

async function receiverBySender() {
  const { db, pool } = embedded();
  try {
    const store = new PostgresLedgerStore(pool); await store.initialize();
    const receiver = `0:${'3'.repeat(64)}`, wallet = `0:${'4'.repeat(64)}`, stranger = `0:${'5'.repeat(64)}`, createdLt = '47000000000002';
    await pool.query('INSERT INTO ledger_accounts(network,account) VALUES($1,$2)', ['testnet', receiver]);
    // Sources are stored as the chain source writes them (user-friendly).
    const put = (lt: string, source: string) => pool.query(`INSERT INTO ledger_transactions(network,account,lt,hash,utime,event_id,event,raw)
      VALUES('testnet',$1,$2,$3,1,$3,'{}'::jsonb,$4::jsonb)`,
      [receiver, lt, `h${lt}`, JSON.stringify({ lt, hash: `h${lt}`, inMessage: { source: Address.parse(source).toString(), createdLt }, outMessages: [] })]);
    await put('47000000000003', wallet);
    assert.equal((await store.messageReceiver('testnet', receiver, wallet, createdLt))?.lt, '47000000000003');
    // Logical time is unique per sender only: another sender's message with the same created_lt is another message.
    await put('47000000000005', stranger);
    assert.equal((await store.messageReceiver('testnet', receiver, wallet, createdLt))?.lt, '47000000000003', 'a stranger cannot hide the payout hop');
    assert.equal((await store.messageReceiver('testnet', receiver, stranger, createdLt))?.lt, '47000000000005');
    assert.equal(await store.messageReceiver('testnet', receiver, `0:${'6'.repeat(64)}`, createdLt), null);
  } finally { await db.close(); }
}

async function ledgerPageAgainstPrune() {
  const { db, pool, hooks } = embedded();
  try {
    const store = new PostgresLedgerStore(pool); await store.initialize();
    const owner = `0:${'8'.repeat(64)}`, event = await normalizeLedgerEvent('testnet', owner, tx(1), loadOpcodes());
    let appended = false;
    const publish = async (events: typeof event[]) => {
      const generation = randomUUID();
      await store.begin('testnet', owner, generation, { lt: '1', hash: hash(1) });
      if (!appended) { await store.append(generation, [event], [tx(1)]); appended = true; }
      await store.project(generation, { events, projectionScope: { kind: 'owner', owner, physicalAccounts: [owner] } }, [], []);
      await store.complete('testnet', owner, generation);
      return generation;
    };
    const old = await publish([event]);
    await publish([event, { ...event, id: `${event.id}:2`, actions: [], totalFeesRaw: '0', movements: [] }]);
    await pool.query('UPDATE ledger_runs SET superseded_at=now()-make_interval(secs=>$1) WHERE superseded_at IS NOT NULL', [LEDGER_RUN_RETENTION_SECONDS + 60]);
    assert.equal((await store.page('testnet', owner, { generation: old })).events.length, 1, 'the pinned run reads whole before the sweep');
    let swept = 0;
    // The sweep runs between the reader's coverage read and its event read, then between its run read and coverage read.
    hooks.push({ when: /FROM ledger_projection_events t WHERE/, run: async () => { swept += await store.pruneRuns('testnet'); } });
    await assert.rejects(store.page('testnet', owner, { generation: old }), LedgerCursorError, 'a pruned run is never served as a complete empty page');
    assert.equal(swept, 1);
  } finally { await db.close(); }
}

async function marketPageAgainstPrune() {
  const { db, pool, hooks } = embedded();
  try {
    const native = currentDlmmMarketOriginals().find(c => c.file === 'order-0-filled-default.json');
    assert(native);
    const p = currentDlmmMarketFixture(native).projection as CurrentDlmmMarketProjection;
    const store = new PostgresMarketStore<CurrentDlmmMarketProjection>(pool, 'dlmm-market-ledger-v2'); await store.initialize();
    const { network, pool: address } = p.binding, first = await store.publish(p, null);
    assert.equal((await store.page(network, address, { generation: first.generation })).observations.length, 3);
    // The generation and the rows only it saw go in one sweep between the reader's generation read and its row read.
    hooks.push({ when: /FROM market_candidates WHERE network=\$1 AND pool=\$2 AND since<=\$3/, run: async () => {
      await pool.query('DELETE FROM market_generations WHERE generation=$1', [first.generation]);
      await pool.query('DELETE FROM market_candidates WHERE network=$1 AND pool=$2', [network, address]);
    } });
    await assert.rejects(store.page(network, address, { generation: first.generation }), MarketCursorError, 'a pruned generation is never served as an empty page');
  } finally { await db.close(); }
}

async function main() {
  await receiverBySender();
  await ledgerPageAgainstPrune();
  await marketPageAgainstPrune();
  console.log('Ledger reads: a receiver is matched by sender and created_lt; a ledger or market page read across a prune is refused.');
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });

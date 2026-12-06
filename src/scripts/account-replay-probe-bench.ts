// Measure the exact SQL emitted by the bounded physical reader separately from
// the original-BOC route benchmark. Synthetic rows exercise key order and ties.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { LedgerSqlPool } from '../ledger/store';
import { PostgresOrderStore } from '../runtime/orderStore';

const hash = 'b'.repeat(64), account = '0:' + hash;
const release = { manifestHash: hash, releaseId: 'probe', network: 'ton:localnet', factory: account, factoryCodeHash: hash, orderCodeHash: hash };
async function capture(bytewise: boolean, descending: boolean) {
  let statement = '';
  const pool: LedgerSqlPool = {
    query: async sql => {
      if (sql.includes('pg_database')) return { rows: [{ bytewise }] };
      statement = sql; return { rows: [] };
    }, connect: async () => { throw Error('unexpected transaction'); }, end: async () => {},
  };
  const store = new PostgresOrderStore(pool, release);
  if (descending) await store.evidenceChain(account, '11', 1, 'message-probe');
  else await store.evidenceAfter(account, '11', 4, 'message-probe');
  assert.ok(statement); return statement;
}
interface Plan {
  'Node Type': string; 'Actual Rows': number; 'Actual Loops': number;
  'Rows Removed by Filter'?: number; 'Index Name'?: string; 'Relation Name'?: string; Plans?: Plan[];
}
function visits(p: Plan): Plan[] { return [p, ...(p.Plans || []).flatMap(visits)]; }
async function measure(db: PGlite, statement: string, params: unknown[], optimized: boolean) {
  const query = await db.query<{ 'QUERY PLAN': [{ Plan: Plan }] }>('EXPLAIN (ANALYZE, COSTS OFF, FORMAT JSON) ' + statement, params);
  const scans = visits(query.rows[0]['QUERY PLAN'][0].Plan)
    .filter(p => p['Relation Name'] === 'current_transaction_evidence')
    .map(p => ({ node: p['Node Type'], index: p['Index Name'], loops: p['Actual Loops'],
      rows: p['Actual Rows'] * p['Actual Loops'], rejected: (p['Rows Removed by Filter'] || 0) * p['Actual Loops'] }));
  if (optimized) {
    assert.equal(scans.length, 2);
    assert.ok(scans.every(p => p.index === 'current_transaction_evidence_pkey'));
    assert.equal(scans[0].loops, 20);
    assert.ok(scans[0].rows <= 20 * Number(params[3]));
    assert.ok(scans[1].rows <= Number(params[3]));
  }
  const t = performance.now(), cpu = process.cpuUsage(), rounds = 5;
  let keys: unknown[] = [];
  for (let i = 0; i < rounds; i++) keys = (await db.query(statement, params)).rows;
  const used = process.cpuUsage(cpu);
  return { keys, cpuMs: +((used.user + used.system) / (1000 * rounds)).toFixed(2),
    wallMs: +((performance.now() - t) / rounds).toFixed(2), scans };
}
async function main() {
  const scratch = resolve('.local');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(resolve(scratch, 'replay-probe-')), db = new PGlite(dir);
  try {
    await db.exec(readFileSync(resolve(__dirname, '../../sql/ledger.sql'), 'utf8'));
    let populated = 0;
    for (const size of [100_000, 1_000_000]) {
      for (; populated < size; populated += 25_000) {
        await db.query(`INSERT INTO current_transaction_evidence SELECT $1,$2,(n+1)/2,lpad(to_hex(n),64,'0'),'{}',0
          FROM generate_series($3::int,$4::int) n`, [hash, account, populated + 1, populated + 25_000]);
      }
      await db.exec('ANALYZE current_transaction_evidence');
      for (const descending of [false, true]) {
        const original = await capture(false, descending), bounded = await capture(true, descending);
        for (const lt of [11, Math.floor(size / 4), Math.floor(size / 2) - 2]) {
          const params = [hash, account, String(lt), descending ? 1 : 4];
          const before = await measure(db, original, params, false), after = await measure(db, bounded, params, true);
          assert.deepEqual(after.keys, before.keys);
          console.log(JSON.stringify({ size, descending, lt, keys: after.keys.length,
            original: { cpuMs: before.cpuMs, wallMs: before.wallMs, scans: before.scans },
            bounded: { cpuMs: after.cpuMs, wallMs: after.wallMs, scans: after.scans } }));
        }
      }
    }
  } finally { await db.close(); rmSync(dir, { recursive: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

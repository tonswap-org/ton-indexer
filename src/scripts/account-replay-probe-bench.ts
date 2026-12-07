// Measure the exact SQL emitted by the bounded physical reader's message probes
// separately from the original-BOC route benchmark. Synthetic rows exercise key
// order and ties (two rows per logical time) across decimal widths.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { LedgerSqlPool } from '../ledger/store';
import { PostgresOrderStore } from '../runtime/orderStore';

const hash = 'b'.repeat(64), account = '0:' + hash;
const release = { manifestHash: hash, releaseId: 'probe', network: 'ton:localnet', factory: account, factoryCodeHash: hash, orderCodeHash: hash };
async function capture(descending: boolean) {
  let statement = '';
  const pool: LedgerSqlPool = {
    query: async sql => { statement = sql; return { rows: [] }; },
    connect: async () => { throw Error('unexpected transaction'); }, end: async () => {},
  };
  const store = new PostgresOrderStore(pool, release);
  if (descending) await store.evidenceChain(account, '11', 1);
  else await store.evidenceAfter(account, '11', 4);
  assert.ok(statement); return statement;
}
interface Plan {
  'Node Type': string; 'Actual Rows': number; 'Actual Loops': number;
  'Index Name'?: string; 'Relation Name'?: string; Plans?: Plan[];
}
function visits(p: Plan): Plan[] { return [p, ...(p.Plans || []).flatMap(visits)]; }
async function measure(db: PGlite, statement: string, params: unknown[]) {
  const query = await db.query<{ 'QUERY PLAN': [{ Plan: Plan }] }>('EXPLAIN (ANALYZE, COSTS OFF, FORMAT JSON) ' + statement, params);
  const nodes = visits(query.rows[0]['QUERY PLAN'][0].Plan);
  const scans = nodes.filter(p => p['Relation Name'] === 'current_transaction_evidence')
    .map(p => ({ node: p['Node Type'], index: p['Index Name'], rows: p['Actual Rows'] * p['Actual Loops'] }));
  // One primary-key range scan that stops after the limit; no sort of the account's history.
  assert.equal(scans.length, 1);
  assert.equal(scans[0].index, 'current_transaction_evidence_pkey');
  assert.ok(scans[0].rows <= Number(params[3]));
  assert.ok(!nodes.some(p => p['Node Type'] === 'Sort'));
  const t = performance.now(), cpu = process.cpuUsage(), rounds = 5;
  let keys: { lt: string; hash: string }[] = [];
  for (let i = 0; i < rounds; i++) keys = (await db.query<{ lt: string; hash: string }>(statement, params)).rows;
  const used = process.cpuUsage(cpu);
  return { keys: keys.map(row => [row.lt, row.hash]), cpuMs: +((used.user + used.system) / (1000 * rounds)).toFixed(2),
    wallMs: +((performance.now() - t) / rounds).toFixed(2), scans };
}
/** Row n (from 1) has logical time floor((n+1)/2) and hash n in hex. */
const row = (n: number) => [String(Math.floor((n + 1) / 2)), n.toString(16).padStart(64, '0')];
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
        const statement = await capture(descending);
        // 9, 99, 9999: the neighbours lie across a decimal width change.
        for (const lt of [9, 99, 9999, Math.floor(size / 4), Math.floor(size / 2) - 2]) {
          const params = [hash, account, String(lt), descending ? 1 : 4], probe = await measure(db, statement, params);
          // Rows above lt start at row 2lt+1; the newest row at or below lt is row 2lt (the larger hash of the tie).
          assert.deepEqual(probe.keys, descending ? [row(2 * lt)] : [1, 2, 3, 4].map(k => row(2 * lt + k)));
          console.log(JSON.stringify({ size, descending, lt, keys: probe.keys.length, cpuMs: probe.cpuMs, wallMs: probe.wallMs, scans: probe.scans }));
        }
      }
    }
  } finally { await db.close(); rmSync(dir, { recursive: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

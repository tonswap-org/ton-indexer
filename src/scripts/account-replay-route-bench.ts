// Full mint collector and production SQL adapters over the original 107-row
// capture. Cardinality padding is outside the proven prefix, never replayed.
// The separate account-replay-scale-bench measures authenticating linked rows.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { loadavg } from 'node:os';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { LedgerSqlPool } from '../ledger/store';
import { bindOrderRelease } from '../orders/discovery';
import { PostgresOrderStore } from '../runtime/orderStore';
import { collectT3OperationEvidence } from '../runtime/t3OperationEvidence';
import { t3OperationFixture } from './current-t3-operation-evidence-test';

const cpuMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
const fixed = (v: number) => Number(v.toFixed(2));
const mib = (v: number) => fixed(v / 1024 ** 2);
const quantiles = (samples: number[]) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50: fixed(sorted[Math.ceil(sorted.length * .5) - 1]), p99: fixed(sorted[Math.ceil(sorted.length * .99) - 1]) };
};

async function worker(mode: string, dbPath: string, baseline: string, added: number, rounds: number, expected: string) {
  const fixture = t3OperationFixture(), request = fixture.makeRequest('mint');
  const db = new PGlite(dbPath);
  const query = async (q: string, args?: unknown[]) => db.query(q, args);
  // This benchmark issues one collector at a time. Concurrent independent SQL
  // sessions are covered by the separate native integration gate.
  const pool: LedgerSqlPool = { query, connect: async () => ({ query }), end: () => db.close() };
  const Store: typeof PostgresOrderStore = mode === 'baseline' ? require(resolve(baseline, 'src/runtime/orderStore.ts')).PostgresOrderStore : PostgresOrderStore;
  const store = new Store(pool, bindOrderRelease(fixture.manifest));
  const collect: typeof collectT3OperationEvidence = mode === 'baseline'
    ? require(resolve(baseline, 'src/runtime/t3OperationEvidence.ts')).collectT3OperationEvidence : collectT3OperationEvidence;
  try {
    if (mode === 'seed') {
      await db.exec(readFileSync(resolve(__dirname, '../../sql/ledger.sql'), 'utf8'));
      for (const row of fixture.rows) await store.retain(row.evidence, row.seqno);
    }
    if (mode === 'pad') {
      const old = Number(expected);
      // The range is strictly after every native transaction. Synthetic rows
      // carry no BOC and are never read by the measured request. Equally many
      // compact records in the same indexed replay test its point/range seeks.
      const params = [fixture.manifest.manifestHash, fixture.hub, old + 1, added];
      await db.query(`INSERT INTO current_transaction_evidence(manifest_hash,account,lt,hash,evidence,containing_seqno)
        SELECT $1,$2,99999990000000000::numeric+n,lpad(to_hex(n),64,'0'),'{}'::jsonb,2 FROM generate_series($3::int,$4::int) n`, params);
      await db.query(`INSERT INTO current_account_replay_entries(replay_id,key,value)
        SELECT r.id,'record/0/' || lpad(to_hex(10000000000000000+n),16,'0'),decode(md5(n::text),'hex')
        FROM current_account_replays r CROSS JOIN generate_series($3::int,$4::int) n
        WHERE r.manifest_hash=$1 AND r.account=$2 AND r.last_lt IS NOT NULL`, params);
      await db.exec('ANALYZE current_transaction_evidence; ANALYZE current_account_replay_entries;');
      return { mode, paddedRows: added };
    }
    const then = Date.now; Date.now = () => fixture.unixTime * 1000;
    try {
      let hash = '', resultBytes = 0;
      const one = async () => {
        const result = await collect(fixture.manifest, fixture.source, store, request);
        assert.deepEqual(result.coverage, { complete: true, gaps: [] });
        assert.equal(result.receipts.length, 1); assert.equal(result.transactions.length, 7);
        const bytes = JSON.stringify(result);
        resultBytes = Buffer.byteLength(bytes);
        const digest = createHash('sha256').update(bytes).digest('hex');
        assert.equal(digest, hash || expected || digest); hash = digest;
      };
      const cpu = cpuMs(), time = performance.now();
      await one();
      const first = { routeCpuMs: fixed(cpuMs() - cpu), routeWallMs: fixed(performance.now() - time),
        processCpuMs: fixed(cpuMs()), processWallMs: fixed(process.uptime() * 1000), rssMiB: mib(process.memoryUsage().rss) };
      const wall: number[] = [], cpus: number[] = [];
      for (let i = 0; i < rounds; i++) {
        const t = performance.now(), c = cpuMs(); await one();
        wall.push(performance.now() - t); cpus.push(cpuMs() - c);
      }
      return { mode, paddedRows: added, first, warm: rounds ? { n: rounds, cpuMs: quantiles(cpus), wallMs: quantiles(wall) } : undefined,
        hash, resultBytes, load: loadavg().map(fixed) };
    } finally { Date.now = then; }
  } finally { await pool.end(); }
}

async function main() {
  const baseline = process.argv[2];
  assert(baseline, 'Supply a read-only reference checkout of 01e900b');
  const samples = Number(process.argv[3] ?? 100);
  assert(Number.isSafeInteger(samples) && samples >= 1);
  const dir = resolve('.local'); mkdirSync(dir, { recursive: true });
  const dbPath = mkdtempSync(resolve(dir, 'route-replay-bench-'));
  let hash = '';
  const run = async (mode: string, size: number, n: number, expected = hash) => {
    const child = fork(__filename, ['--worker', mode, dbPath, resolve(baseline), String(size), String(n), expected], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const result = await new Promise<Awaited<ReturnType<typeof worker>>>((ok, fail) => {
      let msg: Awaited<ReturnType<typeof worker>> | undefined;
      child.on('message', m => { msg = m as typeof msg; });
      child.on('error', fail);
      child.on('exit', (code, signal) => code === 0 && msg ? ok(msg) : fail(Error('benchmark worker ' + mode + ' exited ' + (signal ?? code))));
    });
    console.log(JSON.stringify(result)); return result;
  };
  try {
    const seed = await run('seed', 0, 0);
    assert(seed.hash); hash = seed.hash;
    let old = 0;
    for (const size of [1_000, 10_000, 100_000]) {
      await run('pad', size, 0, String(old));
      await run('restart', size, size === 100_000 ? samples : 0);
      old = size;
    }
    await run('baseline', old, samples);
  } finally { rmSync(dbPath, { recursive: true, force: true }); }
}
if (process.argv[2] === '--worker') {
  worker(process.argv[3], process.argv[4], process.argv[5], Number(process.argv[6]), Number(process.argv[7]), process.argv[8])
    .then(result => process.send!(result)).catch(error => { console.error(error); process.exitCode = 1; });
} else main().catch(error => { console.error(error); process.exitCode = 1; });

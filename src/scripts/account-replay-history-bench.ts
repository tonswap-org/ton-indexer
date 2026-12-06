/** End-to-end restart at actual synthetic hub row counts. The fixture generator
 * produces complete original BOCs; PostgreSQL stores them in the same table
 * the deployed collector reads. Child processes reopen the on-disk database. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { OrderTransactionEvidence } from '../orders/evidence';
import { verifyOrderTransaction } from '../orders/evidence';
import { embeddedReplayPool } from './support/embeddedReplayPool';
import { PostgresOrderStore } from '../runtime/orderStore';
import { collectT3OperationEvidence } from '../runtime/t3OperationEvidence';
import { createOperationEvidenceGate } from '../runtime/operationEvidenceGate';
import { boundaryState } from '../runtime/physicalEvidence';
import { hubGenerator } from './account-replay-scale-bench';
import { t3OperationFixture } from './current-t3-operation-evidence-test';

const clock = () => ({ cpu: process.cpuUsage(), wall: performance.now() });
const elapsed = (t: ReturnType<typeof clock>) => {
  const cpu = process.cpuUsage(t.cpu); return { cpuSeconds: (cpu.system + cpu.user) / 1e6, wallSeconds: (performance.now() - t.wall) / 1000 };
};
type SourceRow = { evidence: OrderTransactionEvidence; lt: string; hash: string };
type Boundary = { boc: string; now: number; size: number };
async function answer(db: PGlite, boundary: Boundary, reopened = false) {
  const f = t3OperationFixture(), store = new PostgresOrderStore(embeddedReplayPool(db), {
    manifestHash: f.manifest.manifestHash, releaseId: f.manifest.releaseId, network: f.manifest.network,
    factory: '', factoryCodeHash: '', orderCodeHash: '',
  });
  const head = f.head;
  // All native messages were sent and delivered at the retained first block.
  // Subsequent generated rows are in later blocks; a physical lookup at block 1
  // must see the original account, even after 100,000 more transactions.
  head.seqno = boundary.size + 1;
  head.utime = boundary.now;
  const hub = boundaryState(f.hub, boundary.boc, head.seqno).state;
  const source = { ...f.source,
    getAccountState: async (...args: Parameters<typeof f.source.getAccountState>) => args[0] === f.hub
      ? { ...hub, anchor: { shardBlock: { ...head, workchain: 0 }, genUtime: head.utime } }
      : f.source.getAccountState(...args),
    getAccountStateAtSeqno: async (account: string, seqno: number) => {
      assert.equal(seqno, 1, 'native delivery block');
      const state = await f.source.getAccountState(account, { at: head });
      return { ...state, anchor: { shardBlock: { ...head, workchain: 0, seqno }, genUtime: f.unixTime } };
    },
  };
  const request = f.makeRequest('mint'), t = clock();
  const collect = (signal?: AbortSignal) => collectT3OperationEvidence(f.manifest, source, store, request, signal);
  const result = reopened ? await createOperationEvidenceGate().run(collect, () => Error('mint evidence deadline')) : await collect();
  assert(result.coverage.complete && result.receipts.length > 0 && result.transactions.length > 0, JSON.stringify(result.coverage));
  return { ...elapsed(t), receipts: result.receipts.length, transactions: result.transactions.length };
}
async function main() {
  if (process.argv[2] === '--read') {
    const dir = process.argv[3], boundary: Boundary = JSON.parse(readFileSync(join(dir, 'head.json'), 'utf8'));
    Date.now = () => boundary.now * 1000;
    const db = new PGlite(join(dir, 'db'));
    try {
      const operation = await answer(db, boundary, true);
      const cpu = process.cpuUsage();
      console.log(JSON.stringify({ step: 'new process through first full mint response', rows: boundary.size, operation,
        cpuSeconds: (cpu.system + cpu.user) / 1e6, wallSeconds: process.uptime(), rssBytes: process.memoryUsage().rss }));
    } finally { await db.close(); }
    return;
  }
  const sizes = process.argv.slice(2).map(Number);
  assert(sizes.length && sizes.every((n,i) => Number.isSafeInteger(n) && n > (sizes[i-1] ?? 17)));
  const scratch = resolve('.local/replay'); mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'history-'));
  try {
    const g = hubGenerator(), f = t3OperationFixture(), steps = g.generated(sizes.at(-1)! - g.original.length);
    const original = f.rows.map(({ evidence }) => { const t = verifyOrderTransaction(evidence); return { evidence, lt: String(t.tx.lt), hash: t.hash }; });
    assert.equal(f.rows.filter(r => r.evidence.account === f.hub).length, g.original.length);
    // The native fixture is in the future relative to the host. Keep one clock
    // for this entire isolated process, including database open/close timers.
    const now = Math.max(f.unixTime, g.time() + sizes.at(-1)!); Date.now = () => now * 1000;
    let db = new PGlite(join(dir, 'db')); await db.exec(readFileSync(resolve('sql/ledger.sql'), 'utf8'));
    const insert = async (rows: SourceRow[], firstBlock?: number) => {
      await db.query(`INSERT INTO current_transaction_evidence(manifest_hash,account,lt,hash,containing_seqno,evidence)
        SELECT $1,r.account,r.lt::numeric,r.hash,r.seqno,r.evidence FROM jsonb_to_recordset($2::jsonb) AS r(account text,lt text,hash text,seqno int,evidence jsonb)`,
        [f.manifest.manifestHash, JSON.stringify(rows.map((r,i) => ({ ...r, account: r.evidence.account, seqno: firstBlock === undefined ? 1 : firstBlock + i })))]);
    };
    for (let i = 0; i < original.length; i+=32) await insert(original.slice(i, i+32));
    let size = g.original.length, lastBoc = g.original.at(-1)!.afterShardAccountBoc;
    for (const limit of sizes) {
      const ingestion = clock();
      while (size < limit) {
        const batch = [];
        for (let i = 0; i < 64 && size < limit; i++, size++) {
          const row = steps.next(); assert(!row.done); batch.push(row.value); lastBoc = row.value.evidence.afterShardAccountBoc;
        }
        await insert(batch, size - batch.length + 2);
        if (Math.floor(size / 4096) !== Math.floor((size - batch.length) / 4096)) console.log('retained', size);
      }
      console.log(JSON.stringify({ step: 'generate and retain original rows', rows: size, ...elapsed(ingestion) }));
      const boundary = { size, boc: lastBoc, now };
      writeFileSync(join(dir, 'head.json'), JSON.stringify(boundary));
      console.log(JSON.stringify({ step: 'one-time forward migration and full mint', rows: size, ...await answer(db, boundary) }));
      await db.close();
      const child = spawnSync(process.execPath, ['--require', 'tsx/cjs', __filename, '--read', dir], { stdio: 'inherit', timeout: 180000 });
      assert.equal(child.status, 0); db = new PGlite(join(dir, 'db'));
    }
    await db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { LedgerSqlPool } from '../ledger/store';
import type { LedgerCatalog } from '../ledger/schemaReadiness';
import { PostgresReplayStore } from '../runtime/pgReplayStore';
import { createOrdersRuntime } from '../runtime/ordersRuntime';
import { createOperationEvidenceGate } from '../runtime/operationEvidenceGate';
import type { RuntimeDeps } from '../runtime/worker';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';

/** Exercise the worker pool's actual configured size without requiring independent PG sockets. */
export async function replayPoolCapacity() {
  const manifest = runtimeManifestFixture();
  let size = 0;
  const runtime = createOrdersRuntime({
    manifest: { runtime: manifest, releaseId: manifest.releaseId, manifestHash: manifest.manifestHash },
    config: { network: 'testnet', databaseUrl: 'scripted' }, logger: { warn() {} },
  } as unknown as RuntimeDeps, { catalog: {} as LedgerCatalog, poolFactory: async (_url, _hash, options) => {
    size = options!.size!; throw Error('capacity recorded');
  } });
  runtime.start();
  await runtime.stop();
  assert(size > 0);
  let occupied = 0, peak = 0;
  const waiting: Array<() => void> = [];
  const pool: LedgerSqlPool = {
    async connect() {
      if (occupied === size) await new Promise<void>(resolve => waiting.push(resolve));
      else occupied++;
      peak = Math.max(peak, occupied);
      return {
        async query(sql) {
          if (sql.includes('SELECT revision')) return { rows: [{ revision: 'source' }] };
          if (sql.includes('FROM current_account_replays')) return { rows: [{ id: 'replay', lt: null }] };
          return { rows: [] };
        },
        release() { const next = waiting.shift(); if (next) next(); else occupied--; },
      };
    },
    async query(sql) {
      const client = await pool.connect();
      try { return await client.query(sql); } finally { client.release!(); }
    },
    async end() {},
  };
  const db = new PostgresReplayStore(pool, manifest.manifestHash);
  let release!: () => void, ready!: () => void;
  const resume = new Promise<void>(resolve => { release = resolve; });
  const active = new Promise<void>(resolve => { ready = resolve; });
  let held = 0;
  const step = (scope: string) => db.transaction(scope, scope, 'v1', async () => {
    if (++held === 3) ready();
    await resume;
  });
  const gate = createOperationEvidenceGate();
  const jobs = [step('factory'), ...['receipt', 'claim'].map(s => gate.run(() => step(s), () => Error('unavailable')))];
  try {
    await active;
    const read = pool.query('SELECT snapshot FROM current_order_publication');
    await nextTurn();
    console.log({ configured: size, replaySessions: held, peak, waitingForSnapshot: waiting.length });
    assert.equal(waiting.length, 0, 'one snapshot read can start during the collection cycle and two admitted evidence jobs');
    await read;
  } finally {
    release();
    await Promise.all(jobs); await gate.stop();
  }
}
if (require.main === module) replayPoolCapacity().catch(error => { console.error(error); process.exitCode = 1; });

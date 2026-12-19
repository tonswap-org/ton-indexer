import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** The pinned native worker executable every producer ran (src/scripts/recapture/producer-runner.py): the contracts
 * checkout's own file, locked by path, size and digest only, never copied into a run. Its identity is the binary the
 * retained worker build manifest names. */
export const WORKER_EXECUTABLE = '<contracts>/tests/fixtures/native/ton-transaction-worker';
export const WORKER_MANIFEST_SNAPSHOT = 'source/contracts/tests/fixtures/native/transaction-worker-build.json';

type LockRow = { path: string; snapshot?: string; bytes: number; sha256: string };

/** Checks every locked file against its retained copy, and the one row without a copy against the worker manifest. */
export function assertLockedFiles(lock: { files: LockRow[] }, retained: (snapshot: string) => Buffer) {
  const seen = new Set<string>();
  let worker: LockRow | undefined;
  for (const row of lock.files) {
    if (row.snapshot === undefined) {
      assert(worker === undefined && row.path === WORKER_EXECUTABLE, `${row.path}: only the worker executable is locked without a copy`);
      worker = row;
      continue;
    }
    assert(!seen.has(row.snapshot), `${row.snapshot}: locked once`); seen.add(row.snapshot);
    const bytes = retained(row.snapshot);
    assert.equal(bytes.length, row.bytes, row.snapshot); assert.equal(sha(bytes), row.sha256, row.snapshot);
  }
  assert(worker, 'the lock names the pinned worker executable');
  const manifest = JSON.parse(retained(WORKER_MANIFEST_SNAPSHOT).toString('utf8'));
  assert.equal(worker.sha256, manifest.binary.sha256, 'the locked worker is the retained manifest\'s binary');
  assert.equal(worker.bytes, manifest.binary.bytes, 'the locked worker is the retained manifest\'s binary');
}

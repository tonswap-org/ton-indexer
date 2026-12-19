import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadSnapshotFile, writeSnapshotFile } from '../snapshot';
import { MemoryStore } from '../store/memoryStore';
import { loadConfig } from '../config';
import { StoreSnapshot } from '../store/memoryStore';

const config = loadConfig();
const store = new MemoryStore({ ...config, maxAddresses: 10 });
const txHash = Buffer.alloc(32, 2).toString('base64');

store.addTransactions('addr1', [
  {
    address: 'addr1',
    lt: '2',
    hash: txHash,
    utime: 2,
    success: true,
    inMessage: undefined,
    outMessages: [],
    kind: 'transfer',
    actions: [],
    ui: {
      txId: `2:${txHash}`,
      utime: 2,
      status: 'success',
      txType: 'Transfer',
      outCount: 0,
      detail: { kind: 'transfer' },
      kind: 'transfer',
      actions: [],
    },
  },
]);

const snapshot: StoreSnapshot = store.exportSnapshot();
assert.equal(snapshot.entries.length, 1);

const restored = new MemoryStore({ ...config, maxAddresses: 10 });
restored.importSnapshot(snapshot);
const page = restored.getPage('addr1', 1);
assert.ok(page);
assert.equal(page?.txs.length, 1);
assert.equal(page?.txs[0]?.lt, '2');

async function fileChecks() {
  const fileSnapshot = JSON.parse(JSON.stringify(snapshot)) as StoreSnapshot;
  const directory = mkdtempSync(join(tmpdir(), 'indexer-snapshot-test-'));
  try {
    const path = join(directory, 'snapshot.json');
    await writeSnapshotFile(path, fileSnapshot);
    assert.deepEqual(loadSnapshotFile(path), fileSnapshot);
    assert.equal(readFileSync(path, 'utf8'),
      `${JSON.stringify({ version: 2, createdAt: snapshot.createdAt, entries: 1 })}\n${JSON.stringify(snapshot.entries[0])}\n`, 'a header line, then a line for each address');
    // A file cut short is not a snapshot, whether inside a line or between two.
    const whole = readFileSync(path, 'utf8'), cut = join(directory, 'cut.json');
    for (const text of [whole.slice(0, -40), whole.slice(0, whole.indexOf('\n') + 1), `${whole}${JSON.stringify(snapshot.entries[0])}\n`, '']) {
      writeFileSync(cut, text); assert.equal(loadSnapshotFile(cut), null);
    }
    // What is saved is the store as it was when the save was asked for, even while it waits its turn.
    const live = JSON.parse(JSON.stringify(snapshot)) as StoreSnapshot;
    const first = writeSnapshotFile(path, fileSnapshot), queued = writeSnapshotFile(path, live);
    live.entries[0].txs.push({ ...live.entries[0].txs[0], lt: '3' }); live.entries[0].stats.historyComplete = !live.entries[0].stats.historyComplete;
    await Promise.all([first, queued]);
    assert.deepEqual(loadSnapshotFile(path), fileSnapshot, 'later changes to the store are not in an earlier save');
    writeFileSync(`${path}.tmp`, 'interrupted write');
    assert.deepEqual(loadSnapshotFile(path), fileSnapshot);
    assert.equal(readdirSync(directory).some(name => name.endsWith('.tmp')), false, 'load removes stale temporary data');

    const pending = writeSnapshotFile(path, fileSnapshot);
    assert.ok(pending instanceof Promise);
    const overlapping = writeSnapshotFile(path, fileSnapshot);
    assert.ok(overlapping instanceof Promise);
    await overlapping;
    await pending;
    const later = { ...fileSnapshot, createdAt: fileSnapshot.createdAt + 1 };
    await Promise.all([writeSnapshotFile(path, fileSnapshot), writeSnapshotFile(path, later)]);
    assert.deepEqual(loadSnapshotFile(path), later, 'concurrent saves are serialized');
    assert.equal(readdirSync(directory).some(name => name.endsWith('.tmp')), false);

    const blocked = join(directory, 'target-is-a-directory');
    mkdirSync(blocked);
    for (let i = 0; i < 3; i += 1) await assert.rejects(writeSnapshotFile(blocked, snapshot));
    assert.equal(readdirSync(directory).some(name => name.endsWith('.tmp')), false, 'failed saves leak no files');
    await writeSnapshotFile(path, later);
    assert.deepEqual(loadSnapshotFile(path), later, 'a failed writer cannot poison later saves');
  } finally { rmSync(directory, { recursive: true, force: true }); }
  await largeSave();
  console.log('snapshot ok: line-by-line atomic saves that do not hold the event loop, promise writes, serialization and failure cleanup');
}

/** A large store is saved a bounded piece at a time. Encoding it as one string held the event loop
 * for the whole encoding (measured below on the same data) on every autosave. */
async function largeSave() {
  const sample = snapshot.entries[0].txs[0], addresses = 40, each = 1_500;
  const large: StoreSnapshot = { version: 1, createdAt: 1, entries: Array.from({ length: addresses }, (_, a) => ({
    address: `addr${a}`, stats: { ...snapshot.entries[0].stats },
    txs: Array.from({ length: each }, (_, t) => ({ ...sample, address: `addr${a}`, lt: String(each - t), note: 'x'.repeat(2_000) } as typeof sample)),
  })) };
  const directory = mkdtempSync(join(tmpdir(), 'indexer-snapshot-large-'));
  try {
    const path = join(directory, 'snapshot.json');
    let started = performance.now();
    const oneString = JSON.stringify(large).length;
    const oneStringMs = performance.now() - started;
    // A timer due every millisecond: the longest gap between two runs is the longest the event loop was held.
    let last = performance.now(), longestMs = 0;
    const probe = setInterval(() => { const now = performance.now(); longestMs = Math.max(longestMs, now - last); last = now; }, 1);
    await new Promise(resolve => setTimeout(resolve, 20));
    longestMs = 0; started = last = performance.now();
    await writeSnapshotFile(path, large);
    const saveMs = performance.now() - started;
    await new Promise(resolve => setTimeout(resolve, 2)); clearInterval(probe);
    console.log(`saving ${addresses * each} transactions (${(oneString / 1e6).toFixed(0)} MB): as one string the event loop is held ${oneStringMs.toFixed(0)} ms; `
      + `saved in ${saveMs.toFixed(0)} ms with the longest hold ${longestMs.toFixed(1)} ms`);
    assert(longestMs < oneStringMs / 3, `the save held the event loop for ${longestMs.toFixed(0)} ms; encoding it whole takes ${oneStringMs.toFixed(0)} ms`);
    const loaded = loadSnapshotFile(path)!;
    assert.equal(loaded.entries.length, addresses); assert.equal(loaded.entries.reduce((total, entry) => total + entry.txs.length, 0), addresses * each);
    assert.deepEqual(loaded.entries[addresses - 1].txs[each - 1], JSON.parse(JSON.stringify(large.entries[addresses - 1].txs[each - 1])));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
fileChecks().catch(error => { console.error(error); process.exitCode = 1; });

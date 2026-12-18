import { closeSync, existsSync, openSync, readSync, rmSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { StoreSnapshot } from './store/memoryStore';

/** The snapshot file is lines of JSON: a header `{"version":2,"createdAt":<ms>,"entries":<count>}`
 * and then one line for each address. Saving encodes and writes about a megabyte at a time and
 * loading parses a line at a time, so neither holds the whole store as one string. One string took
 * 0.7 s of the HTTP thread for 150,000 retained transactions on every autosave, and could not be
 * built at all past roughly 230,000 (V8's string limit) although the store may retain 2,000,000. */
const FILE_VERSION = 2;
const WRITE_CHARS = 1 << 20;
const READ_BYTES = 1 << 20;
const NEWLINE = 10;

// A fixed temporary path requires serialization, including callers that use
// different spellings of the same target. No unbounded files accumulate on ENOSPC.
const pendingWrites = new Map<string, Promise<void>>();

function* lines(fd: number): Generator<string> {
  const chunk = Buffer.allocUnsafe(READ_BYTES);
  let carry: Buffer[] = [];
  for (let read = readSync(fd, chunk, 0, chunk.length, null); read > 0; read = readSync(fd, chunk, 0, chunk.length, null)) {
    const view = chunk.subarray(0, read);
    let start = 0;
    for (let end = view.indexOf(NEWLINE); end !== -1; end = view.indexOf(NEWLINE, start)) {
      yield Buffer.concat([...carry, view.subarray(start, end)]).toString('utf8');
      carry = []; start = end + 1;
    }
    if (start < read) carry.push(Buffer.from(view.subarray(start)));
  }
  // The writer ends every line; anything left is a save that was cut short and does not parse.
  if (carry.length) yield Buffer.concat(carry).toString('utf8');
}

/** The saved store, or null when there is no file or it is not a complete snapshot. Synchronous: it
 * runs at startup before the server listens, and for the operator's explicit restore. */
export const loadSnapshotFile = (path: string): StoreSnapshot | null => {
  const target = resolve(path);
  if (!pendingWrites.has(target)) {
    try { rmSync(`${target}.tmp`, { force: true }); } catch { /* Reading the durable file can still succeed. */ }
  }
  if (!existsSync(target)) return null;
  let fd: number | undefined;
  try {
    fd = openSync(target, 'r');
    const rows = lines(fd), first = rows.next();
    const header = first.done ? null : JSON.parse(first.value);
    if (!header || header.version !== FILE_VERSION || typeof header.createdAt !== 'number'
      || !Number.isSafeInteger(header.entries) || header.entries < 0) return null;
    const entries: StoreSnapshot['entries'] = [];
    for (const row of rows) {
      if (entries.length === header.entries) return null;
      entries.push(JSON.parse(row));
    }
    // The header counts the lines that follow, so a file cut at a line boundary is refused too.
    return entries.length === header.entries ? { version: 1, createdAt: header.createdAt, entries } : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

export function writeSnapshotFile(path: string, snapshot: StoreSnapshot): Promise<void> {
  const target = resolve(path);
  // Capture now: the store changes its transaction arrays and stats in place, and a save may wait
  // behind another writer. Each transaction is encoded later, a bounded piece at a time.
  let header: string, entries: StoreSnapshot['entries'];
  try {
    header = JSON.stringify({ version: FILE_VERSION, createdAt: snapshot.createdAt, entries: snapshot.entries.length });
    entries = snapshot.entries.map(entry => ({ ...entry, txs: [...entry.txs], stats: { ...entry.stats } }));
  } catch (error) { return Promise.reject(error); }
  const previous = pendingWrites.get(target) ?? Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    const tmpPath = `${target}.tmp`;
    try {
      const file = await open(tmpPath, 'w');
      try {
        let pending = `${header}\n`;
        for (const entry of entries) {
          pending += `${JSON.stringify(entry)}\n`;
          // Waiting for the disk is where other requests are served.
          if (pending.length >= WRITE_CHARS) { await file.appendFile(pending); pending = ''; }
        }
        if (pending) await file.appendFile(pending);
      } finally { await file.close(); }
      await rename(tmpPath, target);
    } finally {
      await rm(tmpPath, { force: true });
    }
  });
  pendingWrites.set(target, write);
  // Both handlers are present: observing cleanup must not create an unhandled
  // rejection when the caller correctly catches a failed save.
  const release = () => { if (pendingWrites.get(target) === write) pendingWrites.delete(target); };
  void write.then(release, release);
  return write;
}

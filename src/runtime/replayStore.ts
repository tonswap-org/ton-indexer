import { randomUUID } from 'node:crypto';

// Keys are printable ASCII, so the adapter's ordered scans have the same byte
// order in a JavaScript test store and in a database with any cluster locale.
export type ReplayCursor = { lt: string; hash: string; seqno: number };
export interface ReplayTransaction {
  readonly cursor: ReplayCursor | null;
  readonly sourceRevision: string;
  readonly generation: string;
  get(keys: readonly string[]): Promise<Map<string, Buffer>>;
  scan(prefix: string, after: string | null, limit: number): Promise<Array<{ key: string; value: Buffer }>>;
  write(values: ReadonlyMap<string, Buffer | null>): Promise<void>;
  advance(cursor: ReplayCursor): Promise<void>;
  /** Move this locked scope to an empty generation after a verified chain fork. */
  reset(): Promise<void>;
}
export interface ReplayStore {
  sourceRevision(account: string): Promise<string>;
  transaction<T>(scope: string, account: string, version: string, fn: (tx: ReplayTransaction) => Promise<T>): Promise<T>;
}
export function checkReplayKey(key: string, allowEmpty = false) {
  if ((!allowEmpty && !key) || key.length > 1600 || /[^\x20-\x7e]/.test(key)) throw Error('Invalid replay key');
}
export function checkReplayPage(prefix: string, after: string | null, limit: number) {
  checkReplayKey(prefix, true);
  if (after !== null) checkReplayKey(after);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096) throw Error('Invalid replay page size');
}
export function checkReplayAdvance(before: ReplayCursor | null, cursor: ReplayCursor) {
  if (!/^[1-9][0-9]{0,19}$/.test(cursor.lt) || BigInt(cursor.lt) >= 1n << 64n || !/^[0-9a-f]{64}$/.test(cursor.hash)
      || !Number.isSafeInteger(cursor.seqno) || cursor.seqno < 0 || (before && (BigInt(cursor.lt) <= BigInt(before.lt) || cursor.seqno < before.seqno)))
    throw Error('Invalid replay cursor advance');
}

/** Explicit in-process store for fixture chains. Only changed keys are staged
 * in a transaction; buffers handed to a caller never alias committed bytes. */
export class MemoryReplayStore implements ReplayStore {
  private readonly revisions = new Map<string, number>();
  private readonly scopes = new Map<string, { generation: string; cursor: ReplayCursor | null; values: Map<string, Buffer>; keys?: string[] }>();
  private readonly locks = new Map<string, Promise<void>>();
  async sourceRevision(account: string) { return String(this.revisions.get(account) ?? 0); }
  invalidate(account: string) { this.revisions.set(account, (this.revisions.get(account) ?? 0) + 1); }
  async transaction<T>(scope: string, account: string, version: string, fn: (tx: ReplayTransaction) => Promise<T>): Promise<T> {
    const id = JSON.stringify([account, scope]), prior = this.locks.get(id);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    this.locks.set(id, pending);
    try {
      if (prior) await prior;
      const revision = await this.sourceRevision(account), namespace = JSON.stringify([account, scope, version, revision]);
      let state = this.scopes.get(namespace) ?? { generation: randomUUID(), cursor: null, values: new Map<string, Buffer>(), keys: undefined };
      const changes = new Map<string, Buffer | null>();
      let cursor = state.cursor && { ...state.cursor };
      const value = (key: string) => changes.has(key) ? changes.get(key) : state.values.get(key);
      const result = await fn({
        get cursor() { return cursor && { ...cursor }; },
        sourceRevision: revision,
        get generation() { return state.generation; },
        get: async keys => {
          const found = new Map<string, Buffer>();
          for (const key of keys) { checkReplayKey(key); const v = value(key); if (v) found.set(key, Buffer.from(v)); }
          return found;
        },
        scan: async (prefix, after, limit) => {
          checkReplayPage(prefix, after, limit);
          const keys = changes.size ? [...new Set([...state.values.keys(), ...changes.keys()])].sort()
            : (state.keys ??= [...state.values.keys()].sort());
          let lo = 0, hi = keys.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (keys[mid] < prefix || (after !== null && keys[mid] <= after)) lo = mid + 1;
            else hi = mid;
          }
          const found = [];
          for (let i = lo; i < keys.length && keys[i].startsWith(prefix) && found.length < limit; i++) {
            const key = keys[i], v = value(key);
            if (v) found.push({ key, value: Buffer.from(v) });
          }
          return found;
        },
        write: async values => { for (const [key, v] of values) { checkReplayKey(key); changes.set(key, v === null ? null : Buffer.from(v)); } },
        advance: async next => { checkReplayAdvance(cursor, next); cursor = { ...next }; },
        reset: async () => {
          state = { generation: randomUUID(), cursor: null, values: new Map(), keys: undefined }; changes.clear(); cursor = null;
        },
      });
      if (revision !== await this.sourceRevision(account)) throw Error('Replay source changed during transaction');
      for (const [key, v] of changes) {
        if (state.values.has(key) !== (v !== null)) state.keys = undefined;
        if (v === null) state.values.delete(key); else state.values.set(key, v);
      }
      state.cursor = cursor;
      this.scopes.set(namespace, state);
      return result;
    } finally {
      release();
      if (this.locks.get(id) === pending) this.locks.delete(id);
    }
  }
}

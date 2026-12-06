import type { ReplayTransaction } from './replayStore';

/** Transaction-local working set. Missing keys are distinguished from keys that were
 * never loaded. Standalone historical projections use the same byte representation. */
export class ReplayPage {
  private readonly values = new Map<string, Buffer | null>();
  private readonly dirty = new Map<string, Buffer | null>();
  constructor(private readonly tx?: ReplayTransaction) {}
  get generation() {
    if (!this.tx) throw Error('A durable replay generation is required');
    return this.tx.generation;
  }
  get sourceRevision() { return this.tx?.sourceRevision; }
  async load(keys: readonly string[]) {
    if (!this.tx) return;
    const missing = [...new Set(keys.filter(key => !this.values.has(key)))];
    if (!missing.length) return;
    const rows = await this.tx.get(missing);
    for (const key of missing) this.values.set(key, rows.get(key) ?? null);
  }
  get(key: string) {
    if (this.tx && !this.values.has(key)) throw Error('Replay key was not loaded: ' + key);
    return this.values.get(key) ?? null;
  }
  put(key: string, value: Buffer | null) {
    this.values.set(key, value);
    if (this.tx) this.dirty.set(key, value);
  }
  async flush() {
    if (this.tx && this.dirty.size) await this.tx.write(this.dirty);
    this.dirty.clear();
  }
  /** Indexes use fixed-width unsigned keys in original insertion order. Selection
   * runs after all writes, inside the same locked transaction as the checkpoint. */
  async range(prefix: string, after: string | null, limit: number) {
    if (!this.tx) return this.local(prefix).filter(row => after === null || row.key > after).slice(0, limit);
    await this.flush();
    return this.tx.scan(prefix, after, limit);
  }
  async scan(prefix: string, limit = Infinity) {
    if (!this.tx) return this.local(prefix).slice(0, limit);
    await this.flush();
    const result: Array<{ key: string; value: Buffer }> = [];
    while (result.length < limit) {
      const count = Math.min(128, limit - result.length);
      const rows = await this.tx.scan(prefix, result.at(-1)?.key ?? null, count);
      result.push(...rows);
      if (rows.length < count) break;
    }
    return result;
  }
  local(prefix: string, ordered = true) {
    if (this.tx) throw Error('Unbounded local replay enumeration');
    const rows = [...this.values].filter((entry): entry is [string, Buffer] => entry[0].startsWith(prefix) && entry[1] !== null);
    if (ordered) rows.sort(([a], [b]) => a < b ? -1 : 1);
    return rows.map(([key, value]) => ({ key, value }));
  }
}
export const replayId = (id: bigint | string | number) => BigInt(id).toString(16).padStart(16, '0');
export const replayJson = (value: unknown) => Buffer.from(JSON.stringify(value));
export const readReplayJson = <T>(value: Buffer): T => JSON.parse(value.toString());
export type ReplayPoint = { lt: string; hash: string };
export type ReplayMetadata = { lastTx: ReplayPoint | null; previousSeqno: number; steps: number };

/** A 64-level tree mutation/proof reads at most one sibling at each level.
 * Nodes stay in the database between pages. The two tree protocols supply
 * their own leaf and pair hashing rules. */
export class ReplayNodes {
  constructor(readonly page: ReplayPage, readonly prefix: string) {}
  key(level: number, id: bigint) { return this.prefix + '/' + level + '/' + replayId(id); }
  rootKey() { return this.key(64, 0n); }
  path(id: bigint) {
    const keys: string[] = [];
    for (let level = 0; level < 64; level++, id >>= 1n) keys.push(this.key(level, id ^ 1n));
    return keys;
  }
  get(level: number, id: bigint) { return this.page.get(this.key(level, id)); }
  set(level: number, id: bigint, value: Buffer) { this.page.put(this.key(level, id), value); }
}

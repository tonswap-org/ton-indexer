import { ledgerTransaction, type LedgerSqlClient, type LedgerSqlPool } from '../ledger/store';
import type { PerpsPendingOrder } from '../ledger/perpsPendingOrders';

export type PerpsTxPoint = { lt: string; hash: string };
/** How far the tracker has read the engine. Every engine transaction after chain time `fromUtime` up to and including
 * `last` is applied, none skipped. `readUtime`/`readSeqno` are the newest head at which `last` was still the engine's
 * last transaction. While it catches up, `tip` is the transaction it is reading towards and `frontier` the oldest one
 * it has fetched walking back from `tip`; `frontier` is null once that walk has met `last`. */
export type PerpsCursor = { engine: string; fromUtime: number; last: PerpsTxPoint; readUtime: number; readSeqno: number; tip: PerpsTxPoint | null; frontier: PerpsTxPoint | null };
/** One engine event that is not an owner's trade, or one that did not decode (`detail.type === 'undecoded'`). */
export type PerpsFeedRow = { lt: string; position: number; unixTime: number; type: PerpsFeedType | 'undecoded'; owner: string | null; detail: Record<string, unknown> };
export const PERPS_FEED_TYPES = ['liquidation', 'windDown', 'fundDeposit', 'controller', 'listed', 'reclaimed'] as const;
export type PerpsFeedType = typeof PERPS_FEED_TYPES[number];
/** Rows of one owner, of one type, or both. Any filter leaves out the events that did not decode: they name neither. */
export type PerpsFeedFilter = { owner?: string; type?: PerpsFeedType };
/** Ended orders and feed events are kept this long. */
export const PERPS_HISTORY_SECONDS = 90 * 86_400;
export class PerpsCursorMoved extends Error { constructor() { super('Perps tracker cursor moved'); } }

const endedAt = (order: PerpsPendingOrder) => order.outcome ? Math.max(order.outcomeAt, 1) : 0;
/** The tracker's tables, bound to one release by its manifest hash. Every write names the cursor it continues from and
 * is refused when another writer has moved it, so two processes cannot interleave or skip. */
export class PostgresPerpsStore {
  constructor(private pool: LedgerSqlPool, private manifestHash: string) {
    if (!/^[0-9a-f]{64}$/.test(manifestHash)) throw Error('Invalid manifest hash');
  }
  private row(r: any): PerpsCursor {
    return { engine: r.engine, fromUtime: Number(r.from_utime), last: { lt: r.last_lt, hash: r.last_hash }, readUtime: Number(r.read_utime), readSeqno: Number(r.read_seqno),
      tip: r.tip_lt === null ? null : { lt: r.tip_lt, hash: r.tip_hash }, frontier: r.frontier_lt === null ? null : { lt: r.frontier_lt, hash: r.frontier_hash } };
  }
  private static COLUMNS = 'engine,from_utime,last_lt::text AS last_lt,last_hash,read_utime,read_seqno,tip_lt::text AS tip_lt,tip_hash,frontier_lt::text AS frontier_lt,frontier_hash';
  async cursor(): Promise<PerpsCursor | null> {
    const found = await this.pool.query(`SELECT ${PostgresPerpsStore.COLUMNS} FROM current_perps_cursor WHERE manifest_hash=$1`, [this.manifestHash]);
    return found.rows.length ? this.row(found.rows[0]) : null;
  }
  private async held(client: LedgerSqlClient, last: PerpsTxPoint) {
    const found = await client.query(`SELECT ${PostgresPerpsStore.COLUMNS} FROM current_perps_cursor WHERE manifest_hash=$1 FOR UPDATE`, [this.manifestHash]);
    if (found.rows.length !== 1 || found.rows[0].last_lt !== last.lt || found.rows[0].last_hash !== last.hash) throw new PerpsCursorMoved();
    return this.row(found.rows[0]);
  }
  private async putOrders(client: LedgerSqlClient, orders: readonly PerpsPendingOrder[]) {
    if (!orders.length) return;
    await client.query(`INSERT INTO current_perps_orders(manifest_hash,nonce,owner,ended_at,detail)
      SELECT $1,(d->>'nonce')::numeric,d->'order'->>'owner',(d->>'endedAt')::bigint,d->'order' FROM jsonb_array_elements($2::jsonb) AS d
      ON CONFLICT(manifest_hash,nonce) DO UPDATE SET ended_at=EXCLUDED.ended_at,detail=EXCLUDED.detail`,
      [this.manifestHash, JSON.stringify(orders.map(order => ({ nonce: order.nonce, endedAt: endedAt(order), order })))]);
  }
  /** The first cursor of a release: the engine's book at `cursor.last` is where its history starts. */
  async seed(cursor: Pick<PerpsCursor, 'engine' | 'fromUtime' | 'last' | 'readUtime' | 'readSeqno'>, orders: readonly PerpsPendingOrder[]): Promise<boolean> {
    return ledgerTransaction(this.pool, async client => {
      const made = await client.query(`INSERT INTO current_perps_cursor(manifest_hash,engine,from_utime,last_lt,last_hash,read_utime,read_seqno) VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(manifest_hash) DO NOTHING RETURNING manifest_hash`, [this.manifestHash, cursor.engine, cursor.fromUtime, cursor.last.lt, cursor.last.hash, cursor.readUtime, cursor.readSeqno]);
      if (!made.rows.length) return false;
      await this.putOrders(client, orders); return true;
    });
  }
  /** `last` is still the engine's last transaction at this newer head. */
  async confirm(last: PerpsTxPoint, head: { utime: number; seqno: number }) {
    await ledgerTransaction(this.pool, async client => { await this.held(client, last);
      await client.query('UPDATE current_perps_cursor SET read_utime=GREATEST(read_utime,$2),read_seqno=GREATEST(read_seqno,$3),tip_lt=NULL,tip_hash=NULL,frontier_lt=NULL,frontier_hash=NULL WHERE manifest_hash=$1',
        [this.manifestHash, head.utime, head.seqno]); });
  }
  /** Where a catch-up has got to, with nothing applied. */
  async progress(last: PerpsTxPoint, tip: PerpsTxPoint, frontier: PerpsTxPoint | null) {
    await ledgerTransaction(this.pool, async client => { await this.held(client, last);
      await client.query('UPDATE current_perps_cursor SET tip_lt=$2,tip_hash=$3,frontier_lt=$4,frontier_hash=$5 WHERE manifest_hash=$1',
        [this.manifestHash, tip.lt, tip.hash, frontier?.lt ?? null, frontier?.hash ?? null]); });
  }
  /** The orders the engine held after `last`, as stored: what the next transactions are applied to. */
  async openOrders(): Promise<PerpsPendingOrder[]> {
    return (await this.pool.query('SELECT detail FROM current_perps_orders WHERE manifest_hash=$1 AND ended_at=0', [this.manifestHash])).rows.map(r => r.detail as PerpsPendingOrder);
  }
  /** Applies the engine transactions after `last` up to `next` in one database transaction: the orders they touched,
   * the events they logged, and the cursor. `end.done` clears the catch-up target; `end.head` is the head at which `next`
   * is the engine's last transaction, when it is. */
  async apply(last: PerpsTxPoint, next: PerpsTxPoint, orders: readonly PerpsPendingOrder[], events: readonly PerpsFeedRow[], end: { done: boolean; head: { utime: number; seqno: number } | null }) {
    await ledgerTransaction(this.pool, async client => {
      await this.held(client, last); await this.putOrders(client, orders);
      if (events.length) await client.query(`INSERT INTO current_perps_events(manifest_hash,lt,position,unix_time,type,owner,detail)
        SELECT $1,(d->>'lt')::numeric,(d->>'position')::integer,(d->>'unixTime')::bigint,d->>'type',d->>'owner',d->'detail' FROM jsonb_array_elements($2::jsonb) AS d
        ON CONFLICT(manifest_hash,lt,position) DO NOTHING`, [this.manifestHash, JSON.stringify(events)]);
      await client.query(`UPDATE current_perps_cursor SET last_lt=$2,last_hash=$3,read_utime=GREATEST(read_utime,$4),read_seqno=GREATEST(read_seqno,$5)
        ${end.done ? ',tip_lt=NULL,tip_hash=NULL,frontier_lt=NULL,frontier_hash=NULL' : ''} WHERE manifest_hash=$1`, [this.manifestHash, next.lt, next.hash, end.head?.utime ?? 0, end.head?.seqno ?? 0]);
    });
  }
  /** The engine's history between `last` and `next` cannot be read any more. The gap is recorded, not hidden: history
   * now starts at `fromUtime`, and every order that was open and is not in the book at the new start (`heldNonces`)
   * ended somewhere in the gap, so it is closed as unknown. */
  async restart(last: PerpsTxPoint, next: PerpsTxPoint, fromUtime: number, tip: PerpsTxPoint, heldNonces: readonly string[]) {
    await ledgerTransaction(this.pool, async client => {
      await this.held(client, last);
      await client.query(`UPDATE current_perps_orders SET ended_at=$2,detail=detail||jsonb_build_object('outcome','unknown','outcomeAt',$2::bigint,'issue','perps_tracker_gap')
        WHERE manifest_hash=$1 AND ended_at=0 AND NOT (nonce::text = ANY($3::text[]))`, [this.manifestHash, Math.max(fromUtime, 1), heldNonces]);
      await client.query('UPDATE current_perps_cursor SET from_utime=$2,last_lt=$3,last_hash=$4,tip_lt=$5,tip_hash=$6,frontier_lt=NULL,frontier_hash=NULL WHERE manifest_hash=$1',
        [this.manifestHash, fromUtime, next.lt, next.hash, tip.lt, tip.hash]);
    });
  }
  /** One owner's orders the engine still held at the cursor. */
  async ownerOpen(owner: string): Promise<PerpsPendingOrder[]> {
    return (await this.pool.query('SELECT detail FROM current_perps_orders WHERE manifest_hash=$1 AND owner=$2 AND ended_at=0 ORDER BY nonce DESC', [this.manifestHash, owner])).rows.map(r => r.detail as PerpsPendingOrder);
  }
  /** One owner's ended orders, newest request first, ended at or after `from`, below nonce `before` when given. */
  async ownerEnded(owner: string, from: number, before: string | null, limit: number): Promise<PerpsPendingOrder[]> {
    return (await this.pool.query(`SELECT detail FROM current_perps_orders WHERE manifest_hash=$1 AND owner=$2 AND ended_at>0 AND ended_at>=$3
      AND ($4::numeric IS NULL OR nonce<$4::numeric) ORDER BY nonce DESC LIMIT $5`, [this.manifestHash, owner, from, before, limit])).rows.map(r => r.detail as PerpsPendingOrder);
  }
  /** Feed rows newest first, at or after `from`, strictly before `before` when given, of one owner or type when asked.
   * `before` is a place in the engine's history, so it pages any filter. Each filter reads its own index in order. */
  async events(from: number, before: { lt: string; position: number } | null, limit: number, filter: PerpsFeedFilter = {}): Promise<PerpsFeedRow[]> {
    const params: unknown[] = [this.manifestHash, from, before?.lt ?? null, before?.position ?? 0, limit]; let where = '';
    if (filter.owner !== undefined) { params.push(filter.owner); where += ` AND owner=$${params.length}`; }
    if (filter.type !== undefined) { params.push(filter.type); where += ` AND type=$${params.length}`; }
    return (await this.pool.query(`SELECT lt::text AS lt,position,unix_time,type,owner,detail FROM current_perps_events WHERE manifest_hash=$1 AND unix_time>=$2
      AND ($3::numeric IS NULL OR (lt,position)<($3::numeric,$4::integer))${where} ORDER BY lt DESC,position DESC LIMIT $5`, params as any[]))
      .rows.map(r => ({ lt: r.lt, position: Number(r.position), unixTime: Number(r.unix_time), type: r.type, owner: r.owner, detail: r.detail }));
  }
  /** Drops ended orders and events older than the history kept. Open orders are never dropped. */
  async prune(now: number) {
    const before = now - PERPS_HISTORY_SECONDS;
    await this.pool.query('DELETE FROM current_perps_orders WHERE manifest_hash=$1 AND ended_at>0 AND ended_at<$2', [this.manifestHash, before]);
    // A listing is what names a listed market's token for as long as the market lives, so listings are kept.
    await this.pool.query("DELETE FROM current_perps_events WHERE manifest_hash=$1 AND unix_time<$2 AND type<>'listed'", [this.manifestHash, before]);
  }
  /** The newest listing of every market id, whatever its age: one row per id, so an id's earlier listings and other
   * ids' listings can never push a live market's out. */
  async listings(): Promise<{ marketId: number; pool: string; xMaster: string; xDecimals: number }[]> {
    return (await this.pool.query(`SELECT DISTINCT ON ((detail->>'marketId')::bigint) detail FROM current_perps_events WHERE manifest_hash=$1 AND type='listed'
      ORDER BY (detail->>'marketId')::bigint, lt DESC, position DESC`, [this.manifestHash])).rows.map(r => r.detail);
  }
}
export type PerpsReadStore = Pick<PostgresPerpsStore, 'cursor' | 'ownerOpen' | 'ownerEnded' | 'events' | 'listings'>;

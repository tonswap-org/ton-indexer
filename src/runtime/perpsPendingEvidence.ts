import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { currentPerpsBindingFromManifest, readBoundCurrentPerpsEngine } from '../ledger/currentPerpsProof';
import { PERPS_FILL, PERPS_LADDER_BPS, PERPS_MARKETS, perpsMarketTarget, perpsPendingOrders, perpsSideOi } from '../ledger/perpsEngine';
import { perpsPendingHorizon, perpsPendingOrderOf, perpsPendingStatus, type PerpsPendingOrder } from '../ledger/perpsPendingOrders';
import { activeOrderAccount, orderShard } from '../orders/evidence';
import { boundaryHash, createPhysicalEvidenceReader, type PhysicalEvidenceStore, type PhysicalGap } from './physicalEvidence';
import { PERPS_FEED_TYPES, PERPS_HISTORY_SECONDS, type PerpsFeedFilter, type PerpsReadStore } from './perpsStore';
export type { PerpsFeedFilter } from './perpsStore';
import { ProductEvidenceError } from './productEvidence';

/** One owner's two-step orders: every order the engine's book holds now, and the ones that ended since
 * `coverage.fromUnixTime`, newest request first. They are served from the tracker's tables (perpsTracker.ts) and the
 * engine's current book; no chain history is read for a request. `status` is what the order waits for at `asOf`;
 * `endsBy` is the last second a transaction can still fill or expire it before it can only be voided (0 before it is
 * accepted). */
export type PerpsPendingOrderView = PerpsPendingOrder & { status: ReturnType<typeof perpsPendingStatus>; endsBy: number };
export type PerpsCoverage = {
  /** True only when the tracker has applied every engine transaction from `fromUnixTime` to `asOf` without a break.
   * Otherwise the orders the engine's book holds are still exact, and ended ones may be missing or not yet ended. */
  complete: boolean; gaps: PhysicalGap[];
  /** How far back the answer goes: the later of where the tracker's unbroken history starts and 90 days before `asOf`. */
  fromUnixTime: number;
  /** The chain time up to which the tracker has applied the engine's transactions (0 before it has started). */
  readUnixTime: number };
export type CurrentPerpsPending = { schema: 'tonswap-perps-pending-v1'; releaseId: string; manifestHash: string;
  asOf: { masterchainSeqno: number; unixTime: number; blockRootHash: string }; owner: string; engine: string;
  /** The engine's fill rule in seconds: an accepted order fills at the pool's price `fillDelay` after the price it was
   * accepted on; one uncovered window moves it `retryDelay` later; from `expiry` after its fill second anyone may end
   * it; the pool's history reaches back `reach`; a reply is waited for `replyTtl`. */
  rules: { fillDelay: number; retryDelay: number; grace: number; expiry: number; reach: number; replyTtl: number };
  coverage: PerpsCoverage;
  orders: PerpsPendingOrderView[];
  /** Set when older ended orders remain: pass it as `cursor` for the next page. A page asked for with a cursor holds
   * ended orders only. */
  nextCursor: string | null };

const unavailable = () => new ProductEvidenceError(503, 'upstream_unavailable');
const invalid = () => new ProductEvidenceError(400, 'bad_request');
type Identity = Pick<CurrentPerpsPending, 'releaseId' | 'manifestHash' | 'asOf' | 'engine'>;
export const PERPS_PAGE = Object.freeze({ orders: 50, events: 100, max: 200 });
export type PerpsPageRequest = { limit?: number; cursor?: string };
const pageLimit = (page: PerpsPageRequest, standard: number) => {
  const limit = page.limit ?? standard; if (!Number.isSafeInteger(limit) || limit < 1 || limit > PERPS_PAGE.max) throw invalid(); return limit;
};
/** The engine's present book at a fresh head, and how far the tracker has read. One account read; no history. */
async function readPerpsPresent(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore, perps: PerpsReadStore, signal?: AbortSignal) {
  signal?.throwIfAborted(); if (`ton:${source.network}` !== manifest.network || !manifest.contracts.PerpsEngine) throw unavailable();
  const pin = manifest.contracts.PerpsEngine, head = await source.head({ signal }); assertFreshHeadTime(head.utime);
  const account = await createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: 0 }).current(pin.address);
  let current: ReturnType<typeof readBoundCurrentPerpsEngine>, last: { lt: string; hash: string };
  try { const shard = orderShard(account.shardAccountBoc!, pin.address).shard; last = { lt: shard.lastTransactionLt.toString(), hash: boundaryHash(shard.lastTransactionHash) };
    current = readBoundCurrentPerpsEngine(activeOrderAccount(shard, pin.codeHash).data, currentPerpsBindingFromManifest(manifest)); }
  catch { throw unavailable(); }
  const cursor = await perps.cursor(); signal?.throwIfAborted();
  if (cursor && cursor.engine !== pin.address) throw unavailable();
  const read = !!cursor && cursor.last.lt === last.lt && cursor.last.hash === last.hash;
  const coverage: PerpsCoverage = { complete: read, gaps: read ? [] : [{ code: cursor ? 'perps_tracker_behind' : 'perps_tracker_not_started', account: pin.address, ...(cursor ? { lt: cursor.last.lt } : {}) }],
    fromUnixTime: cursor ? Math.max(cursor.fromUtime, head.utime - PERPS_HISTORY_SECONDS) : head.utime, readUnixTime: read ? head.utime : cursor?.readUtime ?? 0 };
  const identity: Identity = { releaseId: manifest.releaseId, manifestHash: manifest.manifestHash, asOf: { masterchainSeqno: head.seqno, unixTime: head.utime, blockRootHash: head.rootHashHex }, engine: pin.address };
  // The tables hold nothing from before the tracker's start, so only the age limit bounds a read.
  return { identity, head, current, tracked: !!cursor, coverage, keptFrom: Math.max(0, head.utime - PERPS_HISTORY_SECONDS) };
}
const nonceCursor = { write: (nonce: string) => Buffer.from(nonce).toString('base64url'),
  read: (cursor: string) => { const nonce = cursor.length <= 40 && /^[A-Za-z0-9_-]+$/.test(cursor) ? Buffer.from(cursor, 'base64url').toString() : ''; if (!/^(0|[1-9][0-9]{0,19})$/.test(nonce)) throw invalid(); return nonce; } };
export async function collectPerpsPending(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore, perps: PerpsReadStore, owner: string,
  page: PerpsPageRequest = {}, signal?: AbortSignal): Promise<CurrentPerpsPending> {
  const limit = pageLimit(page, PERPS_PAGE.orders), before = page.cursor === undefined ? null : nonceCursor.read(page.cursor);
  const w = await readPerpsPresent(manifest, source, store, perps, signal), orders = new Map<string, PerpsPendingOrderView>();
  const view = (order: PerpsPendingOrder): PerpsPendingOrderView => ({ ...order, status: perpsPendingStatus(order, w.head.utime), endsBy: order.fillAt ? perpsPendingHorizon(order.fillAt) : 0 });
  if (before === null) {
    // The engine's book is the authority for what is open now. The tables add each order's transactions.
    const held = new Map([...perpsPendingOrders(w.current).values()].filter(p => p.owner.toRawString() === owner).map(p => [p.nonce.toString(), p]));
    const stored = new Map((w.tracked ? await perps.ownerOpen(owner) : []).map(order => [order.nonce, order]));
    for (const [nonce, p] of held) { const known = stored.get(nonce), now = perpsPendingOrderOf(p);
      orders.set(nonce, view(known ? { ...known, fillAt: now.fillAt, notionalRaw: now.notionalRaw, sentAt: now.sentAt, retried: now.retried, servedAt: now.servedAt, reservedPriceRaw: now.reservedPriceRaw } : now)); }
    // An order the tables hold open and the book no longer holds has ended in a transaction not applied yet.
    for (const [nonce, order] of stored) if (!held.has(nonce)) orders.set(nonce, { ...view(order), status: 'ended', issue: 'perps_order_end_unread' });
  }
  const ended = w.tracked ? await perps.ownerEnded(owner, w.keptFrom, before, limit + 1) : [];
  for (const order of ended.slice(0, limit)) if (!orders.has(order.nonce)) orders.set(order.nonce, view(order));
  return { schema: 'tonswap-perps-pending-v1', ...w.identity, owner,
    rules: { fillDelay: PERPS_FILL.delay, retryDelay: PERPS_FILL.retry, grace: PERPS_FILL.grace, expiry: PERPS_FILL.expiry, reach: PERPS_FILL.reach, replyTtl: PERPS_FILL.replyTtl },
    coverage: w.coverage, orders: [...orders.values()].sort((a, b) => BigInt(b.nonce) > BigInt(a.nonce) ? 1 : -1),
    nextCursor: ended.length > limit ? nonceCursor.write(ended[limit - 1].nonce) : null };
}

/** Every market the engine holds now, read from the engine and not from the release manifest: governance markets
 * (ids below 1000) and listed ones, whatever their number. `symbol` is the manifest's name for a market it knows and
 * null for any other; a listed market is identified by its pool. Amounts are T3 raw units. */
export type CurrentPerpsMarkets = { schema: 'tonswap-perps-markets-v1' } & Identity & {
  feesBps: number[]; ladderBps: number[]; marketCount: number; listedCount: number; openNotionalRaw: string; pendingNotionalRaw: string; fundRaw: string; fundTargetRaw: string;
  /** Whether anyone may list a market now (the engine holds listing terms). */
  listingOpen: boolean;
  /** Open interest plus accepted orders of all listed markets together; what the vault lost on them since the listing
   * terms were set; and the most the terms let both sum to: zero while listing is closed, when listed markets only
   * wind down. */
  listedOiRaw: string; listedNetLossRaw: string; listedOiCapRaw: string;
  markets: { marketId: number; listed: boolean; pool: string; symbol: string | null;
    /** A listed market's token as the engine logged it when the market was listed: the jetton root and its decimals.
     * Kept for as long as the tracker's tables are, not for the feed's 90 days. Null for a governance market (its
     * symbol is the release's) and for a listing the tracker has not read. The engine
     * vouches for neither: anyone can list a token and give it any name, so a reader must show it as unverified. */
    asset: { master: string; decimals: number; verified: false } | null;
    /** The level orders are admitted at now, and the highest the market's parameters allow. */
    allowedLeverageBps: number; ceilingLeverageBps: number; depthUnitRaw: string; oiCapRaw: string; maintenanceBps: number; fundingCapBps: number;
    longOpenRaw: string; shortOpenRaw: string; pendingNotionalRaw: string; orders: number; activeAt: number; fundTargetRaw: string;
    fundingRate: string; fundingValidUntil: number; failedAt: number; failure: number; liquidations: number; shortfalls: number }[] };
export async function collectPerpsMarkets(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore, perps: Pick<PerpsReadStore, 'listings'> | null = null, signal?: AbortSignal): Promise<CurrentPerpsMarkets> {
  signal?.throwIfAborted(); if (`ton:${source.network}` !== manifest.network || !manifest.contracts.PerpsEngine) throw unavailable();
  const pin = manifest.contracts.PerpsEngine, head = await source.head({ signal }); assertFreshHeadTime(head.utime);
  const account = await createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: 0 }).current(pin.address);
  let book: ReturnType<typeof readBoundCurrentPerpsEngine>['book'];
  try { book = readBoundCurrentPerpsEngine(activeOrderAccount(orderShard(account.shardAccountBoc!, pin.address).shard, pin.codeHash).data, currentPerpsBindingFromManifest(manifest)).book; }
  catch { throw unavailable(); }
  const symbols = new Map(manifest.perpsMarkets.map(m => [m.marketId, m.symbol]));
  // The newest listing of each id, when it is the pool the market trades on now.
  const assets = new Map<number, { master: string; decimals: number; verified: false }>();
  if (perps && book.listedCount) for (const d of await perps.listings()) {
    if (book.markets.get(d.marketId)?.pool.toRawString() === d.pool) assets.set(d.marketId, { master: d.xMaster, decimals: d.xDecimals, verified: false }); }
  return { schema: 'tonswap-perps-markets-v1', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash, asOf: { masterchainSeqno: head.seqno, unixTime: head.utime, blockRootHash: head.rootHashHex }, engine: pin.address,
    feesBps: [...book.fees], ladderBps: [...PERPS_LADDER_BPS], marketCount: book.marketCount, listedCount: book.listedCount, openNotionalRaw: book.openNotional.toString(), pendingNotionalRaw: book.pendingNotional.toString(),
    fundRaw: book.fund.toString(), fundTargetRaw: book.fundTarget.toString(), listingOpen: book.listing !== null, listedOiRaw: book.listedOi.toString(), listedNetLossRaw: book.listedNetLoss.toString(), listedOiCapRaw: (book.listing?.oiCap ?? 0n).toString(),
    markets: [...book.markets].sort(([a], [b]) => a - b).map(([marketId, m]) => ({ marketId, listed: marketId >= PERPS_MARKETS.listedFirst, pool: m.pool.toRawString(), symbol: symbols.get(marketId) ?? null, asset: assets.get(marketId) ?? null,
      allowedLeverageBps: PERPS_LADDER_BPS[m.risk.allowed], ceilingLeverageBps: PERPS_LADDER_BPS[m.params.ceiling], depthUnitRaw: m.params.depthUnit.toString(), oiCapRaw: m.params.oiCap.toString(),
      maintenanceBps: m.params.maintenanceBps, fundingCapBps: m.params.fundingCapBps, longOpenRaw: perpsSideOi(m.totals.long).toString(), shortOpenRaw: perpsSideOi(m.totals.short).toString(),
      pendingNotionalRaw: m.totals.pending.toString(), orders: m.totals.orders, activeAt: m.totals.activeAt, fundTargetRaw: perpsMarketTarget(m.totals, m.params).toString(),
      fundingRate: m.funding.rate.toString(), fundingValidUntil: Number(m.funding.validUntil), failedAt: m.risk.failedAt, failure: m.risk.failure, liquidations: m.risk.liquidations, shortfalls: m.risk.shortfalls })) };
}

type FeedTx = { lt: string; hash: string; unixTime: number };
/** What the engine logged that is not one owner's trade: liquidations (PXEV 6), positions wound down for their owner
 * in a market that stopped pricing (a close, 5, that answered a PLIQ), insurance-fund deposits (12),
 * controller changes and liveness failures (13), listings (14) and reclaims (15), newest first, from the tracker's
 * table. An engine event that does not decode is listed in `undecoded`, never dropped. */
export type CurrentPerpsEvents = { schema: 'tonswap-perps-events-v1' } & Identity & { coverage: PerpsCoverage;
  events: ({ tx: FeedTx; marketId: number; owner: string; queryId: string } & (
    | { type: 'liquidation'; sizeRaw: string; priceRaw: string; penaltyRaw: string; rewardRaw: string; fundPaidRaw: string; unpaidLossRaw: string; overshootBps: number }
    | { type: 'windDown'; priceRaw: string; feeRaw: string; lpPayoutRaw: string; unpaidLossRaw: string }
    | { type: 'fundDeposit'; amountRaw: string }
    | { type: 'controller'; reason: number; allowedLeverageBps: number; allowedBy: number; failedAt: number }
    | { type: 'listed'; pool: string; xMaster: string; xDecimals: number; feeRaw: string }
    | { type: 'reclaimed'; pool: string; activeAt: number }))[];
  /** Events that did not decode. They name no owner and no type, so a filtered answer lists none. */
  undecoded: { tx: FeedTx; bodyHash: string }[];
  /** Set when older rows remain: pass it as `cursor` for the next page. */
  nextCursor: string | null };
const feedCursor = { write: (row: { lt: string; position: number }) => Buffer.from(`${row.lt}.${row.position}`).toString('base64url'),
  read: (cursor: string) => { const m = cursor.length <= 60 && /^[A-Za-z0-9_-]+$/.test(cursor) ? /^([1-9][0-9]{0,19})\.(0|[1-9][0-9]{0,5})$/.exec(Buffer.from(cursor, 'base64url').toString()) : null;
    if (!m) throw invalid(); return { lt: m[1], position: Number(m[2]) }; } };
export async function collectPerpsEvents(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore, perps: PerpsReadStore,
  page: PerpsPageRequest & PerpsFeedFilter = {}, signal?: AbortSignal): Promise<CurrentPerpsEvents> {
  if (page.owner !== undefined && !/^0:[0-9a-f]{64}$/.test(page.owner) || page.type !== undefined && !PERPS_FEED_TYPES.includes(page.type)) throw invalid();
  const limit = pageLimit(page, PERPS_PAGE.events), before = page.cursor === undefined ? null : feedCursor.read(page.cursor);
  const w = await readPerpsPresent(manifest, source, store, perps, signal), rows = w.tracked ? await perps.events(w.keptFrom, before, limit + 1, { owner: page.owner, type: page.type }) : [];
  const events: CurrentPerpsEvents['events'] = [], undecoded: CurrentPerpsEvents['undecoded'] = [];
  for (const row of rows.slice(0, limit)) {
    if (row.detail.type === 'undecoded') undecoded.push({ tx: row.detail.tx as FeedTx, bodyHash: String(row.detail.bodyHash) });
    else events.push(row.detail as CurrentPerpsEvents['events'][number]);
  }
  return { schema: 'tonswap-perps-events-v1', ...w.identity, coverage: w.coverage, events, undecoded, nextCursor: rows.length > limit ? feedCursor.write(rows[limit - 1]) : null };
}

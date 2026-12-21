import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { currentPerpsBindingFromManifest, readBoundCurrentPerpsEngine } from '../ledger/currentPerpsProof';
import { PERPS_FILL, PERPS_LADDER_BPS, PERPS_MARKETS, perpsEngineBound, perpsMarketTarget, perpsPendingOrders, perpsSideOi } from '../ledger/perpsEngine';
import { PERPS_PENDING_WINDOW, perpsPendingHorizon, perpsPendingOrderOf, perpsPendingStatus, readPerpsEngineBoundary, trackPerpsPendingOrders,
  type PerpsEngineBoundary, type PerpsPendingOrder } from '../ledger/perpsPendingOrders';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { createPhysicalEvidenceReader, type PhysicalEvidenceStore, type PhysicalGap } from './physicalEvidence';
import { ProductEvidenceError, PRODUCT_EVIDENCE_LIMITS } from './productEvidence';

/** One owner's two-step orders: every order the engine's book holds now, and every one that ended within the window
 * the engine's history is read over. `status` is what the order waits for at `asOf`; `endsBy` is the last second a
 * transaction can still fill or expire it before it can only be voided (0 before it is accepted). */
export type PerpsPendingOrderView = PerpsPendingOrder & { status: ReturnType<typeof perpsPendingStatus>; endsBy: number };
export type CurrentPerpsPending = { schema: 'tonswap-perps-pending-v1'; releaseId: string; manifestHash: string;
  asOf: { masterchainSeqno: number; unixTime: number; blockRootHash: string }; owner: string; engine: string;
  /** The engine's fill rule in seconds: an accepted order fills at the pool's price `fillDelay` after the price it was
   * accepted on; one uncovered window moves it `retryDelay` later; from `expiry` after its fill second anyone may end
   * it; the pool's history reaches back `reach`; a reply is waited for `replyTtl`. */
  rules: { fillDelay: number; retryDelay: number; grace: number; expiry: number; reach: number; replyTtl: number };
  /** `complete`: every engine transaction from `fromUnixTime` to `asOf` was read, so every order that ended in that
   * time is listed with its outcome. Otherwise orders the book still holds are exact and ended ones may be missing. */
  coverage: { complete: boolean; gaps: PhysicalGap[]; fromUnixTime: number };
  orders: PerpsPendingOrderView[] };

const unavailable = () => new ProductEvidenceError(503, 'upstream_unavailable');
type Identity = Pick<CurrentPerpsPending, 'releaseId' | 'manifestHash' | 'asOf' | 'engine'>;
/** The engine at a fresh head and its own transactions back over the window in which an order can still be open
 * (`PERPS_PENDING_WINDOW`), oldest first. The rows it reads stay in the evidence store, so the next read only fetches
 * what the engine did since. Every Perps read that is not one owner's operation is a view of this. */
async function readPerpsEngineWindow(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore, signal?: AbortSignal) {
  signal?.throwIfAborted(); if (`ton:${source.network}` !== manifest.network || !manifest.contracts.PerpsEngine) throw unavailable();
  const pin = manifest.contracts.PerpsEngine, head = await source.head({ signal }); assertFreshHeadTime(head.utime);
  const reader = createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: PRODUCT_EVIDENCE_LIMITS.newTransactions });
  const account = await reader.current(pin.address), from = head.utime - PERPS_PENDING_WINDOW;
  let binding: ReturnType<typeof currentPerpsBindingFromManifest>, current: ReturnType<typeof readBoundCurrentPerpsEngine>;
  try { binding = currentPerpsBindingFromManifest(manifest); current = readBoundCurrentPerpsEngine(activeOrderAccount(orderShard(account.shardAccountBoc!, pin.address).shard, pin.codeHash).data, binding); }
  catch { throw unavailable(); }
  // Newest first, down to the first transaction older than the window: that one's after-state is where the window starts.
  const history = await reader.history(pin.address, account, PRODUCT_EVIDENCE_LIMITS.history, row => verifyOrderTransaction(row.evidence).tx.now < from);
  const boundaries: PerpsEngineBoundary[] = []; let readable = true;
  for (const row of [...history.rows].reverse()) {
    try {
      const boundary = readPerpsEngineBoundary(row.evidence, { address: binding.perps.engine, codeHash: pin.codeHash }); if (!boundary) continue;
      if (!perpsEngineBound(boundary.after, binding.perps) || boundary.before && !perpsEngineBound(boundary.before, binding.perps)) throw unavailable();
      if (boundary.ref.unixTime >= from) boundaries.push(boundary);
    } catch { readable = false; }
  }
  assertFreshHeadTime(head.utime); signal?.throwIfAborted();
  const identity: Identity = { releaseId: manifest.releaseId, manifestHash: manifest.manifestHash, asOf: { masterchainSeqno: head.seqno, unixTime: head.utime, blockRootHash: head.rootHashHex }, engine: pin.address };
  return { identity, head, current, boundaries, coverage: { complete: history.complete && readable, gaps: [...history.gaps, ...(readable ? [] : [{ code: 'engine_boundary_unreadable', account: pin.address }])], fromUnixTime: from } };
}
export async function collectPerpsPending(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore, owner: string, signal?: AbortSignal): Promise<CurrentPerpsPending> {
  const w = await readPerpsEngineWindow(manifest, source, store, signal), orders = trackPerpsPendingOrders(w.boundaries);
  // The current book is the authority for what is open: an order the history did not reach is listed as the book has it.
  for (const p of perpsPendingOrders(w.current).values()) if (!orders.has(p.nonce.toString())) orders.set(p.nonce.toString(), perpsPendingOrderOf(p));
  const listed = [...orders.values()].filter(order => order.owner === owner).sort((a, b) => b.requestedAt - a.requestedAt || (BigInt(b.nonce) > BigInt(a.nonce) ? 1 : -1))
    .map(order => ({ ...order, status: perpsPendingStatus(order, w.head.utime), endsBy: order.fillAt ? perpsPendingHorizon(order.fillAt) : 0 }));
  return { schema: 'tonswap-perps-pending-v1', ...w.identity, owner,
    rules: { fillDelay: PERPS_FILL.delay, retryDelay: PERPS_FILL.retry, grace: PERPS_FILL.grace, expiry: PERPS_FILL.expiry, reach: PERPS_FILL.reach, replyTtl: PERPS_FILL.replyTtl },
    coverage: w.coverage, orders: listed };
}

/** Every market the engine holds now, read from the engine and not from the release manifest: governance markets
 * (ids below 1000) and listed ones, whatever their number. `symbol` is the manifest's name for a market it knows and
 * null for any other; a listed market is identified by its pool. Amounts are T3 raw units. */
export type CurrentPerpsMarkets = { schema: 'tonswap-perps-markets-v1' } & Identity & {
  feesBps: number[]; ladderBps: number[]; marketCount: number; listedCount: number; openNotionalRaw: string; pendingNotionalRaw: string; fundRaw: string; fundTargetRaw: string;
  /** Whether anyone may list a market now (the engine holds listing terms). */
  listingOpen: boolean;
  /** Open interest plus accepted orders of all listed markets together, and the most the listing terms let them hold:
   * zero while listing is closed, when listed markets only wind down. */
  listedOiRaw: string; listedOiCapRaw: string;
  markets: { marketId: number; listed: boolean; pool: string; symbol: string | null;
    /** The level orders are admitted at now, and the highest the market's parameters allow. */
    allowedLeverageBps: number; ceilingLeverageBps: number; depthUnitRaw: string; oiCapRaw: string; maintenanceBps: number; fundingCapBps: number;
    longOpenRaw: string; shortOpenRaw: string; pendingNotionalRaw: string; orders: number; activeAt: number; fundTargetRaw: string;
    fundingRate: string; fundingValidUntil: number; failedAt: number; failure: number; liquidations: number; shortfalls: number }[] };
export async function collectPerpsMarkets(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore, signal?: AbortSignal): Promise<CurrentPerpsMarkets> {
  signal?.throwIfAborted(); if (`ton:${source.network}` !== manifest.network || !manifest.contracts.PerpsEngine) throw unavailable();
  const pin = manifest.contracts.PerpsEngine, head = await source.head({ signal }); assertFreshHeadTime(head.utime);
  const account = await createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: 0 }).current(pin.address);
  let book: ReturnType<typeof readBoundCurrentPerpsEngine>['book'];
  try { book = readBoundCurrentPerpsEngine(activeOrderAccount(orderShard(account.shardAccountBoc!, pin.address).shard, pin.codeHash).data, currentPerpsBindingFromManifest(manifest)).book; }
  catch { throw unavailable(); }
  const symbols = new Map(manifest.perpsMarkets.map(m => [m.marketId, m.symbol]));
  return { schema: 'tonswap-perps-markets-v1', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash, asOf: { masterchainSeqno: head.seqno, unixTime: head.utime, blockRootHash: head.rootHashHex }, engine: pin.address,
    feesBps: [...book.fees], ladderBps: [...PERPS_LADDER_BPS], marketCount: book.marketCount, listedCount: book.listedCount, openNotionalRaw: book.openNotional.toString(), pendingNotionalRaw: book.pendingNotional.toString(),
    fundRaw: book.fund.toString(), fundTargetRaw: book.fundTarget.toString(), listingOpen: book.listing !== null, listedOiRaw: book.listedOi.toString(), listedOiCapRaw: (book.listing?.oiCap ?? 0n).toString(),
    markets: [...book.markets].sort(([a], [b]) => a - b).map(([marketId, m]) => ({ marketId, listed: marketId >= PERPS_MARKETS.listedFirst, pool: m.pool.toRawString(), symbol: symbols.get(marketId) ?? null,
      allowedLeverageBps: PERPS_LADDER_BPS[m.risk.allowed], ceilingLeverageBps: PERPS_LADDER_BPS[m.params.ceiling], depthUnitRaw: m.params.depthUnit.toString(), oiCapRaw: m.params.oiCap.toString(),
      maintenanceBps: m.params.maintenanceBps, fundingCapBps: m.params.fundingCapBps, longOpenRaw: perpsSideOi(m.totals.long).toString(), shortOpenRaw: perpsSideOi(m.totals.short).toString(),
      pendingNotionalRaw: m.totals.pending.toString(), orders: m.totals.orders, activeAt: m.totals.activeAt, fundTargetRaw: perpsMarketTarget(m.totals, m.params).toString(),
      fundingRate: m.funding.rate.toString(), fundingValidUntil: Number(m.funding.validUntil), failedAt: m.risk.failedAt, failure: m.risk.failure, liquidations: m.risk.liquidations, shortfalls: m.risk.shortfalls })) };
}

type FeedTx = { lt: string; hash: string; unixTime: number };
/** What the engine logged that is not one owner's trade: liquidations (PXEV 6), insurance-fund deposits (12),
 * controller changes and liveness failures (13), listings (14) and reclaims (15), newest first, over the window.
 * An engine event that does not decode is listed in `undecoded`, never dropped. */
export type CurrentPerpsEvents = { schema: 'tonswap-perps-events-v1' } & Identity & { coverage: CurrentPerpsPending['coverage'];
  events: ({ tx: FeedTx; marketId: number; owner: string; queryId: string } & (
    | { type: 'liquidation'; sizeRaw: string; priceRaw: string; penaltyRaw: string; rewardRaw: string; fundPaidRaw: string; unpaidLossRaw: string; overshootBps: number }
    | { type: 'fundDeposit'; amountRaw: string }
    | { type: 'controller'; reason: number; allowedLeverageBps: number; allowedBy: number; failedAt: number }
    | { type: 'listed'; pool: string; xMaster: string; xDecimals: number; feeRaw: string }
    | { type: 'reclaimed'; pool: string; activeAt: number }))[];
  undecoded: { tx: FeedTx; bodyHash: string }[] };
export async function collectPerpsEvents(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore, signal?: AbortSignal): Promise<CurrentPerpsEvents> {
  const w = await readPerpsEngineWindow(manifest, source, store, signal), events: CurrentPerpsEvents['events'] = [], undecoded: CurrentPerpsEvents['undecoded'] = [];
  for (const b of [...w.boundaries].reverse()) {
    for (const u of b.events.undecoded) undecoded.push({ tx: b.ref, bodyHash: u.bodyHash });
    for (const e of b.events.events) {
      const head = { tx: b.ref, marketId: e.marketId, owner: e.owner.toRawString(), queryId: e.queryId.toString() };
      if (e.type === 'liquidation') events.push({ ...head, type: e.type, sizeRaw: e.size.toString(), priceRaw: e.fill.toString(), penaltyRaw: e.penalty.toString(), rewardRaw: e.reward.toString(),
        fundPaidRaw: e.fundPaid.toString(), unpaidLossRaw: e.unpaidLoss.toString(), overshootBps: e.overshootBps });
      else if (e.type === 'fundDeposit') events.push({ ...head, type: e.type, amountRaw: e.amount.toString() });
      else if (e.type === 'controller') events.push({ ...head, type: e.type, reason: e.reason, allowedLeverageBps: PERPS_LADDER_BPS[e.allowed], allowedBy: e.allowedBy, failedAt: e.failedAt });
      else if (e.type === 'listed') events.push({ ...head, type: e.type, pool: e.pool.toRawString(), xMaster: e.xMaster.toRawString(), xDecimals: e.xDecimals, feeRaw: e.fee.toString() });
      else if (e.type === 'reclaimed') events.push({ ...head, type: e.type, pool: e.pool.toRawString(), activeAt: e.activeAt });
    }
  }
  return { schema: 'tonswap-perps-events-v1', ...w.identity, coverage: w.coverage, events, undecoded };
}

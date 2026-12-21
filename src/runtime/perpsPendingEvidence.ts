import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { currentPerpsBindingFromManifest, readBoundCurrentPerpsEngine } from '../ledger/currentPerpsProof';
import { PERPS_FILL, perpsEngineBound, perpsPendingOrders } from '../ledger/perpsEngine';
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
/** Reads the engine's own transactions back from a fresh head over the window in which an order can still be open
 * (`PERPS_PENDING_WINDOW`), follows every order through them, and returns the owner's. The rows it reads stay in the
 * evidence store, so the next read only fetches what the engine did since. */
export async function collectPerpsPending(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore, owner: string, signal?: AbortSignal): Promise<CurrentPerpsPending> {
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
  const orders = trackPerpsPendingOrders(boundaries);
  // The current book is the authority for what is open: an order the history did not reach is listed as the book has it.
  for (const p of perpsPendingOrders(current).values()) if (!orders.has(p.nonce.toString())) orders.set(p.nonce.toString(), perpsPendingOrderOf(p));
  const gaps = [...history.gaps, ...(readable ? [] : [{ code: 'engine_boundary_unreadable', account: pin.address }])];
  const listed = [...orders.values()].filter(order => order.owner === owner).sort((a, b) => b.requestedAt - a.requestedAt || (BigInt(b.nonce) > BigInt(a.nonce) ? 1 : -1))
    .map(order => ({ ...order, status: perpsPendingStatus(order, head.utime), endsBy: order.fillAt ? perpsPendingHorizon(order.fillAt) : 0 }));
  assertFreshHeadTime(head.utime); signal?.throwIfAborted();
  return { schema: 'tonswap-perps-pending-v1', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash,
    asOf: { masterchainSeqno: head.seqno, unixTime: head.utime, blockRootHash: head.rootHashHex }, owner, engine: pin.address,
    rules: { fillDelay: PERPS_FILL.delay, retryDelay: PERPS_FILL.retry, grace: PERPS_FILL.grace, expiry: PERPS_FILL.expiry, reach: PERPS_FILL.reach, replyTtl: PERPS_FILL.replyTtl },
    coverage: { complete: history.complete && readable, gaps, fromUnixTime: from }, orders: listed };
}

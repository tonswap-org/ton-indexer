/* The Perps tracker: one background reader that follows the engine's own transactions, once and in order, and keeps
 * every two-step order and every engine event in PostgreSQL (perpsStore.ts).
 *
 * It runs beside the orders runtime with its own cursor. The durable ledger is no source for it: that ledger archives
 * the transactions of an owner's own graph when the owner is watched, not every transaction of the engine, and it
 * runs behind the head by design, while an order here fills 302 s after it is accepted.
 *
 * Nothing is skipped. The cursor names the last engine transaction applied; a step walks back from the engine's
 * current state to that transaction, each row joined to the next by the account's own previous-transaction link and
 * by its state, and only then applies the rows forward, a page per database transaction. The walk is resumable: what
 * it has fetched stays in the evidence store, and the cursor row remembers how far back it got. After a restart or
 * downtime it catches up from where the cursor is. If the engine's history between the cursor and the present can no
 * longer be read at all, and that part is older than any order can still be open, the gap is recorded: the history
 * restarts after it and `fromUtime` says so. */
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainSource } from '../data/dataSource';
import { currentPerpsBindingFromManifest, readBoundCurrentPerpsEngine } from '../ledger/currentPerpsProof';
import { PERPS_EVENT, PERPS_LADDER_BPS, perpsEngineBound, perpsPendingOrders } from '../ledger/perpsEngine';
import { PERPS_PENDING_WINDOW, perpsPendingOrderOf, readPerpsEngineBoundary, trackPerpsPendingOrders, type PerpsEngineBoundary } from '../ledger/perpsPendingOrders';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { boundaryHash, createPhysicalEvidenceReader, type PhysicalBoundary, type PhysicalEvidenceStore } from './physicalEvidence';
import type { PerpsFeedRow, PerpsTxPoint, PostgresPerpsStore } from './perpsStore';

/** What one engine transaction adds to the feed: every event that is not an owner's trade, a position closed for its
 * owner because its market died, and every event that did not decode, in the order the transaction logged them. */
export function perpsFeedRows(b: PerpsEngineBoundary): PerpsFeedRow[] {
  const rows: PerpsFeedRow[] = [], add = (detail: Record<string, unknown> & { type: PerpsFeedRow['type']; owner?: string }) =>
    rows.push({ lt: b.ref.lt, position: rows.length, unixTime: b.ref.unixTime, type: detail.type, owner: detail.owner ?? null, detail: { tx: b.ref, ...detail } });
  for (const e of b.events.events) {
    const head = { marketId: e.marketId, owner: e.owner.toRawString(), queryId: e.queryId.toString() };
    if (e.type === 'liquidation') add({ ...head, type: e.type, sizeRaw: e.size.toString(), priceRaw: e.fill.toString(), penaltyRaw: e.penalty.toString(), rewardRaw: e.reward.toString(),
      fundPaidRaw: e.fundPaid.toString(), unpaidLossRaw: e.unpaidLoss.toString(), overshootBps: e.overshootBps });
    else if (e.type === 'trade' && e.kind === PERPS_EVENT.close && b.liquidating) add({ ...head, type: 'windDown', priceRaw: e.fill.toString(), feeRaw: e.fee.toString(), lpPayoutRaw: e.lpPayout.toString(), unpaidLossRaw: e.unpaidLoss.toString() });
    else if (e.type === 'fundDeposit') add({ ...head, type: e.type, amountRaw: e.amount.toString() });
    else if (e.type === 'controller') add({ ...head, type: e.type, reason: e.reason, allowedLeverageBps: PERPS_LADDER_BPS[e.allowed], allowedBy: e.allowedBy, failedAt: e.failedAt });
    else if (e.type === 'listed') add({ ...head, type: e.type, pool: e.pool.toRawString(), xMaster: e.xMaster.toRawString(), xDecimals: e.xDecimals, feeRaw: e.fee.toString() });
    else if (e.type === 'reclaimed') add({ ...head, type: e.type, pool: e.pool.toRawString(), activeAt: e.activeAt });
  }
  for (const u of b.events.undecoded) add({ type: 'undecoded', bodyHash: u.bodyHash });
  return rows;
}

const same = (a: PerpsTxPoint, b: PerpsTxPoint) => a.lt === b.lt && a.hash === b.hash;
const pointOf = (row: PhysicalBoundary): PerpsTxPoint => { const t = verifyOrderTransaction(row.evidence); return { lt: t.tx.lt.toString(), hash: t.hash }; };
const previousOf = (row: PhysicalBoundary): PerpsTxPoint => { const t = verifyOrderTransaction(row.evidence).tx; return { lt: t.prevTransactionLt.toString(), hash: boundaryHash(t.prevTransactionHash) }; };
/** `seeded`: the first cursor was written at the engine's present state. `current`: nothing new. `advanced`: read up
 * to the engine's last transaction. `catching-up`: more to fetch or apply; step again. `waiting`: a transaction inside
 * the open-order window could not be read from the chain yet; nothing was skipped. */
export type PerpsTrackerStep = 'seeded' | 'current' | 'advanced' | 'catching-up' | 'waiting';
export const PERPS_TRACKER_LIMITS = Object.freeze({ newTransactions: 64, walk: 256, page: 64, pages: 8 });
export async function stepPerpsTracker(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore, perps: PostgresPerpsStore,
  options: { signal?: AbortSignal; newTransactions?: number; walk?: number; pages?: number } = {}): Promise<PerpsTrackerStep> {
  const signal = options.signal, pin = manifest.contracts.PerpsEngine; signal?.throwIfAborted();
  if (`ton:${source.network}` !== manifest.network || !pin) throw Error('The release has no Perps engine on this network');
  const head = await source.head({ signal }), reader = createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: options.newTransactions ?? PERPS_TRACKER_LIMITS.newTransactions });
  const account = await reader.current(pin.address), shard = orderShard(account.shardAccountBoc!, pin.address).shard;
  const binding = currentPerpsBindingFromManifest(manifest), engine = { address: binding.perps.engine, codeHash: pin.codeHash };
  const book = (data: Parameters<typeof readBoundCurrentPerpsEngine>[0]) => [...perpsPendingOrders(readBoundCurrentPerpsEngine(data, binding)).values()];
  const present = book(activeOrderAccount(shard, pin.codeHash).data), now: PerpsTxPoint = { lt: shard.lastTransactionLt.toString(), hash: boundaryHash(shard.lastTransactionHash) };
  let cursor = await perps.cursor();
  if (!cursor) {
    // The history of a release starts where its tracker first runs: the book as it is, and every transaction after.
    await perps.seed({ engine: pin.address, fromUtime: head.utime, last: now, readUtime: head.utime, readSeqno: head.seqno }, present.map(perpsPendingOrderOf));
    return 'seeded';
  }
  if (cursor.engine !== pin.address) throw Error('The Perps tracker cursor names another engine');
  if (same(cursor.last, now)) { await perps.confirm(cursor.last, head); return 'current'; }
  if (BigInt(now.lt) <= BigInt(cursor.last.lt)) throw Error('The chain source is behind the Perps tracker');
  const tip = cursor.tip ?? now; let last = cursor.last;
  if (!cursor.tip || cursor.frontier) {
    // Walk back from the target (or from where the last step stopped) until a row's predecessor is the cursor.
    let oldest: PhysicalBoundary | null = null, from: { shardAccountBoc: string } = account as { shardAccountBoc: string }, beforeSeqno = head.seqno, lost = false;
    if (cursor.tip && cursor.frontier) { oldest = await reader.exact(pin.address, cursor.frontier.lt, cursor.frontier.hash); from = { shardAccountBoc: oldest.evidence.beforeShardAccountBoc }; beforeSeqno = oldest.seqno; }
    const reaches = (row: PhysicalBoundary) => BigInt(previousOf(row).lt) <= BigInt(last.lt);
    if (!oldest || !reaches(oldest)) {
      const walk = await reader.history(pin.address, from as never, options.walk ?? PERPS_TRACKER_LIMITS.walk, reaches, beforeSeqno);
      oldest = walk.rows.at(-1) ?? oldest; lost = walk.gaps.some(gap => gap.code === 'archive_evidence_unavailable');
    }
    if (oldest && reaches(oldest)) {
      if (!same(previousOf(oldest), last)) throw Error('The engine history does not continue from the Perps tracker cursor');
      await perps.progress(last, tip, null);
    } else {
      if (oldest) await perps.progress(last, tip, pointOf(oldest));
      const reached = oldest && verifyOrderTransaction(oldest.evidence);
      // Unreadable, and older than any order can still be open: restart after it, on the record.
      if (!lost || !reached || !oldest || reached.tx.now >= head.utime - PERPS_PENDING_WINDOW) return lost ? 'waiting' : 'catching-up';
      const held = reached.before.account?.storage.state.type === 'active' ? book(activeOrderAccount(reached.before, pin.codeHash).data).map(p => p.nonce.toString()) : [];
      await perps.restart(last, previousOf(oldest), reached.tx.now, tip, held); last = previousOf(oldest);
    }
  }
  // Apply forward from the cursor to the target, each row linked to the one before it.
  for (let page = 0; page < (options.pages ?? PERPS_TRACKER_LIMITS.pages); page++) {
    signal?.throwIfAborted();
    const rows = (await reader.retainedAfter(pin.address, last.lt, last.hash, PERPS_TRACKER_LIMITS.page)).filter(row => BigInt(pointOf(row).lt) <= BigInt(tip.lt));
    if (!rows.length) throw Error('Engine transactions between the Perps tracker cursor and its target are not retained');
    const boundaries: PerpsEngineBoundary[] = []; let at = last;
    for (const row of rows) {
      if (!same(previousOf(row), at)) throw Error('Retained engine transactions do not link');
      at = pointOf(row);
      // A transaction that does not decode stops the tracker here; it is never passed over.
      const boundary = readPerpsEngineBoundary(row.evidence, engine); if (!boundary) continue;
      if (!perpsEngineBound(boundary.after, binding.perps) || boundary.before && !perpsEngineBound(boundary.before, binding.perps)) throw Error('An engine transaction is not bound to the release');
      boundaries.push(boundary);
    }
    const orders = trackPerpsPendingOrders(boundaries, new Map((await perps.openOrders()).map(order => [order.nonce, order])));
    const done = same(at, tip);
    await perps.apply(last, at, [...orders.values()], boundaries.flatMap(perpsFeedRows), { done, head: done && same(tip, now) ? head : null });
    last = at; if (done) return same(tip, now) ? 'advanced' : 'catching-up';
  }
  return 'catching-up';
}

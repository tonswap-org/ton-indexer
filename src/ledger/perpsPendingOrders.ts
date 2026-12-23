/* Two-step Perps orders, followed through the engine's own transactions.
 *
 * An open or increase is a pending order from the owner's request until the engine drops it: committed, refused,
 * voided or expired. Anyone can cause each step, so the owner's message graph does not hold them. Every successful
 * engine transaction is read here by its two account boundaries: the pending book before and after it, compared by
 * position key and nonce, and the PXEV events it logged. Nothing is inferred from message opcodes. */
import type { Cell } from '@ton/core';
import { activeOrderAccount, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { decodeOracleResult, decodePerpsEcho, PERPS_EVENT, PERPS_FILL, PERPS_LADDER_BPS, PERPS_REASON, perpsPendingOrders, readPerpsEngineState, readPerpsEvents,
  type PerpsEngineState, type PerpsPending, type PerpsTradeEvent } from './perpsEngine';

type TxRef = { lt: string; hash: string; unixTime: number };
/** One order, from its request to its end. Times are unix seconds, 0 while not reached. `fillAt` is the second whose
 * pool price fills the order; a first uncovered window moves it once, 300 s later (`retried`). `outcome` is null while
 * the engine holds the order. `refundAmountRaw` is what a refusal returned: the deposit, less the fee of the order's
 * level when an accepted order was voided. */
export type PerpsPendingOrder = {
  owner: string; marketId: number; queryId: string; nonce: string; kind: 'open' | 'increase';
  requestedAt: number; requestTx: TxRef | null;
  depositRaw: string; sizeRaw: string; limitRaw: string; leverageBps: number; deadline: number; generation: string;
  fillAt: number; acceptedTx: TxRef | null; notionalRaw: string;
  sentAt: number; sentTx: TxRef | null; retried: boolean;
  servedAt: number; reservedPriceRaw: string | null; reservedTx: TxRef | null;
  outcome: null | 'committed' | 'refunded' | 'voided' | 'expired' | 'unknown'; outcomeTx: TxRef | null; outcomeAt: number;
  refundAmountRaw: string | null; eventKind: number | null; reason: number | null;
  /** Evidence that exists and cannot be read, such as an engine event that does not decode. */
  issue?: string;
};
const terms = (p: PerpsPending) => ({
  owner: p.owner.toRawString(), marketId: p.marketId, queryId: p.queryId.toString(), nonce: p.nonce.toString(), kind: p.kind === 1 ? 'open' as const : 'increase' as const,
  requestedAt: p.requestedAt, depositRaw: p.deposit.toString(), sizeRaw: p.terms.size.toString(), limitRaw: p.terms.limit.toString(),
  leverageBps: PERPS_LADDER_BPS[p.terms.level] as number, deadline: p.terms.deadline, generation: p.terms.gen.toString(),
});
const progress = (p: PerpsPending) => ({ fillAt: p.fillAt, notionalRaw: p.notional.toString(), sentAt: p.sentAt, retried: p.retried,
  servedAt: p.reservation ? Number(p.reservation.servedAt) : 0, reservedPriceRaw: p.reservation ? p.reservation.price.toString() : null });
/** An order as the engine's book holds it, before any of its transactions is known. */
export const perpsPendingOrderOf = (p: PerpsPending): PerpsPendingOrder => ({ ...terms(p), requestTx: null, ...progress(p), acceptedTx: null, sentTx: null, reservedTx: null,
  outcome: null, outcomeTx: null, outcomeAt: 0, refundAmountRaw: null, eventKind: null, reason: null });

/** `liquidating`: the transaction took the pool's reply to a PLIQ. A position it closed with a trade event was wound
 * down: its market had shown no price for seven days, and anyone may settle it for its owner at the last one. */
export type PerpsEngineBoundary = { lt: bigint; ref: TxRef; before: PerpsEngineState | null; after: PerpsEngineState; events: ReturnType<typeof readPerpsEvents>; liquidating: boolean };
const repliesToLiquidation = (body: Cell | undefined) => { try { return !!body && decodePerpsEcho(decodeOracleResult(body).echo).kind === 'liquidate'; } catch { return false; } };
/** One successful engine transaction as its two decoded boundaries and its events; null for any other transaction. */
export function readPerpsEngineBoundary(row: OrderTransactionEvidence, engine: { address: { toRawString(): string; equals(other: unknown): boolean }; codeHash: string }): PerpsEngineBoundary | null {
  if (row.account !== engine.address.toRawString()) return null;
  const t = verifyOrderTransaction(row); if (!t.succeeded || t.after.account?.storage.state.type !== 'active') return null;
  const state = (shard: typeof t.after) => readPerpsEngineState(activeOrderAccount(shard, engine.codeHash).data);
  return { lt: t.tx.lt, ref: { lt: t.tx.lt.toString(), hash: t.hash, unixTime: t.tx.now }, before: t.before.account?.storage.state.type === 'active' ? state(t.before) : null, after: state(t.after),
    events: readPerpsEvents(t.tx.outMessages.values(), engine.address as never), liquidating: repliesToLiquidation(t.tx.inMessage?.body) };
}
/** Applies engine transactions, oldest first, to the orders seen so far (by nonce). The first boundary's before-state
 * seeds the orders that were already pending: they have no `requestTx`. Boundaries need not be contiguous: each one is
 * compared with itself only, and an order whose end fell in a gap stays as it was last seen. */
export function trackPerpsPendingOrders(boundaries: readonly PerpsEngineBoundary[], orders = new Map<string, PerpsPendingOrder>()) {
  let previous = -1n;
  for (const b of boundaries) {
    if (b.lt <= previous) throw Error('Perps engine boundaries out of order'); previous = b.lt;
    const before = b.before ? perpsPendingOrders(b.before) : new Map<bigint, PerpsPending>(), after = perpsPendingOrders(b.after);
    for (const p of before.values()) if (!orders.has(p.nonce.toString())) orders.set(p.nonce.toString(), perpsPendingOrderOf(p));
    // Created, or moved on: accepted for a fill second, completion sent, moved one window later, reserved.
    for (const [key, p] of after) {
      const id = p.nonce.toString(), held = before.get(key), row = orders.get(id) ?? perpsPendingOrderOf(p);
      if (!held || held.nonce !== p.nonce) row.requestTx = b.ref;
      else {
        if (held.fillAt === 0 && p.fillAt !== 0) row.acceptedTx = b.ref;
        if (p.sentAt !== 0 && p.sentAt !== held.sentAt) row.sentTx = b.ref;
        if (!held.reservation && p.reservation) row.reservedTx = b.ref;
      }
      Object.assign(row, progress(p)); orders.set(id, row);
    }
    // Removed: the same transaction logs the order's one event, the open or increase it committed or its refusal.
    for (const [key, p] of before) {
      if (after.get(key)?.nonce === p.nonce) continue;
      const row = orders.get(p.nonce.toString())!, logged = b.events.events.filter((e): e is PerpsTradeEvent => e.type === 'trade' && e.marketId === p.marketId && e.queryId === p.queryId
        && e.owner.equals(p.owner) && ([PERPS_EVENT.open, PERPS_EVENT.increase, PERPS_EVENT.refusal] as number[]).includes(e.kind));
      row.outcomeTx = b.ref; row.outcomeAt = b.ref.unixTime;
      if (logged.length !== 1) { row.outcome = 'unknown'; row.issue = b.events.undecoded.length ? 'perps_event_undecoded:' + b.events.undecoded[0].bodyHash : 'perps_order_event_missing'; continue; }
      const e = logged[0]; row.eventKind = e.kind; row.reason = e.kind === PERPS_EVENT.refusal ? e.reason : null;
      if (e.kind !== PERPS_EVENT.refusal) { row.outcome = 'committed'; row.refundAmountRaw = '0'; continue; }
      row.outcome = e.reason === PERPS_REASON.void ? 'voided' : e.reason === PERPS_REASON.stale ? 'expired' : 'refunded';
      row.refundAmountRaw = (p.deposit - e.fee).toString();
    }
  }
  return orders;
}
/** What an order waits for at `now`, by the engine's own time rule (px_due). */
export function perpsPendingStatus(order: PerpsPendingOrder, now: number) {
  if (order.outcome) return 'ended' as const;
  if (order.servedAt !== 0) return now > order.servedAt + PERPS_FILL.replyTtl ? 'expirable' as const : 'reserved' as const;
  if (order.fillAt === 0) return now >= order.requestedAt + PERPS_FILL.replyTtl ? 'expirable' as const : 'requested' as const;
  if (order.sentAt !== 0) return now > order.sentAt + PERPS_FILL.replyTtl ? 'expirable' as const : 'sent' as const;
  if (now < order.fillAt) return 'accepted' as const;
  return now > order.fillAt + PERPS_FILL.reach ? 'voidable' as const : 'due' as const;
}
/** The last second an engine transaction can still matter to an order with this fill second: anyone may expire it
 * from fillAt + expiry, and the pool's history reaches back `reach` seconds, after which it can only be voided. */
export const perpsPendingHorizon = (fillAt: number) => fillAt + PERPS_FILL.expiry + PERPS_FILL.reach;
/** How far back the engine's history can hold an order that is not ended for certain: the acceptance delay, one
 * retry, and the horizon after the fill second. */
export const PERPS_PENDING_WINDOW = PERPS_FILL.delay + PERPS_FILL.retry + PERPS_FILL.expiry + PERPS_FILL.reach;

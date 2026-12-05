import { Address, Cell, type Slice } from '@ton/core';
import type { RawMessage } from '../data/dataSource';
import { decodeSwapEvent, SwapReason, SwapStatus } from '../ledger/currentDlmmState';

const OP_JETTON_NOTIFY = 0x7362d09c;

/** One swap a DLMM pool executed, as the pool itself logged it. Side 0 pays T3
 * into the pool and side 1 pays the pool's other token. Amounts are atomic units:
 * amountInRaw is the whole credited input (fees included), amountOutRaw is what
 * the pool paid out. */
export type DlmmPoolTrade = {
  queryId: string;
  origin: string;
  inSide: 0 | 1;
  amountInRaw: string;
  amountOutRaw: string;
  grossFeeT3Raw: string;
  protocolFeeT3Raw: string;
};
/** The account-history fields the reader needs; IndexedTx and RawTransaction both have them. */
export type DlmmPoolTransaction = { success: boolean; inMessage?: RawMessage; outMessages: RawMessage[] };

const cell = (body?: string) => {
  if (!body) return null;
  const cells = Cell.fromBoc(Buffer.from(body, 'base64'));
  return cells.length === 1 && !cells[0].isExotic ? cells[0] : null;
};
const same = (a: string | undefined, b: Address) => {
  try { return !!a && Address.parse(a).equals(b); } catch { return false; }
};
function notification(body: Cell) {
  const s: Slice = body.beginParse();
  if (s.remainingBits < 32 || s.loadUint(32) !== OP_JETTON_NOTIFY) return null;
  const queryId = s.loadUintBig(64), amount = s.loadCoins();
  s.loadAddress();
  // Either<Cell, ^Cell>. The forward payload is the pool's business; the event is the trade.
  if (s.loadBit()) { s.loadRef(); s.endParse(); }
  return { queryId, amount };
}

/** Read the trade in one successful pool transaction from the pool's account
 * history. The pool executes a swap it accepted in a TEP-74 notification (an
 * ordinary SWP3 request, a BuybackExecutor BBSW request, a SwapCoordinator hop or
 * a pool-to-pool route continuation) and logs the result in one SWE3 external
 * message for that query and input. Only an EXECUTED event with a positive output
 * is a trade: refunds, owed inputs and failed transactions are not, and a
 * requested minimum never enters a trade. */
export function readDlmmPoolTrade(pool: string, tx: DlmmPoolTransaction): DlmmPoolTrade | null {
  try {
    if (!tx.success) return null;
    const account = Address.parse(pool), input = tx.inMessage;
    if (!input || input.bounced || !input.source || !same(input.destination, account)) return null;
    const body = cell(input.body), notice = body && notification(body);
    if (!notice || notice.amount <= 0n) return null;
    const events = tx.outMessages.flatMap(message => {
      // External-out messages carry the pool as source and have no destination.
      if (message.destination || !same(message.source, account)) return [];
      const log = cell(message.body), event = log && decodeSwapEvent(log);
      return event && event.queryId === notice.queryId && event.amountIn === notice.amount ? [event] : [];
    });
    if (events.length !== 1) return null;
    const event = events[0];
    if (event.status !== SwapStatus.EXECUTED || event.reason !== SwapReason.NONE || event.amountOut <= 0n
      || event.grossFeeT3 < event.protocolFeeT3) return null;
    return {
      queryId: event.queryId.toString(),
      origin: event.origin.toRawString(),
      inSide: event.inSide === 0 ? 0 : 1,
      amountInRaw: event.amountIn.toString(),
      amountOutRaw: event.amountOut.toString(),
      grossFeeT3Raw: event.grossFeeT3.toString(),
      protocolFeeT3Raw: event.protocolFeeT3.toString(),
    };
  } catch {
    return null;
  }
}

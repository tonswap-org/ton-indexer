import { OPCODES, OpcodeSets } from './opcodes';
import { IndexedTx, MessageSummary, SwapExecutionType, TxAction, TxKind, UiDetail, UiTx } from '../models';
import { Address, beginCell, Cell, Slice } from '@ton/core';
import { RawTransaction } from '../data/dataSource';
import { decodeNativeLiqAdd, decodeNativeLiqRemove, decodeSwap as decodeSpotSwap } from '../ledger/currentDlmmState';

const buildTxType = (kind: TxKind): string => {
  switch (kind) {
    case 'swap':
      return 'Swap';
    case 'lp_deposit':
      return 'LP Deposit';
    case 'lp_withdraw':
      return 'LP Withdraw';
    case 'transfer':
      return 'Transfer';
    case 'contract_call':
      return 'Contract Call';
    default:
      return 'Unknown';
  }
};

const opMatches = (message: MessageSummary | undefined, set: Set<number>) => {
  if (!message?.op) return false;
  return set.has(message.op);
};

const pickPool = (message?: MessageSummary): string | undefined => {
  return message?.destination ?? message?.source;
};

const toFriendlyAddress = (addr?: unknown): string | undefined => {
  if (!addr || !Address.isAddress(addr)) return undefined;
  return addr.toString({ urlSafe: true, bounceable: true });
};

const addressesEqual = (left?: string, right?: string): boolean => {
  if (!left || !right) return false;
  try {
    return Address.parse(left).equals(Address.parse(right));
  } catch {
    return left === right;
  }
};

const V5_AUTH_SIGNED_EXTERNAL = 0x7369676e;

function isV5ExternalRequest(address: string, input?: MessageSummary): boolean {
  return input?.op === V5_AUTH_SIGNED_EXTERNAL &&
    input.source === undefined && input.value === undefined && addressesEqual(input.destination, address);
}

function isNativePaymentOutput(address: string, msg: MessageSummary): boolean {
  return !msg.op && !msg.bounced && msg.value !== undefined && !!msg.destination && addressesEqual(msg.source, address);
}

function isV5NativePayment(address: string, input: MessageSummary | undefined, outputs: MessageSummary[]): boolean {
  return isV5ExternalRequest(address, input) && outputs.length > 0 && outputs.every(msg => isNativePaymentOutput(address, msg));
}

/** forward_payload:(Either Cell ^Cell). The right branch is one reference and nothing after it, as both the vendor
 * jetton v2.1 wallet (checkIsCorrectTlbEither) and the T3 wallet require; the left branch is the rest of the body. */
const loadForwardPayload = (slice: Slice): Cell => {
  if (slice.loadBit()) {
    const payload = slice.loadRef();
    slice.endParse();
    return payload;
  }
  return beginCell().storeSlice(slice).endCell();
};

const forwardOpOf = (payload: Cell): number | undefined => {
  if (payload.isExotic) return undefined;
  const slice = payload.beginParse();
  return slice.remainingBits >= 32 ? slice.preloadUint(32) : undefined;
};

export type DecodedJettonTransfer = {
  queryId: bigint;
  amount: string;
  destination: string;
  responseDestination?: string;
  customPayload?: Cell;
  forwardTonAmount: string;
  forwardOp?: number;
  forwardPayload: Cell;
};

/** TEP-74 transfer#0f8a7ea5 query_id:uint64 amount:Coins destination:MsgAddress response_destination:MsgAddress
 * custom_payload:(Maybe ^Cell) forward_ton_amount:Coins forward_payload:(Either Cell ^Cell): the owner's request to
 * its vendor jetton v2.1 wallet (AskToTransfer) or T3 wallet. A body the wallets would not accept is not decoded. */
export const decodeJettonTransfer = (body?: string): DecodedJettonTransfer | null => {
  if (!body) return null;
  try {
    const slice = Cell.fromBase64(body).beginParse();
    if (slice.loadUint(32) !== OPCODES.JETTON_TRANSFER) return null;
    const queryId = slice.loadUintBig(64);
    const amount = slice.loadCoins();
    const destination = slice.loadAddress();
    const responseDestination = slice.loadMaybeAddress();
    const customPayload = slice.loadMaybeRef() ?? undefined;
    const forwardTonAmount = slice.loadCoins();
    const forwardPayload = loadForwardPayload(slice);
    return {
      queryId,
      amount: amount.toString(),
      destination: toFriendlyAddress(destination)!,
      responseDestination: toFriendlyAddress(responseDestination),
      customPayload,
      forwardTonAmount: forwardTonAmount.toString(),
      forwardOp: forwardOpOf(forwardPayload),
      forwardPayload,
    };
  } catch {
    return null;
  }
};

export type DecodedJettonNotification = {
  queryId: bigint;
  amount: string;
  sender?: string;
  forwardOp?: number;
  forwardPayload: Cell;
};

/** TEP-74 transfer_notification#7362d09c query_id:uint64 amount:Coins sender:MsgAddress
 * forward_payload:(Either Cell ^Cell), as the vendor jetton v2.1 wallet (TransferNotificationForRecipient) and the
 * T3 wallet write it. It has no forward TON amount: the forwarded TON is the notification's message value. The
 * sender is addr_none for a v2.1 mint. */
export const decodeJettonNotification = (body?: string): DecodedJettonNotification | null => {
  if (!body) return null;
  try {
    const slice = Cell.fromBase64(body).beginParse();
    if (slice.loadUint(32) !== OPCODES.JETTON_TRANSFER_NOTIFICATION) return null;
    const queryId = slice.loadUintBig(64);
    const amount = slice.loadCoins();
    const sender = slice.loadMaybeAddress();
    const forwardPayload = loadForwardPayload(slice);
    return {
      queryId,
      amount: amount.toString(),
      sender: toFriendlyAddress(sender),
      forwardOp: forwardOpOf(forwardPayload),
      forwardPayload,
    };
  } catch {
    return null;
  }
};

type SwapExecutionHint = {
  executionType: SwapExecutionType;
  twapSlice?: number;
  twapTotal?: number;
  payTokenSymbol?: string;
  receiveTokenSymbol?: string;
  querySequence?: number;
  queryNonce?: number;
};

// The web's swap transfer query id (tonswap_web services/spotSwapSubmission.ts): magic 0xd2, mode, TWAP step and
// total (bits 44-53, which the web leaves zero), the two token codes, a sequence and a nonce. The pool's notification
// carries the same query id. Other query ids carry no hint: the swap then names no tokens.
const SWAP_EXECUTION_QUERY_MAGIC = 0xd2n;
const SWAP_EXECUTION_MODE_MARKET = 0;
const SWAP_EXECUTION_MODE_LIMIT = 1;
const SWAP_EXECUTION_MODE_TWAP = 2;
const SWAP_EXECUTION_MAX_STEP = 31;
const SWAP_QUERY_TOKEN_SYMBOL_BY_CODE: Record<number, string> = {
  1: 'GRAM',
  2: 'T3',
  3: 'USDT',
  4: 'USDC',
  5: 'KUSD',
  6: 'TS',
};

const mapExecutionMode = (
  mode: number,
  twapSlice?: number,
  twapTotal?: number
): SwapExecutionHint => {
  if (mode === SWAP_EXECUTION_MODE_LIMIT) {
    return { executionType: 'limit' };
  }
  if (mode === SWAP_EXECUTION_MODE_TWAP) {
    return { executionType: 'twap', twapSlice, twapTotal };
  }
  if (mode === SWAP_EXECUTION_MODE_MARKET) {
    return { executionType: 'market' };
  }
  return { executionType: 'unknown' };
};

const decodeSwapExecutionHint = (queryId: bigint): SwapExecutionHint | null => {
  if (((queryId >> 56n) & 0xffn) !== SWAP_EXECUTION_QUERY_MAGIC) return null;
  const mode = Number((queryId >> 54n) & 0x03n);
  const rawSlice = Number((queryId >> 49n) & 0x1fn);
  const rawTotal = Number((queryId >> 44n) & 0x1fn);
  const payTokenCode = Number((queryId >> 38n) & 0x3fn);
  const receiveTokenCode = Number((queryId >> 32n) & 0x3fn);
  const twapSlice = rawSlice > 0 && rawSlice <= SWAP_EXECUTION_MAX_STEP ? rawSlice : undefined;
  const twapTotal = rawTotal > 0 && rawTotal <= SWAP_EXECUTION_MAX_STEP ? rawTotal : undefined;
  return {
    ...mapExecutionMode(mode, twapSlice, twapTotal),
    payTokenSymbol: SWAP_QUERY_TOKEN_SYMBOL_BY_CODE[payTokenCode],
    receiveTokenSymbol: SWAP_QUERY_TOKEN_SYMBOL_BY_CODE[receiveTokenCode],
    querySequence: Number((queryId >> 8n) & 0xffffffn),
    queryNonce: Number(queryId & 0xffn),
  };
};

const rawToFriendly = (raw: string) => toFriendlyAddress(Address.parse(raw));

type DecodedLiquidityAdd = { owner?: string; binId: number; minLpOut: string };

/** LiqAdd (one row), or LiqSeedAdd around it, as the pool parses a deposit's forward payload. */
const decodeLiquidityAdd = (payload: Cell): DecodedLiquidityAdd | null => {
  try {
    let add = payload;
    const slice = payload.beginParse();
    if (slice.loadUint(32) === OPCODES.LIQ_SEED_ADD) {
      slice.loadAddress(); // Seed payer; the owner of the shares is in the wrapped LiqAdd.
      slice.loadBit();
      add = slice.loadRef();
      slice.endParse();
    }
    const decoded = decodeNativeLiqAdd(add);
    return { owner: rawToFriendly(decoded.owner), binId: decoded.binId, minLpOut: decoded.minShares.toString() };
  } catch {
    return null;
  }
};

type DecodedLiquidityRemove = { lpBurned?: string; binId?: number };

/** LiqRemove, the plain message an owner sends its pool. Shares of different bins are not one quantity, so a
 * two-bin removal names neither a bin nor a share count. */
const decodeLiquidityRemove = (body?: string): DecodedLiquidityRemove | null => {
  if (!body) return null;
  try {
    const { rows } = decodeNativeLiqRemove(Cell.fromBase64(body));
    return rows.length === 1 ? { lpBurned: rows[0].shares.toString(), binId: rows[0].binId } : {};
  } catch {
    return null;
  }
};

export const classifyTransaction = (
  address: string,
  tx: RawTransaction,
  opcodes: OpcodeSets
): IndexedTx => {
  const inMsg = tx.inMessage;
  const outMsgs = tx.outMessages ?? [];

  const allMsgs = [inMsg, ...outMsgs].filter((m): m is MessageSummary => Boolean(m));
  const decodedMessages = allMsgs.map(msg => ({
    msg, transfer: decodeJettonTransfer(msg.body), notice: decodeJettonNotification(msg.body),
    isJetton: opMatches(msg, opcodes.jettonTransfer) || opMatches(msg, opcodes.jettonNotify),
  }));
  const jettonTransfers = decodedMessages.flatMap(({ msg, transfer }) => transfer ? [{ msg, decoded: transfer }] : []);
  const jettonNotifies = decodedMessages.flatMap(({ msg, notice }) => notice ? [{ msg, decoded: notice }] : []);
  const hasJetton = decodedMessages.some(row => row.isJetton);

  // The forward payload names the operation: the request at the owner's account and its jetton wallet, the
  // notification at the pool and the pool's jetton wallet.
  const forwards = (set: Set<number>) => <T extends { decoded: { forwardOp?: number } }>(row: T) =>
    row.decoded.forwardOp !== undefined && set.has(row.decoded.forwardOp);
  const swapViaTransfer = jettonTransfers.find(forwards(opcodes.swap));
  const swapViaNotify = jettonNotifies.find(forwards(opcodes.swap));
  const lpDepositViaTransfer = jettonTransfers.filter(forwards(opcodes.lpDeposit));
  const lpDepositViaNotify = jettonNotifies.filter(forwards(opcodes.lpDeposit));

  let kind: TxKind = 'unknown';

  if (swapViaTransfer || swapViaNotify) {
    kind = 'swap';
  } else if (lpDepositViaTransfer.length > 0 || lpDepositViaNotify.length > 0) {
    kind = 'lp_deposit';
  } else if (opMatches(inMsg, opcodes.lpWithdraw) || outMsgs.some((m) => opMatches(m, opcodes.lpWithdraw))) {
    kind = 'lp_withdraw';
  } else if (hasJetton) {
    kind = 'transfer';
  } else if (isV5NativePayment(address, inMsg, outMsgs)) {
    kind = 'transfer';
  } else if (inMsg?.op || outMsgs.some((m) => m.op)) {
    kind = 'contract_call';
  } else if (inMsg?.value || outMsgs.some((m) => m.value)) {
    kind = 'transfer';
  }

  const actions: TxAction[] = [];
  let detail: UiDetail = { kind: 'unknown' };

  if (kind === 'swap') {
    // A request names the pool as its destination; a notification arrives at the pool from the sender's wallet.
    const viaTransfer = swapViaTransfer !== undefined;
    const { msg, decoded } = swapViaTransfer ?? swapViaNotify!;
    const swap = decodeSpotSwap(decoded.forwardPayload);
    const queryId = decoded.queryId.toString();
    const hint = decodeSwapExecutionHint(decoded.queryId);
    const minOut = swap?.minOut.toString();
    // An emitted transfer is only a requested payout. Physical recipient
    // credit and the linked settlement journal belong to the account ledger.
    actions.push({
      kind: 'swap',
      pool: viaTransfer ? swapViaTransfer.decoded.destination : pickPool(msg),
      amountIn: decoded.amount,
      minOut,
      sender: viaTransfer ? undefined : swapViaNotify!.decoded.sender,
      queryId,
      executionType: hint?.executionType,
      twapSlice: hint?.twapSlice,
      twapTotal: hint?.twapTotal,
      querySequence: hint?.querySequence,
      queryNonce: hint?.queryNonce,
    });
    detail = {
      kind: 'swap',
      payAmount: decoded.amount,
      minimumReceiveAmount: minOut,
      payToken: hint?.payTokenSymbol,
      receiveToken: hint?.receiveTokenSymbol,
      queryId,
      executionType: hint?.executionType,
      twapSlice: hint?.twapSlice,
      twapTotal: hint?.twapTotal,
      querySequence: hint?.querySequence,
      queryNonce: hint?.queryNonce,
    };
  } else if (kind === 'lp_deposit') {
    if (lpDepositViaTransfer.length > 0) {
      const amountA = lpDepositViaTransfer[0].decoded.amount;
      const amountB = lpDepositViaTransfer[1]?.decoded.amount;
      const forward = decodeLiquidityAdd(lpDepositViaTransfer[0].decoded.forwardPayload);
      actions.push({
        kind: 'lp_deposit',
        pool: lpDepositViaTransfer[0].decoded.destination,
        amountA,
        amountB,
        binId: forward?.binId,
        minLpOut: forward?.minLpOut,
        owner: forward?.owner,
      });
      detail = { kind: 'lp', amountA, amountB };
    } else {
      // A pool receives one notification per token; a two-sided deposit spans two transactions.
      const amountA = lpDepositViaNotify[0].decoded.amount;
      const forward = decodeLiquidityAdd(lpDepositViaNotify[0].decoded.forwardPayload);
      actions.push({
        kind: 'lp_deposit',
        pool: pickPool(lpDepositViaNotify[0].msg),
        amountA,
        binId: forward?.binId,
        minLpOut: forward?.minLpOut,
        owner: forward?.owner ?? lpDepositViaNotify[0].decoded.sender,
      });
      detail = { kind: 'lp', amountA };
    }
  } else if (kind === 'lp_withdraw') {
    const lpMsg = [inMsg, ...outMsgs].find((msg) => msg && opMatches(msg, opcodes.lpWithdraw));
    const lp = decodeLiquidityRemove(lpMsg?.body);
    actions.push({
      kind: 'lp_withdraw',
      pool: pickPool(lpMsg),
      lpBurned: lp?.lpBurned,
      binId: lp?.binId,
    });
    detail = { kind: 'lp' };
  } else if (kind === 'transfer') {
    const walletRequest = isV5ExternalRequest(address, inMsg);
    let tokenLegs = 0;
    let nativeLegs = 0;
    for (const { msg, transfer, notice, isJetton } of decodedMessages) {
      if (isJetton) {
        tokenLegs++;
        const amount = transfer?.amount ?? notice?.amount;
        if (amount === undefined) continue;
        const to = transfer?.destination ?? msg.destination;
        actions.push({
          kind: 'transfer',
          asset: { kind: 'jetton', master: 'unknown' },
          amount, from: notice?.sender ?? msg.source, to,
          source: msg === inMsg && addressesEqual(to, address) ? 'in' : 'out',
        });
      } else if (msg.value !== undefined && (!hasJetton || (walletRequest && isNativePaymentOutput(address, msg)))) {
        nativeLegs++;
        actions.push({
          kind: 'transfer', asset: { kind: 'ton' }, amount: msg.value,
          from: msg.source, to: msg.destination, source: msg === inMsg ? 'in' : 'out',
        });
      }
    }
    const only = tokenLegs + nativeLegs === 1 ? actions[0] : undefined;
    const asset = tokenLegs === 0 ? 'ton' : nativeLegs === 0 ? 'jetton' : undefined;
    detail = { kind: 'transfer', asset, amount: only?.kind === 'transfer' ? only.amount : undefined };
  } else if (kind === 'contract_call') {
    const message = inMsg?.source && inMsg.op ? inMsg : outMsgs.find((entry) => entry.op) ?? inMsg;
    detail = { kind: 'contract_call', contract: message?.destination, op: message?.op };
    actions.push(detail);
  }

  const status = tx.status ?? (tx.success ? 'success' : 'failed');
  const reason = tx.reason ?? (status === 'failed' ? 'aborted' : undefined);

  const ui: UiTx = {
    txId: `${tx.lt}:${tx.hash}`,
    utime: tx.utime,
    status,
    reason,
    txType: buildTxType(kind),
    inSource: inMsg?.source,
    inValue: inMsg?.value,
    outCount: outMsgs.length,
    detail,
    kind,
    actions,
  };

  return {
    address,
    lt: tx.lt,
    hash: tx.hash,
    prevTransactionLt: tx.prevTransactionLt,
    prevTransactionHash: tx.prevTransactionHash,
    utime: tx.utime,
    success: tx.success,
    totalFeesRaw: tx.totalFeesRaw,
    inMessage: inMsg,
    outMessages: outMsgs,
    kind,
    actions,
    ui,
  };
};

/** Refresh built-in transfer summaries when a snapshot still carries their original messages. */
export function refreshStoredTransfer(tx: IndexedTx, opcodes: OpcodeSets): void {
  const detail = tx.ui.detail;
  if (tx.actions.length > 1) return;
  const first = tx.actions[0];
  if (tx.kind === 'contract_call') {
    if (detail?.kind !== 'contract_call' || first?.kind !== 'contract_call' ||
      !isV5NativePayment(tx.address, tx.inMessage, tx.outMessages)) return;
  } else {
    if (tx.kind !== 'transfer' || detail?.kind !== 'transfer') return;
    const asset = first?.kind === 'transfer' ? first.asset : undefined;
    const native = detail.asset === 'ton' && asset?.kind === 'ton';
    const genericJetton = detail.asset === 'jetton' && ((!first && detail.amount === undefined) ||
      (asset?.kind === 'jetton' && asset.master === 'unknown' && asset.symbol === undefined &&
       asset.decimals === undefined && asset.wallet === undefined));
    if (!native && !genericJetton) return;
  }
  const current = classifyTransaction(tx.address, tx, opcodes);
  if (current.ui.detail.kind !== 'transfer') return;
  if (detail?.kind === 'transfer' && current.ui.detail.asset !== undefined && current.ui.detail.asset !== detail.asset) return;
  tx.kind = current.kind;
  tx.actions = current.actions;
  tx.ui = { ...tx.ui, kind: current.kind, actions: current.actions, txType: current.ui.txType, detail: current.ui.detail };
}

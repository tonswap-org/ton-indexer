import { OPCODES, OpcodeSets } from './opcodes';
import { AssetRef, IndexedTx, MessageSummary, SwapExecutionType, TxAction, TxKind, UiDetail, UiTx } from '../models';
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
  payTokenSymbol?: string;
  receiveTokenSymbol?: string;
  querySequence?: number;
  queryNonce?: number;
};

// The swap query ID carries the web client's mode, token codes, sequence and nonce.
// Bits 44–53 are reserved. The pool notification preserves the original query ID.
const SWAP_EXECUTION_QUERY_MAGIC = 0xd2n;
const SWAP_EXECUTION_MODE_MARKET = 0;
const SWAP_EXECUTION_MODE_LIMIT = 1;
const SWAP_EXECUTION_MODE_TWAP = 2;
const SWAP_QUERY_TOKEN_SYMBOL_BY_CODE: Record<number, string> = {
  1: 'GRAM',
  2: 'T3',
  3: 'USDT',
  4: 'USDC',
  5: 'KUSD',
  6: 'TS',
};

const mapExecutionMode = (mode: number): SwapExecutionHint => {
  if (mode === SWAP_EXECUTION_MODE_LIMIT) {
    return { executionType: 'limit' };
  }
  if (mode === SWAP_EXECUTION_MODE_TWAP) {
    return { executionType: 'twap' };
  }
  if (mode === SWAP_EXECUTION_MODE_MARKET) {
    return { executionType: 'market' };
  }
  return { executionType: 'unknown' };
};

const decodeSwapExecutionHint = (queryId: bigint): SwapExecutionHint | null => {
  if (((queryId >> 56n) & 0xffn) !== SWAP_EXECUTION_QUERY_MAGIC) return null;
  const mode = Number((queryId >> 54n) & 0x03n);
  const payTokenCode = Number((queryId >> 38n) & 0x3fn);
  const receiveTokenCode = Number((queryId >> 32n) & 0x3fn);
  return {
    ...mapExecutionMode(mode),
    payTokenSymbol: SWAP_QUERY_TOKEN_SYMBOL_BY_CODE[payTokenCode],
    receiveTokenSymbol: SWAP_QUERY_TOKEN_SYMBOL_BY_CODE[receiveTokenCode],
    querySequence: Number((queryId >> 8n) & 0xffffffn),
    queryNonce: Number(queryId & 0xffn),
  };
};

const rawToFriendly = (raw: string) => toFriendlyAddress(Address.parse(raw));

type DecodedLiquidityAdd = { owner?: string; binId: number; minLpOut: string };

/** LiqAdd (one row), or LiqSeedAdd around it, as the pool parses a deposit's forward payload. */
const decodeLiquidityAdd = (payload: Cell, credited: string): DecodedLiquidityAdd | null => {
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
    if (decoded.amount <= 0n || decoded.amount.toString() !== credited) return null;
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

type ProductKind = 'swap' | 'lp_deposit' | 'lp_withdraw';
type ProductLeg = { action: Extract<TxAction, { kind: ProductKind }>; detail: UiDetail };

function productLeg(msg: MessageSummary, transfer: DecodedJettonTransfer | null,
  notice: DecodedJettonNotification | null, opcodes: OpcodeSets): ProductLeg | undefined {
  const decoded = transfer ?? notice;
  if (decoded?.forwardOp !== undefined) {
    const pool = transfer?.destination ?? pickPool(msg);
    if (opcodes.swap.has(decoded.forwardOp)) {
      const swap = decodeSpotSwap(decoded.forwardPayload);
      if (!swap) return;
      const hint = decodeSwapExecutionHint(decoded.queryId);
      const execution = { queryId: decoded.queryId.toString(), executionType: hint?.executionType,
        querySequence: hint?.querySequence, queryNonce: hint?.queryNonce };
      const minOut = swap.minOut.toString();
      return {
        action: { kind: 'swap', pool, amountIn: decoded.amount, minOut, sender: notice?.sender, ...execution },
        detail: { kind: 'swap', payAmount: decoded.amount, minimumReceiveAmount: minOut,
          payToken: hint?.payTokenSymbol, receiveToken: hint?.receiveTokenSymbol, ...execution },
      };
    }
    if (opcodes.lpDeposit.has(decoded.forwardOp)) {
      const terms = decodeLiquidityAdd(decoded.forwardPayload, decoded.amount);
      if (!terms) return;
      // Each original names one contribution. Another message can name a different pool or bin.
      return {
        action: { kind: 'lp_deposit', pool, amountA: decoded.amount, ...terms },
        detail: { kind: 'lp', amountA: decoded.amount, amountB: undefined },
      };
    }
  }
  if (opMatches(msg, opcodes.lpWithdraw)) {
    const removal = decodeLiquidityRemove(msg.body);
    if (removal) return { action: { kind: 'lp_withdraw', pool: pickPool(msg), ...removal }, detail: { kind: 'lp' } };
  }
}

type TransferAction = Extract<TxAction, { kind: 'transfer' }>;
type JettonAsset = Extract<AssetRef, { kind: 'jetton' }>;
const transferKey = (action: TransferAction, wallet?: string) =>
  JSON.stringify([action.source, action.from, action.to, action.amount, wallet]);

function rawWallet(value?: string): string | undefined {
  if (value) {
    try { return Address.parse(value).toRawString(); } catch { return undefined; }
  }
}

function retainedJettons(actions: TxAction[]) {
  const assets = new Map<string, JettonAsset | null>();
  function remember(key: string, asset: JettonAsset) {
    const prior = assets.get(key);
    if (prior === undefined) assets.set(key, asset);
    else if (prior && (prior.master !== asset.master || prior.wallet !== asset.wallet ||
      prior.symbol !== asset.symbol || prior.decimals !== asset.decimals)) assets.set(key, null);
  }
  for (const action of actions) {
    if (action.kind !== 'transfer' || action.asset.kind !== 'jetton') continue;
    remember(transferKey(action), action.asset);
    const wallet = rawWallet(action.asset.wallet);
    if (wallet) remember(transferKey(action, wallet), action.asset);
  }
  return assets;
}

function summarizeTransaction(
  address: string,
  tx: RawTransaction,
  opcodes: OpcodeSets,
  retained?: ReadonlyMap<string, JettonAsset | null>
): IndexedTx {
  const inMsg = tx.inMessage;
  const outMsgs = tx.outMessages ?? [];
  const allMsgs = inMsg ? [inMsg, ...outMsgs] : outMsgs;
  const messages = allMsgs.map(msg => {
    const transfer = decodeJettonTransfer(msg.body);
    const notice = decodeJettonNotification(msg.body);
    const amount = transfer?.amount ?? notice?.amount;
    const to = transfer?.destination ?? msg.destination;
    const payment: TransferAction | undefined = amount === undefined ? undefined : {
      kind: 'transfer', asset: { kind: 'jetton', master: 'unknown' }, amount,
      from: notice?.sender ?? msg.source, to, source: msg === inMsg && addressesEqual(to, address) ? 'in' : 'out',
    };
    return { msg, payment, wallet: transfer ? msg.destination : msg.source, product: productLeg(msg, transfer, notice, opcodes),
      isJetton: opMatches(msg, opcodes.jettonTransfer) || opMatches(msg, opcodes.jettonNotify) };
  });
  if (retained?.size) {
    // An old action may omit its token wallet. Equal amounts to one recipient can come from different tokens.
    const wallets = new Map<string, string | undefined>();
    for (const { payment, wallet } of messages) {
      if (!payment) continue;
      const key = transferKey(payment);
      const original = rawWallet(wallet);
      if (!wallets.has(key)) wallets.set(key, original);
      else if (wallets.get(key) !== original) wallets.set(key, undefined);
    }
    for (const { payment, wallet } of messages) {
      if (!payment) continue;
      const original = rawWallet(wallet);
      if (!original) continue;
      const key = transferKey(payment);
      const scoped = retained.get(transferKey(payment, original));
      const unscoped = retained.get(key);
      if (scoped) payment.asset = scoped;
      else if (wallets.get(key) === original && unscoped && !unscoped.wallet) payment.asset = unscoped;
    }
  }
  const products = messages.flatMap(row => row.product ? [row.product] : []);
  const primary = products.find(p => p.action.kind === 'swap') ??
    products.find(p => p.action.kind === 'lp_deposit') ?? products[0];
  const hasJetton = messages.some(row => row.isJetton);
  const walletRequest = isV5ExternalRequest(address, inMsg);
  let kind: TxKind = 'unknown';
  if (primary) kind = primary.action.kind;
  else if (hasJetton || isV5NativePayment(address, inMsg, outMsgs)) kind = 'transfer';
  else if (allMsgs.some(msg => msg.op)) kind = 'contract_call';
  else if (allMsgs.some(msg => msg.value)) kind = 'transfer';

  const actions: TxAction[] = [];
  let detail: UiDetail = { kind: 'unknown' };
  if (primary || kind === 'transfer') {
    let tokenLegs = 0;
    let nativeLegs = 0;
    for (const { msg, payment, product, isJetton } of messages) {
      if (product) {
        actions.push(product.action);
        continue;
      }
      // A signed batch can dispatch independent payments. Internal processing messages
      // on a product transaction do not establish another payment by the owner.
      if (primary && (!walletRequest || msg === inMsg)) continue;
      if (isJetton) {
        tokenLegs++;
        if (payment) actions.push(payment);
      } else if (msg.value !== undefined && ((!primary && !hasJetton) || (walletRequest && isNativePaymentOutput(address, msg)))) {
        nativeLegs++;
        actions.push({ kind: 'transfer', asset: { kind: 'ton' }, amount: msg.value,
          from: msg.source, to: msg.destination, source: msg === inMsg ? 'in' : 'out' });
      } else if (primary && walletRequest && msg.op) {
        actions.push({ kind: 'contract_call', contract: msg.destination, op: msg.op });
      }
    }
    if (primary) {
      detail = products.length === 1 ? primary.detail : { kind: primary.action.kind === 'swap' ? 'swap' : 'lp' };
    } else {
      const only = tokenLegs + nativeLegs === 1 ? actions[0] : undefined;
      const asset = tokenLegs === 0 ? 'ton' : nativeLegs === 0 ? 'jetton' : undefined;
      detail = { kind: 'transfer', asset, amount: only?.kind === 'transfer' ? only.amount : undefined };
    }
  } else if (kind === 'contract_call') {
    const message = inMsg?.source && inMsg.op ? inMsg : outMsgs.find(entry => entry.op) ?? inMsg;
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
}

export const classifyTransaction = (address: string, tx: RawTransaction, opcodes: OpcodeSets): IndexedTx =>
  summarizeTransaction(address, tx, opcodes);

/** Re-read product terms from original messages and retain independently identified transfer assets. */
export function refreshStoredTransfer(tx: IndexedTx, opcodes: OpcodeSets): void {
  if (!tx.inMessage && !tx.outMessages.length) return;
  const current = summarizeTransaction(tx.address, tx, opcodes, retainedJettons(tx.actions));
  if (current.kind === 'unknown') return;

  const isProduct = (kind: TxKind) => kind === 'swap' || kind === 'lp_deposit' || kind === 'lp_withdraw';
  if (!isProduct(current.kind) && !isProduct(tx.kind)) {
    if (tx.kind === 'transfer') {
      if (tx.ui.detail.kind !== 'transfer' || tx.actions.some(action => action.kind !== 'transfer')) return;
      if (!current.actions.length && tx.actions.some(action => action.kind === 'transfer' && action.asset.kind === 'jetton' &&
        (action.asset.master !== 'unknown' || action.asset.wallet !== undefined ||
          action.asset.symbol !== undefined || action.asset.decimals !== undefined))) return;
    } else if (tx.kind === 'contract_call') {
      if (tx.ui.detail.kind !== 'contract_call' || tx.actions.some(action => action.kind !== 'contract_call')) return;
    } else if (tx.kind !== 'unknown') return;
  }
  tx.kind = current.kind;
  tx.actions = current.actions;
  tx.ui = { ...tx.ui, kind: current.kind, actions: current.actions, txType: current.ui.txType, detail: current.ui.detail };
}

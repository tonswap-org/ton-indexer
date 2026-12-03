import { OpcodeSets } from './opcodes';
import { IndexedTx, MessageSummary, SwapExecutionType, TxAction, TxKind, UiDetail, UiTx } from '../models';
import { Address, Cell } from '@ton/core';
import { RawTransaction } from '../data/dataSource';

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

type DecodedJettonTransfer = {
  queryId: bigint;
  amount: string;
  destination?: string;
  responseDestination?: string;
  forwardTonAmount?: string;
  forwardOp?: number;
  forwardPayload?: Cell;
};

const decodeJettonTransfer = (body?: string): DecodedJettonTransfer | null => {
  if (!body) return null;
  try {
    const cell = Cell.fromBase64(body);
    const slice = cell.beginParse();
    if (slice.remainingBits < 32) return null;
    const op = slice.loadUint(32);
    if (op !== 0x0f8a7ea5) return null;
    if (slice.remainingBits < 64) return null;
    const queryId = slice.loadUintBig(64);
    const amount = slice.loadCoins();
    const destination = slice.loadAddressAny();
    const responseDestination = slice.loadAddressAny();

    let forwardTonAmount: bigint | undefined;
    let forwardPayload: Cell | undefined;
    let forwardOp: number | undefined;

    // Tonswap jetton wallets encode transfer as:
    // customPayload: ref Cell, forwardTonAmount: coins, forwardPayload: ref Cell
    try {
      if (slice.remainingRefs > 0) slice.loadRef(); // customPayload
      if (slice.remainingBits >= 4) forwardTonAmount = slice.loadCoins();
      if (slice.remainingRefs > 0) forwardPayload = slice.loadRef();
      if (forwardPayload) {
        const f = forwardPayload.beginParse();
        if (f.remainingBits >= 32) forwardOp = f.loadUint(32);
      }
    } catch {
      // Ignore decoding tail; base fields are still useful.
    }
    return {
      queryId,
      amount: amount.toString(),
      destination: toFriendlyAddress(destination),
      responseDestination: toFriendlyAddress(responseDestination),
      forwardTonAmount: forwardTonAmount?.toString(),
      forwardOp,
      forwardPayload,
    };
  } catch {
    return null;
  }
};

type DecodedJettonNotification = {
  queryId: bigint;
  amount: string;
  sender?: string;
  senderWallet?: string;
  forwardTonAmount?: string;
  forwardOp?: number;
  forwardPayload?: Cell;
};

const decodeJettonNotification = (body?: string): DecodedJettonNotification | null => {
  if (!body) return null;
  try {
    const cell = Cell.fromBase64(body);
    const slice = cell.beginParse();
    if (slice.remainingBits < 32) return null;
    const op = slice.loadUint(32);
    if (op !== 0x7362d09c) return null;
    if (slice.remainingBits < 64) return null;
    const queryId = slice.loadUintBig(64);
    const amount = slice.loadCoins();
    const sender = slice.loadAddressAny();

    // Tonswap jetton wallets extend notification with sender wallet + forward payload.
    let senderWallet: unknown;
    let forwardTonAmount: bigint | undefined;
    let forwardPayload: Cell | undefined;
    let forwardOp: number | undefined;
    try {
      if (slice.remainingBits >= 2) senderWallet = slice.loadAddressAny();
      if (slice.remainingBits >= 4) forwardTonAmount = slice.loadCoins();
      if (slice.remainingRefs > 0) forwardPayload = slice.loadRef();
      if (forwardPayload) {
        const f = forwardPayload.beginParse();
        if (f.remainingBits >= 32) forwardOp = f.loadUint(32);
      }
    } catch {
      // ignore
    }
    return {
      queryId,
      amount: amount.toString(),
      sender: toFriendlyAddress(sender),
      senderWallet: toFriendlyAddress(senderWallet),
      forwardTonAmount: forwardTonAmount?.toString(),
      forwardOp,
      forwardPayload,
    };
  } catch {
    return null;
  }
};

const OP_SWAP_FORWARD = 0x53574150;
const OP_DLMM_SWAP_EXACT_IN = 0x44535750;
const OP_DLMM_ADD_LIQUIDITY_FORWARD = 0x444c4144;
const OP_ADD_LIQ = 0x41444c51;
const OP_REMOVE_LIQ = 0x524d4c51;
const OP_INCREASE_POS = 0x49504f53;
const OP_DECREASE_POS = 0x44504f53;
const OP_DLMM_ADD_LIQUIDITY = 0x44414444;
const OP_DLMM_ADD_LIQUIDITY_FOR = 0x444c4146;
const OP_DLMM_REMOVE_LIQUIDITY = 0x44524d56;

type DecodedSwap = {
  queryId?: string;
  zeroForOne?: number;
  amountIn?: string;
  minAmountOut?: string;
  recipient?: string;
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

const SWAP_EXECUTION_QUERY_MAGIC_V1 = 0xd1n;
const SWAP_EXECUTION_QUERY_MAGIC_V2 = 0xd2n;
const SWAP_EXECUTION_MODE_MARKET = 0;
const SWAP_EXECUTION_MODE_LIMIT = 1;
const SWAP_EXECUTION_MODE_TWAP = 2;
const SWAP_EXECUTION_MAX_STEP_V1 = 255;
const SWAP_EXECUTION_MAX_STEP_V2 = 31;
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

const decodeSwapExecutionHint = (queryId?: bigint | null): SwapExecutionHint | null => {
  if (queryId === null || queryId === undefined || queryId < 0n) return null;
  const magic = (queryId >> 56n) & 0xffn;
  if (magic === SWAP_EXECUTION_QUERY_MAGIC_V2) {
    const mode = Number((queryId >> 54n) & 0x03n);
    const rawSlice = Number((queryId >> 49n) & 0x1fn);
    const rawTotal = Number((queryId >> 44n) & 0x1fn);
    const payTokenCode = Number((queryId >> 38n) & 0x3fn);
    const receiveTokenCode = Number((queryId >> 32n) & 0x3fn);
    const querySequence = Number((queryId >> 8n) & 0xffffffn);
    const queryNonce = Number(queryId & 0xffn);
    const twapSlice = rawSlice > 0 && rawSlice <= SWAP_EXECUTION_MAX_STEP_V2 ? rawSlice : undefined;
    const twapTotal = rawTotal > 0 && rawTotal <= SWAP_EXECUTION_MAX_STEP_V2 ? rawTotal : undefined;
    const hint = mapExecutionMode(mode, twapSlice, twapTotal);
    return {
      ...hint,
      payTokenSymbol: SWAP_QUERY_TOKEN_SYMBOL_BY_CODE[payTokenCode],
      receiveTokenSymbol: SWAP_QUERY_TOKEN_SYMBOL_BY_CODE[receiveTokenCode],
      querySequence,
      queryNonce,
    };
  }
  if (magic === SWAP_EXECUTION_QUERY_MAGIC_V1) {
    const mode = Number((queryId >> 54n) & 0x03n);
    const rawSlice = Number((queryId >> 46n) & 0xffn);
    const rawTotal = Number((queryId >> 38n) & 0xffn);
    const querySequence = Number((queryId >> 7n) & 0x7fffffffn);
    const queryNonce = Number(queryId & 0x7fn);
    const twapSlice = rawSlice > 0 && rawSlice <= SWAP_EXECUTION_MAX_STEP_V1 ? rawSlice : undefined;
    const twapTotal = rawTotal > 0 && rawTotal <= SWAP_EXECUTION_MAX_STEP_V1 ? rawTotal : undefined;
    return { ...mapExecutionMode(mode, twapSlice, twapTotal), querySequence, queryNonce };
  }
  return null;
};

type DecodedDlmmAddLiquidityForward = {
  owner?: string;
  binId?: number;
  minLpOut?: string;
};

const decodeDlmmAddLiquidityForward = (payload?: Cell): DecodedDlmmAddLiquidityForward | null => {
  if (!payload) return null;
  try {
    const slice = payload.beginParse();
    if (slice.remainingBits < 32 + 64) return null;
    const op = slice.loadUint(32);
    if (op !== OP_DLMM_ADD_LIQUIDITY_FORWARD) return null;
    // The business query id is part of the forwarded DLMM wire format even
    // though it is not currently exposed by the indexer's LP action model.
    slice.loadUintBig(64);
    const owner = slice.loadAddressAny();
    if (slice.remainingBits < 32 + 256) return null;
    const binId = slice.loadInt(32);
    const minLpOut = slice.loadUintBig(256);
    return { owner: toFriendlyAddress(owner), binId, minLpOut: minLpOut.toString() };
  } catch {
    return null;
  }
};

const decodeSwap = (body?: string | Cell): DecodedSwap | null => {
  if (!body) return null;
  try {
    const cell = typeof body === 'string' ? Cell.fromBase64(body) : body;
    const base = cell.beginParse();
    if (base.remainingBits < 32) return null;
    const op = base.loadUint(32);
    if (op === OP_DLMM_SWAP_EXACT_IN) {
      try {
        const amountIn = base.loadUintBig(128);
        const zeroForOne = base.loadUint(8);
        const minAmountOut = base.loadUintBig(128);
        const recipient = base.loadAddressAny();
        return {
          zeroForOne,
          amountIn: amountIn.toString(),
          minAmountOut: minAmountOut.toString(),
          recipient: toFriendlyAddress(recipient),
        };
      } catch {
        return null;
      }
    }

    if (op !== OP_SWAP_FORWARD) return null;

    const forward = (() => {
      try {
        const slice = base.clone();
        const queryId = slice.loadUintBig(64);
        if (slice.remainingBits < 2) return null;
        // DLMM swap forward always includes an internal recipient address after queryId.
        const tag = slice.preloadUint(2);
        if (tag !== 2) return null;
        const recipient = slice.loadAddressAny();
        const minAmountOut = slice.loadCoins();
        const zeroForOne = slice.loadUint(8);
        return {
          queryId: queryId.toString(),
          zeroForOne,
          minAmountOut: minAmountOut.toString(),
          recipient: toFriendlyAddress(recipient),
        };
      } catch {
        return null;
      }
    })();

    if (forward) return forward;

    const exact = (() => {
      try {
        const slice = base.clone();
        const queryId = slice.loadUintBig(64);
        const zeroForOne = slice.loadUint(8);
        const amountIn = slice.loadCoins();
        const minAmountOut = slice.loadCoins();
        return {
          queryId: queryId.toString(),
          zeroForOne,
          amountIn: amountIn.toString(),
          minAmountOut: minAmountOut.toString(),
        };
      } catch {
        return null;
      }
    })();

    return exact;
  } catch {
    return null;
  }
};

type DecodedLpDeposit = {
  amountA?: string;
  amountB?: string;
  binId?: number;
};

const decodeLpDeposit = (body?: string): DecodedLpDeposit | null => {
  if (!body) return null;
  try {
    const cell = Cell.fromBase64(body);
    const base = cell.beginParse();
    if (base.remainingBits < 32) return null;
    const op = base.loadUint(32);
    if (op === OP_DLMM_ADD_LIQUIDITY) {
      const rawBin = base.loadUint(32);
      const binId = rawBin > 0x7fffffff ? rawBin - 0x1_0000_0000 : rawBin;
      const amountT3 = base.loadUintBig(128);
      const amountX = base.loadUintBig(128);
      return { amountA: amountT3.toString(), amountB: amountX.toString(), binId };
    }
    if (op === OP_DLMM_ADD_LIQUIDITY_FOR) {
      base.loadAddressAny();
      const rawBin = base.loadUint(32);
      const binId = rawBin > 0x7fffffff ? rawBin - 0x1_0000_0000 : rawBin;
      const amountT3 = base.loadUintBig(128);
      const amountX = base.loadUintBig(128);
      return { amountA: amountT3.toString(), amountB: amountX.toString(), binId };
    }
    if (op === OP_ADD_LIQ) {
      base.loadUintBig(64);
      const amount0 = base.loadCoins();
      const amount1 = base.loadCoins();
      return { amountA: amount0.toString(), amountB: amount1.toString() };
    }
    if (op === OP_INCREASE_POS) {
      base.loadUintBig(64);
      base.loadUint(32);
      const amount0 = base.loadCoins();
      const amount1 = base.loadCoins();
      return { amountA: amount0.toString(), amountB: amount1.toString() };
    }
    return null;
  } catch {
    return null;
  }
};

type DecodedLpWithdraw = {
  liquidity?: string;
  amountA?: string;
  amountB?: string;
  lpBurned?: string;
  binId?: number;
};

const decodeLpWithdraw = (body?: string): DecodedLpWithdraw | null => {
  if (!body) return null;
  try {
    const cell = Cell.fromBase64(body);
    const base = cell.beginParse();
    if (base.remainingBits < 32) return null;
    const op = base.loadUint(32);
    if (op === OP_DLMM_REMOVE_LIQUIDITY) {
      base.loadUintBig(64); // Current DRMV query ID precedes the signed bin.
      const rawBin = base.loadUint(32);
      const binId = rawBin > 0x7fffffff ? rawBin - 0x1_0000_0000 : rawBin;
      const shares = base.loadUintBig(256);
      base.loadAddress();
      if(base.remainingBits||base.remainingRefs)return null;
      return { lpBurned: shares.toString(), binId };
    }
    if (op === OP_REMOVE_LIQ) {
      base.loadUintBig(64);
      const liquidity = base.loadCoins();
      return { liquidity: liquidity.toString(), lpBurned: liquidity.toString() };
    }
    if (op === OP_DECREASE_POS) {
      base.loadUintBig(64);
      base.loadUint(32);
      const liquidity = base.loadCoins();
      const minAmount0 = base.loadCoins();
      const minAmount1 = base.loadCoins();
      return {
        liquidity: liquidity.toString(),
        amountA: minAmount0.toString(),
        amountB: minAmount1.toString(),
        lpBurned: liquidity.toString(),
      };
    }
    return null;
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

  const swapViaTransfer = jettonTransfers.find(
    (t) => t.decoded.forwardOp !== undefined && opcodes.swap.has(t.decoded.forwardOp)
  );
  const swapViaNotify = jettonNotifies.find(
    (t) => t.decoded.forwardOp !== undefined && opcodes.swap.has(t.decoded.forwardOp)
  );
  const lpDepositViaTransfer = jettonTransfers.filter(
    (t) => t.decoded.forwardOp !== undefined && opcodes.lpDeposit.has(t.decoded.forwardOp)
  );
  const lpDepositViaNotify = jettonNotifies.filter(
    (t) => t.decoded.forwardOp !== undefined && opcodes.lpDeposit.has(t.decoded.forwardOp)
  );

  let kind: TxKind = 'unknown';

  if (swapViaTransfer || swapViaNotify) {
    kind = 'swap';
  } else if (lpDepositViaTransfer.length > 0 || lpDepositViaNotify.length > 0) {
    kind = 'lp_deposit';
  } else if (opMatches(inMsg, opcodes.swap) || outMsgs.some((m) => opMatches(m, opcodes.swap))) {
    kind = 'swap';
  } else if (opMatches(inMsg, opcodes.lpDeposit) || outMsgs.some((m) => opMatches(m, opcodes.lpDeposit))) {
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
    if (swapViaTransfer?.decoded.forwardPayload) {
      const swap = decodeSwap(swapViaTransfer.decoded.forwardPayload);
      const queryId = swapViaTransfer.decoded.queryId.toString();
      const executionHint = decodeSwapExecutionHint(swapViaTransfer.decoded.queryId);
      const amountIn = swapViaTransfer.decoded.amount;
      const inferredPayToken = swap?.zeroForOne === 1 ? 'T3' : swap?.zeroForOne === 0 ? 'X' : undefined;
      const inferredReceiveToken = swap?.zeroForOne === 1 ? 'X' : swap?.zeroForOne === 0 ? 'T3' : undefined;
      const payToken = executionHint?.payTokenSymbol ?? inferredPayToken;
      const receiveToken = executionHint?.receiveTokenSymbol ?? inferredReceiveToken;
      actions.push({
        kind: 'swap',
        pool: swapViaTransfer.decoded.destination,
        amountIn,
        minOut: swap?.minAmountOut,
        queryId,
        executionType: executionHint?.executionType,
        twapSlice: executionHint?.twapSlice,
        twapTotal: executionHint?.twapTotal,
        querySequence: executionHint?.querySequence,
        queryNonce: executionHint?.queryNonce,
      });
      detail = {
        kind: 'swap',
        payAmount: amountIn,
        minimumReceiveAmount: swap?.minAmountOut,
        payToken,
        receiveToken,
        queryId,
        executionType: executionHint?.executionType,
        twapSlice: executionHint?.twapSlice,
        twapTotal: executionHint?.twapTotal,
        querySequence: executionHint?.querySequence,
        queryNonce: executionHint?.queryNonce,
      };
    } else if (swapViaNotify?.decoded.forwardPayload) {
      const swap = decodeSwap(swapViaNotify.decoded.forwardPayload);
      const queryId = swapViaNotify.decoded.queryId.toString();
      const executionHint = decodeSwapExecutionHint(swapViaNotify.decoded.queryId);
      const amountIn = swapViaNotify.decoded.amount;
      const inferredPayToken = swap?.zeroForOne === 1 ? 'T3' : swap?.zeroForOne === 0 ? 'X' : undefined;
      const inferredReceiveToken = swap?.zeroForOne === 1 ? 'X' : swap?.zeroForOne === 0 ? 'T3' : undefined;
      const payToken = executionHint?.payTokenSymbol ?? inferredPayToken;
      const receiveToken = executionHint?.receiveTokenSymbol ?? inferredReceiveToken;
      // An emitted transfer is only a requested payout. Physical recipient
      // credit and the linked settlement journal belong to the account ledger.
      actions.push({
        kind: 'swap',
        pool: pickPool(swapViaNotify.msg),
        amountIn,
        minOut: swap?.minAmountOut,
        sender: swapViaNotify.decoded.sender,
        queryId,
        executionType: executionHint?.executionType,
        twapSlice: executionHint?.twapSlice,
        twapTotal: executionHint?.twapTotal,
        querySequence: executionHint?.querySequence,
        queryNonce: executionHint?.queryNonce,
      });
      detail = {
        kind: 'swap',
        payAmount: amountIn,
        minimumReceiveAmount: swap?.minAmountOut,
        payToken,
        receiveToken,
        queryId,
        executionType: executionHint?.executionType,
        twapSlice: executionHint?.twapSlice,
        twapTotal: executionHint?.twapTotal,
        querySequence: executionHint?.querySequence,
        queryNonce: executionHint?.queryNonce,
      };
    } else {
      const swapMsg = [inMsg, ...outMsgs].find((msg) => msg && opMatches(msg, opcodes.swap));
      const swap = decodeSwap(swapMsg?.body);
      const queryIdRaw = swap?.queryId;
      const queryIdBigInt = queryIdRaw && /^\d+$/.test(queryIdRaw) ? BigInt(queryIdRaw) : null;
      const executionHint = decodeSwapExecutionHint(queryIdBigInt);
      const inferredPayToken = swap?.zeroForOne === 1 ? 'T3' : swap?.zeroForOne === 0 ? 'X' : undefined;
      const inferredReceiveToken = swap?.zeroForOne === 1 ? 'X' : swap?.zeroForOne === 0 ? 'T3' : undefined;
      const payToken = executionHint?.payTokenSymbol ?? inferredPayToken;
      const receiveToken = executionHint?.receiveTokenSymbol ?? inferredReceiveToken;
      actions.push({
        kind: 'swap',
        pool: pickPool(swapMsg),
        amountIn: swap?.amountIn,
        minOut: swap?.minAmountOut,
        queryId: queryIdRaw,
        executionType: executionHint?.executionType,
        twapSlice: executionHint?.twapSlice,
        twapTotal: executionHint?.twapTotal,
        querySequence: executionHint?.querySequence,
        queryNonce: executionHint?.queryNonce,
      });
      detail = {
        kind: 'swap',
        payToken,
        receiveToken,
        payAmount: swap?.amountIn,
        minimumReceiveAmount: swap?.minAmountOut,
        queryId: queryIdRaw,
        executionType: executionHint?.executionType,
        twapSlice: executionHint?.twapSlice,
        twapTotal: executionHint?.twapTotal,
        querySequence: executionHint?.querySequence,
        queryNonce: executionHint?.queryNonce,
      };
    }
  } else if (kind === 'lp_deposit') {
    if (lpDepositViaTransfer.length > 0) {
      const amountA = lpDepositViaTransfer[0]?.decoded.amount;
      const amountB = lpDepositViaTransfer[1]?.decoded.amount;
      const forward = decodeDlmmAddLiquidityForward(lpDepositViaTransfer[0]?.decoded.forwardPayload);
      actions.push({
        kind: 'lp_deposit',
        pool: lpDepositViaTransfer[0]?.decoded.destination,
        amountA,
        amountB,
        binId: forward?.binId,
        minLpOut: forward?.minLpOut,
        owner: forward?.owner,
      });
      detail = { kind: 'lp', amountA, amountB };
    } else if (lpDepositViaNotify.length > 0) {
      // DLMM pool contracts receive a single JettonTransferNotification per token; liquidity adds usually span two txs.
      const amountA = lpDepositViaNotify[0]?.decoded.amount;
      const forward = decodeDlmmAddLiquidityForward(lpDepositViaNotify[0]?.decoded.forwardPayload);
      actions.push({
        kind: 'lp_deposit',
        pool: pickPool(lpDepositViaNotify[0]?.msg),
        amountA,
        binId: forward?.binId,
        minLpOut: forward?.minLpOut,
        owner: forward?.owner ?? lpDepositViaNotify[0]?.decoded.sender,
      });
      detail = { kind: 'lp', amountA };
    } else {
      const lpMsg = [inMsg, ...outMsgs].find((msg) => msg && opMatches(msg, opcodes.lpDeposit));
      const lp = decodeLpDeposit(lpMsg?.body);
      actions.push({
        kind: 'lp_deposit',
        pool: pickPool(lpMsg),
        amountA: lp?.amountA,
        amountB: lp?.amountB,
        binId: lp?.binId,
      });
      detail = { kind: 'lp', amountA: lp?.amountA, amountB: lp?.amountB };
    }
  } else if (kind === 'lp_withdraw') {
    const lpMsg = [inMsg, ...outMsgs].find((msg) => msg && opMatches(msg, opcodes.lpWithdraw));
    const lp = decodeLpWithdraw(lpMsg?.body);
    actions.push({
      kind: 'lp_withdraw',
      pool: pickPool(lpMsg),
      amountA: lp?.amountA,
      amountB: lp?.amountB,
      lpBurned: lp?.lpBurned,
      binId: lp?.binId,
    });
    detail = { kind: 'lp', amountA: lp?.amountA, amountB: lp?.amountB };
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

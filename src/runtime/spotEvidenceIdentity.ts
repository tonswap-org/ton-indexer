import { Address, TupleReader, beginCell, type Message } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainHead, ChainSource } from '../data/dataSource';
import { SpotEvidenceError } from './spotOperationRequest';
import { EVIDENCE_ANSWER_BYTES } from './evidenceSize';

/** `historyTransactions` bounds the complete histories of the order and its input wallet, the only
 * accounts read from the head. Every other transaction is reached by a block-anchored lookup:
 * `lookups` proven account states per request, `lookupWindow` transaction cells per lookup. */
export const SPOT_EVIDENCE_LIMITS = Object.freeze({ accounts: 16, historyTransactions: 1024, returnedTransactions: 1024,
  newTransactions: 64, lookups: 256, lookupWindow: 256, messageEdges: 4096, responseBytes: EVIDENCE_ANSWER_BYTES, gaps: 256 });

const unavailable = () => new SpotEvidenceError(503, 'upstream_unavailable');
const budgetWidths = [['senderGas', 32], ['walletBounceGas', 32], ['burnWalletGas', 32], ['smallPayloadCells', 16],
  ['largeWalletGas', 32], ['largeSenderGas', 32], ['rentSeconds', 32], ['rentBits', 32], ['rentCells', 16],
  ['initBits', 32], ['initCells', 16], ['initCopies', 8], ['transferBits', 16], ['transferCells', 8], ['transferCopies', 8]] as const;
export async function assertPoolIdentity(manifest: RuntimeReleaseManifest, source: ChainSource, head: ChainHead,
  market: RuntimeReleaseManifest['spotMarkets'][number], signal?: AbortSignal) {
  const x = manifest.tokens.find(token => token.symbol === market.symbol), t3 = manifest.tokens.find(token => token.symbol === 'T3');
  if (!x || !t3) throw unavailable();
  const budget = beginCell(); for (const [key, width] of budgetWidths) budget.storeUint(market.walletBudgetX[key], width);
  const id = beginCell().storeAddress(Address.parse(x.root)).storeUint(market.binSpacing, 16).storeUint(market.feePips, 32)
    .storeUint(market.xDecimals, 8).storeUint(market.walletGasX, 32).storeCoins(BigInt(market.walletGramX))
    .storeRef(budget.storeBit(market.walletBudgetX.creditProtection).endCell()).endCell();
  const result = await source.runGetMethod(market.pool, 'get_pool_info', [], { at: head, signal });
  if (!result || result.exitCode !== 0 || result.stack.length !== 14) throw unavailable();
  const s = new TupleReader(result.stack);
  if (!s.readCell().equals(id)) throw unavailable();
  for (const address of [manifest.contracts.DlmmPoolFactory?.address, manifest.contracts.FeeRouter?.address, manifest.contracts.Treasury?.address, t3.root])
    if (!address || s.readAddress().toRawString() !== address) throw unavailable();
  // Consume the current bounded getter shape. Readiness/amounts are observations,
  // never evidence that a prior swap paid its recipient.
  const flags = s.readBigNumber(), ready = s.readBigNumber(), activeBin = s.readBigNumber();
  if (flags < 0n || flags > 255n || ![0n, -1n].includes(ready) || activeBin < -2147483648n || activeBin > 2147483647n) throw unavailable();
  for (let i = 0; i < 3; i++) { const amount = s.readBigNumber(); if (amount < 0n || amount >= 1n << 120n) throw unavailable(); }
  for (const width of [16n, 16n, 8n]) { const count = s.readBigNumber(); if (count < 0n || count >= 1n << width) throw unavailable(); }
  if (s.remaining) throw unavailable();
}

// The activity notice carries native gas only. Its separate release proof covers
// the dispatch. Account trade evidence still follows every asset debit and credit.
export function isPlatformActivityNotice(manifest: RuntimeReleaseManifest, message: Message, sender: string, sources: readonly string[]) {
  if (manifest.schema !== 'tonswap-release-v2' || !sources.includes(sender) || message.info.type !== 'internal'
    || message.info.src.toRawString() !== sender || message.info.dest.toRawString() !== manifest.contracts.FeeRouter?.address
    || message.info.bounced || message.info.bounce || message.info.value.coins <= 0n || message.info.value.other?.size
    || message.init || message.body.isExotic || message.body.bits.length !== 299 || message.body.refs.length) return false;
  try {
    const body = message.body.beginParse();
    if (body.loadUint(32) !== 0x47564143 || body.loadAddress().workChain !== 0) return false;
    body.endParse();
    return true;
  } catch { return false; }
}

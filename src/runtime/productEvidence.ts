import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import { isPlatformActivityNotice } from './spotEvidenceIdentity';
import { beginCell, Cell, loadMessage, storeShardAccount, storeStateInit, type ShardAccount } from '@ton/core';
import type { AccountStateResponse, ChainHead, ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { activeOrderAccount, orderShard, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { canonicalPhysicalMessage, createPhysicalEvidenceReader, PhysicalLookupGap, type PhysicalBoundary, type PhysicalEvidenceStore, type PhysicalGap } from './physicalEvidence';
import { EVIDENCE_ANSWER_BYTES, EVIDENCE_TOO_LARGE_MESSAGE, evidenceAnswerBytes, evidenceRowBytes } from './evidenceSize';
import { t3Attempt, t3SameRequest, T3_WALLET_DELIVERY, T3_WALLET_DISPATCH } from '../ledger/currentT3Wire';

/** A canonical wallet can be discovered before any transfer deploys it. Only a
 * proven empty account at the requested head may be omitted as an optional seed. */
export function isProvenAbsentWallet(state: AccountStateResponse, head: ChainHead): boolean {
  return !state.shardAccountBoc && state.provenAbsent === true && !!state.anchor && state.anchor.genUtime <= head.utime
    && state.accountState === 'uninitialized' && state.balance === '0' && state.codeBoc === null && state.dataBoc === null
    && state.lastTxLt === undefined && state.lastTxHash === undefined;
}

export const PRODUCT_EVIDENCE_LIMITS = Object.freeze({ accounts: 16, history: 256, transactions: 256, newTransactions: 64,
  edges: 1024, gaps: 256, bytes: EVIDENCE_ANSWER_BYTES });
export class ProductEvidenceError extends Error {
  constructor(readonly status: 400 | 409 | 422 | 503, readonly code: 'bad_request' | 'release_mismatch' | 'evidence_too_large' | 'upstream_unavailable' | 'journal_head_not_found') {
    super(code === 'journal_head_not_found' ? 'The journal head is not on the holder\'s journal above this debt.' : status === 400 ? 'The original operation request is invalid.' : status === 409
      ? 'The operation belongs to another release.' : status === 422 ? EVIDENCE_TOO_LARGE_MESSAGE : 'Current original operation evidence is unavailable.');
  }
}
export function requireProduct(ok: unknown): asserts ok { if (!ok) throw new ProductEvidenceError(400, 'bad_request'); }
export function productUint(value: unknown, bits: number, positive = false): bigint {
  requireProduct(typeof value === 'string' && /^(0|[1-9][0-9]{0,36})$/.test(value));
  const n = BigInt(value); requireProduct(n < 1n << BigInt(bits) && (!positive || n > 0n)); return n;
}
export function productAddress(value: unknown): string {
  requireProduct(typeof value === 'string' && /^0:[0-9a-f]{64}$/.test(value) && value !== `0:${'0'.repeat(64)}`); return value;
}
export function productCell(boc: unknown, hash: unknown, maxCells = 128): Cell {
  requireProduct(typeof boc === 'string' && boc.length > 0 && boc.length <= 128 * 1024
    && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash));
  const bytes = Buffer.from(boc, 'base64'); requireProduct(bytes.toString('base64') === boc);
  const roots = Cell.fromBoc(bytes); requireProduct(roots.length === 1 && !roots[0].isExotic);
  const root = roots[0]; requireProduct(root.hash().toString('hex') === hash);
  requireProduct([false, true].some(idx => [false, true].some(crc32 => root.toBoc({ idx, crc32 }).equals(bytes))));
  const pending = [root], visited = new Set<string>();
  while (pending.length) { const cell = pending.pop()!, id = cell.hash().toString('hex'); if (visited.has(id)) continue;
    visited.add(id); requireProduct(!cell.isExotic && visited.size <= maxCells); pending.push(...cell.refs); }
  return root;
}
export type ProductDispatch = { lt: string; hash: string; valueNano: string };
export function productDispatch(value: unknown): ProductDispatch {
  requireProduct(value && typeof value === 'object' && !Array.isArray(value)); const v = value as Record<string, unknown>;
  requireProduct(Object.keys(v).sort().join() === ['lt', 'hash', 'valueNano'].sort().join());
  productUint(v.lt, 64, true); productUint(v.valueNano, 120, true);
  requireProduct(typeof v.hash === 'string' && /^[0-9a-f]{64}$/.test(v.hash)); return v as ProductDispatch;
}
export type ProductPhysicalGraph = { coverage: { complete: boolean; gaps: PhysicalGap[] }; transactions: OrderTransactionEvidence[] };

/** Frozen current product identity is the exact native StateInit commitment of an
 * original active state with the pinned code, never an old state getter. The rows
 * are the account's original chain linked to its current frozen state, starting at
 * its first transaction or at any transaction whose original before-state is active
 * (the one that froze it, or an earlier one): every state after that boundary is
 * accounted for, and the account's earlier history is not needed. */
export function verifyFrozenProductHistory(rows: readonly Pick<PhysicalBoundary, 'evidence'>[], current: ShardAccount, pin: string, splitDepth?: 8) {
  const sorted = rows.map(row => ({ evidence: row.evidence, ...verifyOrderTransaction(row.evidence) })).sort((a,b) => a.tx.lt < b.tx.lt ? -1 : 1);
  const unavailable = () => { throw new ProductEvidenceError(503,'upstream_unavailable'); };
  if (!sorted.length || current.account?.storage.state.type !== 'frozen') return unavailable();
  const fromFirst = sorted[0].tx.prevTransactionLt === 0n && sorted[0].tx.prevTransactionHash === 0n;
  if (!fromFirst && sorted[0].before.account?.storage.state.type !== 'active') return unavailable();
  const account = current.account.addr.toRawString();
  for (let index=0; index<sorted.length; index++) {
    const row=sorted[index],previous=sorted[index-1];
    if (row.evidence.account!==account || previous && (row.tx.prevTransactionLt!==previous.tx.lt || row.tx.prevTransactionHash!==BigInt('0x'+previous.hash)
      || !Cell.fromBase64(row.evidence.beforeShardAccountBoc).equals(Cell.fromBase64(previous.evidence.afterShardAccountBoc)))) unavailable();
  }
  if (!beginCell().store(storeShardAccount(current)).endCell().equals(Cell.fromBase64(sorted.at(-1)!.evidence.afterShardAccountBoc))) unavailable();
  let commitment: bigint | null = null;
  for (let index=0; index<sorted.length; index++) for (const [side,shard] of [sorted[index].before,sorted[index].after].entries()) {
    const state = shard.account?.storage.state;
    if (state?.type === 'active') { activeOrderAccount(shard,pin,splitDepth); commitment=BigInt('0x'+beginCell().store(storeStateInit(state.state)).endCell().hash().toString('hex')); }
    else if (state?.type === 'frozen') { if (commitment === null || state.stateHash !== commitment) throw new ProductEvidenceError(503,'upstream_unavailable'); }
    else if (!fromFirst || index !== 0 || side !== 0 || shard.lastTransactionLt !== 0n) throw new ProductEvidenceError(503,'upstream_unavailable');
  }
  if (commitment === null || current.account.storage.state.stateHash !== commitment) throw new ProductEvidenceError(503,'upstream_unavailable');
}

/** Transport original physical boundaries only. Current product code pins and
 * the exact resolved owner dispatch restrict the graph; browser verification
 * still decides business acceptance and actual independent token delivery. */
export async function collectProductPhysicalGraph(source: ChainSource, store: PhysicalEvidenceStore, head: ChainHead,
  input: { owner: string; target: string; body: Cell; dispatch: ProductDispatch; pins: ReadonlyMap<string, string>;
    includeAccounts?: readonly string[]; historyOnlyAccounts?: readonly string[]; historyLimit?: number; reader?: ReturnType<typeof createPhysicalEvidenceReader>;
    activity?: { manifest: RuntimeReleaseManifest; sources: string[] };
    /** Shared accounts of the product. When one of them sent the message a returned row consumed (a retried
     * delivery or a claim payout credited to the owner's wallet), its sending transaction is returned too,
     * and so on back through product accounts. Each is found at its own block, never by walking the account. */
    products?: readonly string[];
    /** Product accounts whose own chain is returned whole between a bounce this operation sent them and the
     * latest returned row of that account (the web requires that owed-liability interval to be gap-free). */
    continuity?: readonly string[];
    /** The release's T3 wallet and T3WalletRecord code hashes. When both are set, a T3 wallet's retry of a delivery
     * that a causal row sent is followed like the original delivery (the rule is at the walk below). */
    t3WalletCodeHash?: string;
    t3WalletRecordHash?: string;
    /** Set when the rows are returned: collection stops with evidence_too_large as soon as the selected rows alone
     * exceed this many JSON bytes, since reading on cannot make the answer fit. */
    answerBytes?: number;
    /** Canonical wallets derived from release-pinned v2.1 minter and wallet code, with split depth 8. */
    v21Wallets?: ReadonlySet<string>;
    onCausal?: (row: PhysicalBoundary) => void; allowFrozenPins?: ReadonlySet<string>;
    /** Transactions outside the owner's message graph that settled this operation (a keeper's transaction that consumed
     * its pending admission), found from the rows collected so far. Each is returned and walked like a causal row. */
    settledBy?: (rows: readonly PhysicalBoundary[], reader: ReturnType<typeof createPhysicalEvidenceReader>) => Promise<readonly PhysicalBoundary[]> }, signal?: AbortSignal): Promise<ProductPhysicalGraph> {
  const limits = PRODUCT_EVIDENCE_LIMITS, reader = input.reader ?? createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: limits.newTransactions });
  const gaps: PhysicalGap[] = [], histories = new Map<string, PhysicalBoundary[]>(), selected = new Map<string, PhysicalBoundary>();
  const historyLimit=input.historyLimit??limits.history;
  if(!Number.isSafeInteger(historyLimit)||historyLimit<1||historyLimit>10000||historyLimit>limits.history&&!input.historyOnlyAccounts?.length)throw new ProductEvidenceError(503,'upstream_unavailable');
  const fullHistory=(account:string)=>!!input.historyOnlyAccounts?.includes(account);
  const splitDepth = (account:string) => input.v21Wallets?.has(account) ? 8 as const : undefined;
  let remaining = historyLimit - 1, edges = 0, rowBytes = 0;
  const checked = new Map<PhysicalBoundary, ReturnType<typeof verifyOrderTransaction>>();
  const tx = (row: PhysicalBoundary) => { let result = checked.get(row); if (!result) { result = verifyOrderTransaction(row.evidence); checked.set(row, result); } return result; };
  const messageHashes = new Map<Cell, string>();
  const messageHash = (cell: Cell) => {
    let hash = messageHashes.get(cell); if (!hash) { hash = canonicalPhysicalMessage(cell).hash().toString('hex'); messageHashes.set(cell, hash); } return hash;
  };
  const key = (row: PhysicalBoundary) => `${row.evidence.account}:${tx(row).tx.lt}:${tx(row).hash}`;
  const add = (row: PhysicalBoundary) => {
    if (selected.has(key(row))) return true;
    if (selected.size >= limits.transactions) { gaps.push({ code: 'returned_transaction_limit', account: row.evidence.account }); return false; }
    if (input.answerBytes !== undefined && (rowBytes += evidenceRowBytes(row.evidence) + 1) > input.answerBytes) throw new ProductEvidenceError(422, 'evidence_too_large');
    selected.set(key(row), row); return true;
  };
  const history = async (account: string) => {
    if (histories.has(account)) return histories.get(account)!;
    if (histories.size >= limits.accounts) { gaps.push({ code: 'related_account_limit', account }); return []; }
    histories.set(account, []);
    if (remaining <= 0) { gaps.push({ code: 'history_transaction_limit', account }); return []; }
    try {
      const state = await reader.current(account), pin = input.pins.get(account);
      const currentShard = orderShard(state.shardAccountBoc!, account).shard;
      const frozen = currentShard.account?.storage.state.type === 'frozen' && input.allowFrozenPins?.has(account) && fullHistory(account);
      if (pin && !frozen) activeOrderAccount(currentShard, pin, splitDepth(account));
      // An included owner account only needs its uninterrupted current-to-dispatch
      // interval. A frozen pinned account is read back past the dispatch to a
      // transaction whose original before-state is active (normally the one that
      // froze it), which commits its frozen state: never to its initialization.
      const beforeDispatch = (row: PhysicalBoundary) => tx(row).tx.prevTransactionLt < BigInt(input.dispatch.lt);
      const result = await reader.history(account, state, remaining, !fullHistory(account) ? beforeDispatch
        : frozen ? row => beforeDispatch(row) && tx(row).before.account?.storage.state.type === 'active' : undefined); remaining -= result.rows.length;
      gaps.push(...result.gaps); if (!result.complete) gaps.push({ code: 'complete_history_unavailable', account });
      if (pin && frozen) { if (!result.complete) throw new ProductEvidenceError(503, 'upstream_unavailable'); verifyFrozenProductHistory(result.rows, currentShard, pin, splitDepth(account)); }
      if (pin) for (const row of result.rows) for (const shard of [tx(row).before, tx(row).after]) {
        if (shard.account?.storage.state.type === 'active') activeOrderAccount(shard, pin, splitDepth(account));
      }
      histories.set(account, result.rows); return result.rows;
    } catch (error) { if (signal?.aborted) throw error; gaps.push({ code: 'current_or_historical_account_unavailable', account }); return []; }
  };
  const finish = () => {
    signal?.throwIfAborted(); assertFreshHeadTime(head.utime);
    const unique = [...new Map(gaps.map(g => [JSON.stringify(g), g])).values()];
    return { coverage: { complete: unique.length === 0, gaps: unique.length <= limits.gaps ? unique
      : [...unique.slice(0, limits.gaps - 1), { code: 'coverage_gap_limit', account: input.target }] }, transactions: [...selected.values()].map(row => row.evidence) };
  };
  let dispatch: PhysicalBoundary;
  try { dispatch = await reader.exact(input.owner, input.dispatch.lt, input.dispatch.hash); }
  catch (error) { if (signal?.aborted) throw error; gaps.push({ code: 'original_owner_dispatch_unavailable', account: input.owner, lt: input.dispatch.lt }); return finish(); }
  const sent = [...tx(dispatch).outgoing.values()].filter(cell => {
    const message = loadMessage(cell.beginParse()); return message.info.type === 'internal' && !message.info.bounced
      && message.info.src.toRawString() === input.owner && message.info.dest.toRawString() === input.target
      && message.info.value.coins.toString() === input.dispatch.valueNano && message.body.equals(input.body);
  });
  if (!tx(dispatch).succeeded || sent.length !== 1) { gaps.push({ code: 'original_owner_dispatch_mismatch', account: input.owner, lt: input.dispatch.lt }); return finish(); }
  add(dispatch);
  // The owner's own accounts are returned from the current state back to the
  // dispatch, so later retry and claim credits to them are present. Shared
  // product accounts are never walked: their rows are found at the blocks that
  // hold them (consumer, sender) and their cost is the operation's own.
  for (const account of new Set([...(input.includeAccounts ?? []), ...(input.historyOnlyAccounts??[])]))
    for (const row of await history(account))if(!input.historyOnlyAccounts?.includes(account)||tx(row).tx.lt>=BigInt(input.dispatch.lt))add(row);
  const read = new Set([...(input.includeAccounts ?? []), ...(input.historyOnlyAccounts ?? [])]);
  const pinned = (row: PhysicalBoundary) => {
    const pin = input.pins.get(row.evidence.account);
    if (pin) for (const shard of [tx(row).before, tx(row).after]) if (shard.account?.storage.state.type === 'active') activeOrderAccount(shard, pin, splitDepth(row.evidence.account));
    return row;
  };
  /** The transaction of `account` that consumed `raw`, emitted by `row`. Accounts whose history this request
   * returns anyway are matched inside it; every other account is read at the block that holds the message. */
  const consumer = async (account: string, raw: Cell, row: PhysicalBoundary, unobserved: string, ambiguous: string, lt?: string): Promise<PhysicalBoundary | null> => {
    if (read.has(account)) {
      const wanted = messageHash(raw), matches = (await history(account)).filter(candidate => tx(candidate).tx.lt > tx(row).tx.lt
        && tx(candidate).incoming && messageHash(tx(candidate).incoming!) === wanted);
      if (matches.length === 1) return matches[0];
      gaps.push({ code: matches.length ? ambiguous : unobserved, account, ...(lt ? { lt } : {}) }); return null;
    }
    try { return pinned(await reader.consumer(account, raw, row)); }
    catch (error) {
      if (signal?.aborted) throw error;
      gaps.push(error instanceof PhysicalLookupGap ? { code: error.code === 'related_transaction_unobserved' ? unobserved : error.code === 'ambiguous_related_transaction' ? ambiguous : error.code, account, ...(lt ? { lt } : {}) }
        : { code: 'current_or_historical_account_unavailable', account });
      return null;
    }
  };
  const origin = await consumer(input.target, sent[0], dispatch, 'original_request_unobserved', 'ambiguous_original_request');
  if (!origin) return finish();
  const queue = [origin], followed = new Set<string>(), causal: PhysicalBoundary[] = [];
  let stopped = false;
  const walk = async () => { while (queue.length && !stopped) {
    signal?.throwIfAborted(); const row = queue.shift()!, id = key(row); if (followed.has(id)) continue;
    followed.add(id); if (!add(row)) { stopped = true; break; }
    causal.push(row); input.onCausal?.(row);
    for (const raw of tx(row).outgoing.values()) {
      if (++edges > limits.edges) { gaps.push({ code: 'message_edge_limit', account: row.evidence.account }); queue.length = 0; stopped = true; break; }
      if (edges % 16 === 0) { await new Promise<void>(resolve => setImmediate(resolve)); signal?.throwIfAborted(); }
      const message = loadMessage(raw.beginParse()); if (message.info.type !== 'internal') continue;
      if (input.activity && isPlatformActivityNotice(input.activity.manifest, message, row.evidence.account, input.activity.sources)) continue;
      const account = message.info.dest.toRawString();
      if (message.info.dest.workChain !== 0) { gaps.push({ code: 'related_workchain_unavailable', account }); continue; }
      const found = await consumer(account, raw, row, 'related_transaction_unobserved', 'ambiguous_related_transaction', message.info.createdLt.toString());
      if (found) queue.push(found);
    }
  } };
  await walk();
  // A failed T3 delivery is kept in its own T3WalletRecord account, which dispatches it again to the wallet
  // (T3_WALLET_DISPATCH) when retried; the retry's consumers (the destination wallet's credit, its transfer_notification
  // to a product account, what that transaction sends) are this operation's, as for the original delivery. A retry is
  // taken only from rows already returned (an owner or recipient wallet read back to the dispatch, or a product sender
  // below), only in an account running the release's T3 wallet code, only for a dispatch from an account the pins name
  // as a T3WalletRecord, only for the record of a delivery that a causal row of that account sent as its original
  // attempt, and only when it re-sends the same request to the same recipient and destination (a retry the owner
  // redirected is a recovery, not this delivery). Its consumers are
  // then found exactly like the original's (each at the block that holds the message, never a walk of a shared
  // account), within the same transaction, edge and answer limits.
  const deliveries = new Map<PhysicalBoundary, { attempt: ReturnType<typeof t3Attempt>; to: string } | null>();
  const delivery = (row: PhysicalBoundary) => {
    if (deliveries.has(row)) return deliveries.get(row)!;
    const sent: ({ attempt: ReturnType<typeof t3Attempt>; to: string } | null)[] = [];
    for (const raw of tx(row).outgoing.values()) {
      const message = loadMessage(raw.beginParse()); if (message.info.type !== 'internal' || message.body.isExotic) continue;
      const body = message.body.beginParse(); if (body.remainingBits < 32 || body.preloadUint(32) !== T3_WALLET_DELIVERY) continue;
      try { body.skip(32); const attempt = t3Attempt(body.loadRef()); body.endParse(); sent.push({ attempt, to: message.info.dest.toRawString() }); }
      catch { sent.push(null); }
    }
    const result = sent.length === 1 ? sent[0] : null; deliveries.set(row, result); return result;
  };
  const retryOfCausal = (row: PhysicalBoundary) => {
    const incoming = tx(row).incoming, state = tx(row).before.account?.storage.state;
    if (!tx(row).succeeded || followed.has(key(row)) || !incoming || state?.type !== 'active'
      || state.state.code?.hash().toString('hex') !== input.t3WalletCodeHash) return false;
    const message = loadMessage(incoming.beginParse());
    if (message.info.type !== 'internal' || message.info.bounced || message.body.isExotic || message.body.bits.length < 32
      || message.body.beginParse().preloadUint(32) !== T3_WALLET_DISPATCH
      || input.pins.get(message.info.src.toRawString()) !== input.t3WalletRecordHash) return false;
    const resent = delivery(row); if (!resent || resent.attempt.attempt === 0n) return false;
    return causal.some(original => {
      const first = original.evidence.account === row.evidence.account && tx(original).tx.lt === resent.attempt.originLt
        && tx(original).tx.lt < tx(row).tx.lt ? delivery(original) : null;
      return !!first && first.attempt.attempt === 0n && first.attempt.originLt === tx(original).tx.lt && first.to === resent.to
        && first.attempt.recipient === resent.attempt.recipient && t3SameRequest(first.attempt, resent.attempt);
    });
  };
  const followRetries = async (rows: Iterable<PhysicalBoundary>) => {
    if (!input.t3WalletCodeHash || !input.t3WalletRecordHash) return [];
    for (const row of rows) {
      if (!retryOfCausal(row)) continue;
      queue.push(row);
      // The record's own transaction that sent the dispatch: the retry command (RECORD_RETRY) and the record state
      // that admits this attempt, found at the block of the dispatch.
      const message = loadMessage(tx(row).incoming!.beginParse()), record = message.info.type === 'internal' ? message.info.src.toRawString() : '';
      try { if (!add(pinned(await reader.sender(record, row)))) break; }
      catch (error) {
        if (signal?.aborted || error instanceof ProductEvidenceError) throw error;
        gaps.push(error instanceof PhysicalLookupGap ? { code: error.code, account: record, ...(error.lt ? { lt: error.lt } : {}) } : { code: 'current_or_historical_account_unavailable', account: record });
      }
    }
    const before = causal.length; if (queue.length) await walk(); return causal.slice(before);
  };
  await followRetries([...selected.values()]);
  const products = new Set(input.products ?? []);
  // Senders in product accounts of every returned row: a retried delivery, a claim payout and its
  // product-side origin. Each lookup reads that account only around the block of the row it credits.
  const emitted = new Set([...selected.values()].flatMap(row => [...tx(row).outgoing.values()].map(messageHash)));
  for (let index = 0, rows = [...selected.values()]; index < rows.length; index++) {
    signal?.throwIfAborted();
    const incoming = tx(rows[index]).incoming; if (!incoming || emitted.has(messageHash(incoming))) continue;
    const message = loadMessage(incoming.beginParse()); if (message.info.type !== 'internal') continue;
    const account = message.info.src.toRawString(); if (!products.has(account)) continue;
    try {
      const found = pinned(await reader.sender(account, rows[index])); if (!add(found)) break;
      for (const cell of tx(found).outgoing.values()) emitted.add(messageHash(cell));
      rows.push(found);
      // A retry sent from a product wallet (a payout re-sent to a product account) continues the operation too.
      for (const walked of await followRetries([found])) for (const cell of tx(walked).outgoing.values()) emitted.add(messageHash(cell));
    }
    catch (error) {
      if (signal?.aborted || error instanceof ProductEvidenceError) throw error;
      gaps.push(error instanceof PhysicalLookupGap ? { code: error.code, account, ...(error.lt ? { lt: error.lt } : {}) } : { code: 'current_or_historical_account_unavailable', account });
    }
  }
  if (input.settledBy) {
    try { for (const row of await input.settledBy([...selected.values()], reader)) queue.push(pinned(row)); }
    catch (error) {
      if (signal?.aborted || error instanceof ProductEvidenceError) throw error;
      gaps.push(error instanceof PhysicalLookupGap ? { code: error.code, account: error.account, ...(error.lt ? { lt: error.lt } : {}) } : { code: 'settling_transaction_unavailable', account: input.target });
    }
    if (queue.length) { await walk(); await followRetries(causal); }
  }
  // A bounce this operation sent to a continuity account and every later transaction of that account up to
  // its latest returned row: the web accepts an owed-liability claim only over that gap-free interval.
  for (const account of input.continuity ?? []) {
    const own = [...selected.values()].filter(row => row.evidence.account === account).sort((a, b) => tx(a).tx.lt < tx(b).tx.lt ? -1 : 1);
    const bounce = own.find(row => { const m = tx(row).incoming && loadMessage(tx(row).incoming!.beginParse()); return !!m && m.info.type === 'internal' && m.info.bounced; });
    const latest = own.at(-1);
    if (!bounce || !latest || latest === bounce) continue;
    const floor = tx(bounce).tx.lt;
    const interval = await reader.history(account, { shardAccountBoc: latest.evidence.afterShardAccountBoc } as AccountStateResponse, limits.transactions,
      row => tx(row).tx.lt <= floor);
    gaps.push(...interval.gaps); if (!interval.complete) gaps.push({ code: 'continuity_interval_unavailable', account, lt: floor.toString() });
    for (const row of interval.rows) if (!add(pinned(row))) break;
  }
  return finish();
}
/** An operation's evidence is returned whole or refused with evidence_too_large (see evidenceSize.ts); its size comes
 * from the envelope and each row's length, never from serialising the answer. */
export function boundProductResponse<T extends ProductPhysicalGraph>(response: T): T {
  if (evidenceAnswerBytes(response) > PRODUCT_EVIDENCE_LIMITS.bytes) throw new ProductEvidenceError(422, 'evidence_too_large');
  return response;
}

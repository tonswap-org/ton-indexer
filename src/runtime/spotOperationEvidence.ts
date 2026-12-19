import { debtAccountAddress, debtAccountCode, readDebtAccount } from './debtAccount';
import { productRecoveryChild } from '../ledger/currentRecoveryPayments';
import { decodeLaunchOwedCredited, verifyLaunchOwedCredit } from '../ledger/currentLaunchpadRecovery';
import { readHolderLedger } from './currentOwedState';
import { orderCreationKey, readOrderInit } from '../orders/factoryQueue';
import { Address, Cell, beginCell, contractAddress, loadMessage, storeStateInit } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { AccountStateResponse, ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { createJettonWalletReader } from '../data/jettonWallet';
import { activeOrderAccount, orderCell, orderShard, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { canonicalOrderTerms, parseOrderTerms, decodeOrderFactoryData, matchesOrderFactoryIdentity, decodeOrderState, orderInitialData } from '../orders/state';
import { canonicalPhysicalMessage, createPhysicalEvidenceReader, PhysicalLookupGap, type PhysicalBoundary, type PhysicalEvidenceStore, type PhysicalGap } from './physicalEvidence';
import { SpotEvidenceError, type ParsedDirectSpotOperationRequest, type ParsedRouteSpotOperationRequest, type ParsedSpotOperationRequest } from './spotOperationRequest';
import { collectSpotRouteEvidence, type CurrentSpotRouteEvidence } from './spotRouteEvidence';
import { assertPoolIdentity, isPlatformActivityNotice, SPOT_EVIDENCE_LIMITS } from './spotEvidenceIdentity';
import { packEvidenceCells, unpackEvidenceCells, type PackedTransactions } from './evidenceCells';
export { assertPoolIdentity, SPOT_EVIDENCE_LIMITS } from './spotEvidenceIdentity';

type PinnedAccount = { address: string; codeBoc: string; dataBoc: string };
type CommonEvidence = { schema: 'tonswap-spot-operation-evidence-v1'; releaseId: string; manifestHash: string;
  asOf: { masterchainSeqno: number; unixTime: number; blockRootHash: string };
  coverage: { complete: boolean; gaps: PhysicalGap[] }; pool: PinnedAccount;
  accounts: Array<{ address: string; shardAccountBoc: string }>; transactions: OrderTransactionEvidence[] };
type CollectedSpotOperationEvidence = CommonEvidence & (
  { request: { kind: 'direct'; owner: string; bodyHash: string }; wallets: { pay: string; receive: string; poolPay: string; poolReceive: string } }
  | { request: { kind: 'order-create'; owner: string; nonce: string; termsHash: string }; factory: PinnedAccount; order: PinnedAccount }
  | { request: { kind: 'order-settlement'; owner: string; nonce: string; termsHash: string; fundingBodyHash: string | null };
    factory: PinnedAccount; order: PinnedAccount; absentAccounts: string[];
    wallets: { ownerPay: string; ownerReceive: string; orderPay: string; poolPay: string; poolReceive: string } });
/** On the wire the original transactions travel packed: one BOC of distinct cells and rows of leaf indices. */
type Packed<T> = T extends unknown ? Omit<T, 'transactions'> & PackedTransactions : never;
type SinglePoolSpotOperationEvidence = Packed<CollectedSpotOperationEvidence>;
export type CurrentSpotOperationEvidence = SinglePoolSpotOperationEvidence | CurrentSpotRouteEvidence;
/** The original rows of a response, unpacked for in-process readers. */
export function spotEvidenceTransactions(response: CurrentSpotOperationEvidence): OrderTransactionEvidence[] {
  return response.schema === 'tonswap-spot-route-evidence-v1' ? response.transactions : unpackEvidenceCells(response);
}
const unavailable = () => new SpotEvidenceError(503, 'upstream_unavailable');
function pinnedAccount(address: string, state: AccountStateResponse, hash: string): PinnedAccount {
  if (!state.shardAccountBoc) throw unavailable();
  const active = activeOrderAccount(orderShard(state.shardAccountBoc, address).shard, hash);
  return { address, codeBoc: active.code.toBoc().toString('base64'), dataBoc: active.data.toBoc().toString('base64') };
}

/** Returns original physical facts and their current authenticated boundary.
 * The browser independently decides whether a swap delivered or an order was
 * initialized; events and mutable accounting never become settlement labels. */
/** A pool's debt record `entry` for debt `id` is its own when the same transaction logged exactly one OwedCredited of
 * it and moved the pool's debt journal from `before` to `after` by exactly that entry (next id, slot total, journal hash),
 * read against the release's pool identity and peers. */
export function isPoolDeferredDebt(manifest: RuntimeReleaseManifest, pool: string, before: Cell, after: Cell, logs: readonly Cell[], id: bigint, entry: Cell) {
  try {
    const credited = logs.filter(body => !body.isExotic && body.bits.length >= 32 && body.beginParse().preloadUint(32) === 0x4a4f5743);
    if (credited.length !== 1) return false;
    const log = decodeLaunchOwedCredited(credited[0]);
    if (log.id !== id || log.reason === 255) return false;
    const ledger = (data: Cell) => ({ debtJournal: readHolderLedger(data, 'DlmmPool', manifest, pool) });
    verifyLaunchOwedCredit(ledger(before), ledger(after), log, entry);
    return true;
  } catch { return false; }
}

export async function collectSpotOperationEvidence(manifest: RuntimeReleaseManifest, source: ChainSource,
  store: PhysicalEvidenceStore, parsed: ParsedSpotOperationRequest, signal?: AbortSignal): Promise<CurrentSpotOperationEvidence> {
  if (parsed.request.kind === 'route') return collectSpotRouteEvidence(manifest, source, store, parsed as ParsedRouteSpotOperationRequest, signal);
  if (`ton:${source.network}` !== manifest.network) throw unavailable();
  signal?.throwIfAborted();
  const head = await source.head({ signal }); assertFreshHeadTime(head.utime);
  const limits = SPOT_EVIDENCE_LIMITS, reader = createPhysicalEvidenceReader(source, store, head,
    { signal, newTransactions: limits.newTransactions, lookups: limits.lookups, window: limits.lookupWindow });
  const states = new Map<string, AccountStateResponse>(), histories = new Map<string, PhysicalBoundary[]>(), gaps: PhysicalGap[] = [];
  let remaining = limits.historyTransactions;
  const verified = new Map<PhysicalBoundary, ReturnType<typeof verifyOrderTransaction>>();
  const checked = (row: PhysicalBoundary) => {
    let result = verified.get(row); if (!result) { result = verifyOrderTransaction(row.evidence); verified.set(row, result); }
    return result;
  };
  const rowId = (row: PhysicalBoundary) => { const tx = checked(row); return `${row.evidence.account}:${tx.tx.lt}:${tx.hash}`; };
  const messageHashes = new Map<Cell, string>();
  const messageHash = (cell: Cell) => {
    let hash = messageHashes.get(cell); if (!hash) { hash = canonicalPhysicalMessage(cell).hash().toString('hex'); messageHashes.set(cell, hash); }
    return hash;
  };
  const sameMessage = (a: Cell, b: Cell) => messageHash(a) === messageHash(b);
  const current = async (address: string) => {
    let state = states.get(address);
    if (!state) {
      if (states.size >= limits.accounts) throw unavailable();
      state = await reader.current(address); states.set(address, state);
    }
    return state;
  };
  /** Complete history of one of the operation's own accounts (the order and its input wallet). */
  const history = async (address: string) => {
    const cached = histories.get(address); if (cached) return cached;
    if (remaining <= 0) { gaps.push({ code: 'history_transaction_limit', account: address }); return []; }
    try {
      const collected = await reader.history(address, await current(address), remaining);
      remaining -= collected.rows.length; histories.set(address, collected.rows); gaps.push(...collected.gaps);
      if (!collected.complete) gaps.push({ code: 'anchored_history_incomplete', account: address });
      return collected.rows;
    } catch (error) { if (signal?.aborted) throw error; gaps.push({ code: 'current_account_unavailable', account: address }); return []; }
  };
  /** A block-anchored lookup; a lookup that cannot finish becomes a coverage gap. */
  const lookup = async (run: () => Promise<PhysicalBoundary>, code: string, account: string, lt?: string): Promise<PhysicalBoundary | null> => {
    try { return await run(); } catch (error) {
      if (signal?.aborted) throw error;
      gaps.push(error instanceof PhysicalLookupGap ? { code: error.code, account: error.account, ...(error.lt ? { lt: error.lt } : {}) } : { code, account, ...(lt ? { lt } : {}) });
      return null;
    }
  };
  const consumers = new Map<string, PhysicalBoundary | null>();
  /** The transaction of `address` that consumed `cell`, which `row` emitted. */
  const consumer = async (address: string, cell: Cell, row: PhysicalBoundary) => {
    const id = `${address}:${messageHash(cell)}`;
    if (!consumers.has(id)) consumers.set(id, await lookup(() => reader.consumer(address, cell, row), 'related_transaction_unobserved', address));
    const found = consumers.get(id) ?? null;
    return found && checked(found).tx.lt > checked(row).tx.lt ? found : null;
  };
  const pool = pinnedAccount(parsed.market.pool, await current(parsed.market.pool), manifest.templates.DlmmPool);
  await assertPoolIdentity(manifest, source, head, parsed.market, signal);
  const common: CommonEvidence = { schema: 'tonswap-spot-operation-evidence-v1', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash,
    asOf: { masterchainSeqno: head.seqno, unixTime: head.utime, blockRootHash: head.rootHashHex },
    coverage: { complete: false, gaps }, pool, accounts: [], transactions: [] };
  const finish = (collected: CollectedSpotOperationEvidence): SinglePoolSpotOperationEvidence => {
    signal?.throwIfAborted(); assertFreshHeadTime(head.utime);
    const unique = [...new Map(gaps.map(gap => [JSON.stringify(gap), gap])).values()];
    collected.coverage.gaps = unique.length <= limits.gaps ? unique : [...unique.slice(0, limits.gaps - 1), { code: 'coverage_gap_limit', account: pool.address }];
    collected.coverage.complete = collected.coverage.gaps.length === 0;
    collected.accounts = [...states].map(([address, state]) => ({ address, shardAccountBoc: state.shardAccountBoc! }));
    const { transactions, ...rest } = collected;
    const response = { ...rest, ...packEvidenceCells(transactions) } as SinglePoolSpotOperationEvidence;
    // Returned whole or refused with evidence_too_large (see evidenceSize.ts), never truncated.
    if (Buffer.byteLength(JSON.stringify(response)) > limits.responseBytes) throw new SpotEvidenceError(422, 'evidence_too_large');
    return response;
  };
  if (parsed.request.kind === 'direct') {
    // TypeScript does not narrow a union through a nested discriminant.
    const direct = parsed as ParsedDirectSpotOperationRequest, request = direct.request;
    const wallets = createJettonWalletReader({ source, tokens: manifest.tokens.map(token => ({ master: token.root, masterCodeHash: token.masterCodeHash, walletCodeHash: token.walletCodeHash })) });
    const selected = await Promise.all([[request.payRoot, request.owner], [request.receiveRoot, request.owner],
      [request.payRoot, request.pool], [request.receiveRoot, request.pool]].map(([root, owner]) => wallets.wallet(root, owner, { at: head, signal })));
    if (selected.some(wallet => wallet.status === 'unavailable')) throw unavailable();
    const addresses = selected.map(wallet => wallet.wallet!);
    if (new Set(addresses).size !== 4 || addresses[0] !== request.sourceWallet) throw new SpotEvidenceError(400, 'bad_request');
    // A canonical unused receive wallet may never have existed. Genuine
    // dictionary absence has no original ShardAccount envelope to manufacture.
    // Every wallet reached by the physical graph still needs its actual history.
    await Promise.all([...new Set([request.owner, ...selected.filter(wallet => wallet.status === 'ok').map(wallet => wallet.wallet!)])].map(current));
    const response: CollectedSpotOperationEvidence = { ...common, request: { kind: 'direct', owner: request.owner, bodyHash: request.bodyHash },
      wallets: { pay: addresses[0], receive: addresses[1], poolPay: addresses[2], poolReceive: addresses[3] } };
    const isOrigin = (row: PhysicalBoundary) => {
      const message = checked(row).tx.inMessage;
      return message?.info.type === 'internal' && !message.info.bounced && message.info.src.toRawString() === request.owner
        && message.body.equals(direct.body) && message.info.value.coins.toString() === request.valueNano;
    };
    // The request names the source wallet's first hop; it is read at its own block, never searched from the head.
    const origin = await lookup(() => reader.exact(request.sourceWallet, request.dispatch.lt, request.dispatch.hash), 'original_request_unobserved', request.sourceWallet, request.dispatch.lt);
    if (!origin || !isOrigin(origin)) { if (origin) gaps.push({ code: 'original_request_unobserved', account: request.sourceWallet }); return finish(response); }
    const allowed = new Set([request.owner, request.pool, ...addresses]);
    const queue: PhysicalBoundary[] = [origin], chosen = new Map<string, PhysicalBoundary>();
    let edges = 0;
    while (queue.length) {
      signal?.throwIfAborted(); const row = queue.shift()!, id = rowId(row); if (chosen.has(id)) continue;
      if (chosen.size >= limits.returnedTransactions) { gaps.push({ code: 'returned_transaction_limit', account: row.evidence.account }); break; }
      chosen.set(id, row);
      for (const cell of checked(row).outgoing.values()) {
        if (++edges > limits.messageEdges) { gaps.push({ code: 'message_edge_limit', account: row.evidence.account }); queue.length = 0; break; }
        if (edges % 16 === 0) { await new Promise<void>(resolve => setImmediate(resolve)); signal?.throwIfAborted(); }
        const message = loadMessage(cell.beginParse()); if (message.info.type !== 'internal') continue;
        const address = message.info.dest.toRawString();
        if (isPlatformActivityNotice(manifest, message, row.evidence.account, [request.pool])) continue;
        if (!allowed.has(address)) { gaps.push({ code: 'related_account_outside_operation', account: address }); continue; }
        const next = await consumer(address, cell, row); if (next) queue.push(next);
      }
    }
    response.transactions = [...chosen.values()].map(row => row.evidence); return finish(response);
  }
  const creation = parsed as Exclude<ParsedSpotOperationRequest, { body: Cell }>, request = creation.request;
  const factoryPin = manifest.contracts.SpotOrderFactory!;
  const factory = pinnedAccount(request.factory, await current(request.factory), factoryPin.codeHash);
  const factoryState = decodeOrderFactoryData(orderCell(factory.dataBoc)), orderCode = factoryState.code;
  if (orderCode.isExotic || orderCode.hash().toString('hex') !== manifest.templates.SpotOrder
    || contractAddress(0, { code: orderCode, data: orderInitialData(Address.parse(request.factory), Address.parse(request.owner), BigInt(request.nonce)) }).toRawString() !== request.order)
    throw new SpotEvidenceError(400, 'bad_request');
  const order = pinnedAccount(request.order, await current(request.order), manifest.templates.SpotOrder);
  const currentOrder = decodeOrderState(orderCell(order.dataBoc));
  if (currentOrder.factory.toRawString() !== request.factory || currentOrder.owner.toRawString() !== request.owner || currentOrder.nonce.toString() !== request.nonce) throw unavailable();
  let response: CollectedSpotOperationEvidence;
  const absent = new Set<string>();
  if (request.kind === 'order-settlement') {
    const t3 = manifest.tokens.find(token => token.symbol === 'T3')!, x = manifest.tokens.find(token => token.symbol === parsed.market.symbol)!;
    const receiveRoot = request.inputRoot === t3.root ? x.root : t3.root;
    const wallets = createJettonWalletReader({ source, tokens: manifest.tokens.map(token => ({ master: token.root, masterCodeHash: token.masterCodeHash, walletCodeHash: token.walletCodeHash })) });
    const selected = await Promise.all([[request.inputRoot, request.owner], [receiveRoot, request.owner], [request.inputRoot, request.order],
      [request.inputRoot, request.pool], [receiveRoot, request.pool]].map(([root, owner]) => wallets.wallet(root, owner, { at: head, signal })));
    if (selected.some(wallet => wallet.status === 'unavailable')) throw unavailable();
    const [ownerPay, ownerReceive, orderPay, poolPay, poolReceive] = selected.map(wallet => wallet.wallet!);
    if (new Set([ownerPay, ownerReceive, orderPay, poolPay, poolReceive]).size !== 5
      || request.funding && request.funding.sourceWallet !== ownerPay) throw new SpotEvidenceError(400, 'bad_request');
    response = { ...common, request: { kind: 'order-settlement', owner: request.owner, nonce: request.nonce,
      termsHash: request.termsHash, fundingBodyHash: request.funding?.bodyHash ?? null }, factory, order,
      wallets: { ownerPay, ownerReceive, orderPay, poolPay, poolReceive }, absentAccounts: [] };
    await current(request.owner);
    for (const selectedWallet of selected) {
      if (selectedWallet.status === 'ok') { await current(selectedWallet.wallet); continue; }
      const address = selectedWallet.wallet!, state = await source.getAccountState(address, { at: head, signal });
      if (state.shardAccountBoc) { await current(address); continue; }
      if (state.provenAbsent === true && state.anchor && state.anchor.genUtime <= head.utime && state.accountState === 'uninitialized'
        && state.balance === '0' && state.codeBoc === null && state.dataBoc === null && state.lastTxLt === undefined && state.lastTxHash === undefined)
        absent.add(address);
      else gaps.push({ code: 'current_wallet_absence_unproven', account: address });
    }
    response.absentAccounts = [...absent];
  } else response = { ...common, request: { kind: 'order-create', owner: request.owner, nonce: request.nonce, termsHash: request.termsHash }, factory, order };
  const isInitialization = (row: PhysicalBoundary) => {
    const tx = checked(row), message = tx.tx.inMessage;
    if (!tx.succeeded || message?.info.type !== 'internal' || message.info.bounced || message.info.src.toRawString() !== request.factory
      || message.body.bits.length < 32 || message.body.beginParse().preloadUint(32) !== 0x4f494e49) return false;
    const before = tx.before.account?.storage.state;
    return !before || before.type === 'uninit' || before.type === 'active' && !!before.state.data && before.state.data.equals(orderInitialData(Address.parse(request.factory), Address.parse(request.owner), BigInt(request.nonce)));
  };
  const childHistory = await history(request.order), child = childHistory.find(isInitialization);
  if (!child) { gaps.push({ code: 'original_initialization_unobserved', account: request.order }); return finish(response); }
  // The factory transaction that initialized the order is the sender of the child's initialization,
  // read at the child's block; the factory's later traffic is never walked.
  const origin = await lookup(() => reader.sender(request.factory, child), 'original_creation_unobserved', request.factory);
  if (!origin) return finish(response);
  try {
    const tx = checked(origin), message = tx.tx.inMessage;
    if (!tx.succeeded || message?.info.type !== 'internal' || message.info.bounced || message.info.src.toRawString() !== request.owner) throw unavailable();
    const body = message.body.beginParse(); if (body.loadUint(32) !== 0x4f435254) throw unavailable();
    const query = body.loadUintBig(64); if (body.loadUintBig(64).toString() !== request.nonce || !body.loadRef().equals(creation.termsCell)) throw unavailable(); body.endParse();
    const actual = canonicalOrderTerms(creation.termsCell, Address.parse(request.owner), tx.tx.now);
    const terms = parseOrderTerms(actual), automated = terms.executor?.toRawString() === request.factory;
    const factoryCodeHash = manifest.contracts.SpotOrderFactory!.codeHash;
    const key = orderCreationKey(activeOrderAccount(tx.before, factoryCodeHash).data, activeOrderAccount(tx.after, factoryCodeHash).data,
      automated, terms.startAt, Address.parse(request.order));
    readOrderInit(checked(child).tx.inMessage!.body.beginParse(), query, key, actual);
    const c = checked(child), delivered = c.tx.inMessage!;
    const expectedInit = { code: orderCode, data: orderInitialData(Address.parse(request.factory), Address.parse(request.owner), BigInt(request.nonce)) };
    if (!delivered.init || !beginCell().store(storeStateInit(delivered.init)).endCell().equals(beginCell().store(storeStateInit(expectedInit)).endCell())
      || c.tx.lt <= tx.tx.lt) throw unavailable();
    const before = c.before.account?.storage.state;
    if (before?.type === 'active' && !activeOrderAccount(c.before, manifest.templates.SpotOrder).data.equals(expectedInit.data)) throw unavailable();
    const initializedOrder = decodeOrderState(activeOrderAccount(c.after, manifest.templates.SpotOrder).data);
    if (initializedOrder.factory.toRawString() !== request.factory || initializedOrder.owner.toRawString() !== request.owner
      || initializedOrder.nonce.toString() !== request.nonce || initializedOrder.state !== 1
      || initializedOrder.executedSlices !== 0 || initializedOrder.execId !== 0 || initializedOrder.closeReason !== 0
      || initializedOrder.attemptAt !== 0 || initializedOrder.lastExecutedAt !== 0 || initializedOrder.queuedKey !== key || initializedOrder.misses !== 0 || initializedOrder.cancelRequested !== (automated && key === 0n)
      || initializedOrder.refundSeen || initializedOrder.refundKind !== 0 || initializedOrder.refusal !== 0
      || initializedOrder.inputWallet || initializedOrder.keeper || initializedOrder.prevKeeper
      || !initializedOrder.termsCell?.equals(actual) || !currentOrder.termsCell?.equals(actual)) throw unavailable();
    for (const shard of [tx.before, tx.after]) if (!matchesOrderFactoryIdentity(activeOrderAccount(shard, factoryPin.codeHash).data, factoryState)) throw unavailable();
    response.transactions = [origin.evidence, child.evidence];
  } catch { gaps.push({ code: 'creation_request_mismatch', account: request.factory }); }
  if (request.kind === 'order-settlement' && response.request.kind === 'order-settlement') {
    const settlement = response as Extract<CollectedSpotOperationEvidence, { absentAccounts: string[] }>;
    // Include every original order and input-wallet state transition. Sparse
    // events and a closed getter are never a substitute for this whole history.
    const inputHistory = absent.has(settlement.wallets.orderPay) ? [] : await history(settlement.wallets.orderPay);
    const pending = [...childHistory, ...inputHistory, origin], chosen = new Map<string, PhysicalBoundary>();
    for (const [index, attempt] of request.creations.entries()) {
      const row = await lookup(() => reader.exact(request.factory, attempt.lt, attempt.hash), 'original_creation_dispatch_unobserved', request.factory, attempt.lt);
      const input = row && checked(row).tx.inMessage;
      if (row && input?.info.type === 'internal' && !input.info.bounced && input.info.src.toRawString() === request.owner
        && input.info.value.coins.toString() === attempt.valueNano && 'creationBodies' in creation && input.body.equals(creation.creationBodies[index])) {
        try {
          for (const boundary of [checked(row).before, checked(row).after])
            if (!matchesOrderFactoryIdentity(activeOrderAccount(boundary, factoryPin.codeHash).data, factoryState)) throw unavailable();
          pending.push(row);
          continue;
        } catch { /* A cursor cannot authorize a different factory implementation. */ }
      }
      if (row) gaps.push({ code: 'original_creation_dispatch_unobserved', account: request.factory, lt: attempt.lt });
    }
    if (request.funding) {
      const funding = request.funding, parsedFunding = 'fundingBody' in creation ? creation.fundingBody : null;
      const funded = await lookup(() => reader.exact(funding.sourceWallet, funding.lt, funding.hash), 'original_funding_dispatch_unobserved', funding.sourceWallet, funding.lt);
      const message = funded ? checked(funded).tx.inMessage : null;
      if (funded && message?.info.type === 'internal' && !message.info.bounced && message.info.src.toRawString() === request.owner
        && message.info.value.coins.toString() === funding.valueNano && parsedFunding && message.body.equals(parsedFunding)) pending.push(funded);
      else if (funded) gaps.push({ code: 'original_funding_dispatch_unobserved', account: funding.sourceWallet, lt: funding.lt });
    }
    const authorities = new Map<string, PhysicalBoundary>();
    if (manifest.schema === 'tonswap-release-v2') {
      // Settlement includes the original wallet approvals even when creation and funding
      // shared one wallet transaction. Unrelated messages in the same batch stay outside the order.
      const approved = pending.filter(row => {
        const info = checked(row).tx.inMessage?.info;
        return info?.type === 'internal' && !info.bounced && info.src.toRawString() === request.owner;
      });
      // Each approval and each poke is anchored at its sender: the sender's last transaction before the
      // message, read below the sender's proven state in the receiving block.
      const retainSender = async (row: PhysicalBoundary, account: string, code: string) => {
        const dispatch = await lookup(() => reader.sender(account, row), code, account, String(checked(row).tx.lt));
        if (dispatch && checked(dispatch).succeeded) authorities.set(rowId(dispatch), dispatch);
        else if (dispatch) gaps.push({ code, account, lt: String(checked(row).tx.lt) });
      };
      for (const row of approved) await retainSender(row, request.owner, 'original_wallet_approval_unobserved');
      for (const row of childHistory) {
        const message = checked(row).tx.inMessage;
        if (message?.info.type !== 'internal' || message.info.bounced || message.info.src.toRawString() !== request.factory
          || message.body.bits.length < 32 || message.body.beginParse().preloadUint(32) !== 0x4f504f4b) continue;
        await retainSender(row, request.factory, 'original_order_poke_unobserved');
      }
    }
    const allowed = new Set([request.owner, request.factory, request.order, request.pool, request.inputRoot,
      ...Object.values(settlement.wallets)]);
    const recordHash = manifest.templates.T3WalletRecord;
    if (recordHash && request.inputRoot === manifest.contracts.T3Hub?.address) {
      for (const row of inputHistory) {
        const tx = checked(row);
        if (!tx.succeeded) continue;
        for (const message of tx.tx.outMessages.values()) {
          const record = productRecoveryChild(message, [], [settlement.wallets.orderPay], undefined, recordHash, request.order);
          if (!record) continue;
          activeOrderAccount(tx.before, manifest.templates.T3Wallet);
          activeOrderAccount(tx.after, manifest.templates.T3Wallet);
          allowed.add(record.account);
          if (allowed.size > limits.accounts) throw unavailable();
        }
      }
    }
    // Current peers and historical permissionless executors come only from
    // this pinned child's authenticated state, never request expansion fields.
    for (const keeper of [currentOrder.keeper, currentOrder.prevKeeper, creation.terms.executor]) if (keeper) allowed.add(keeper.toRawString());
    for (const row of childHistory) {
      try {
        const tx = checked(row), message = tx.tx.inMessage;
        if (!tx.succeeded || message?.info.type !== 'internal' || message.info.bounced || message.info.src.workChain !== 0) continue;
        const body = message.body.beginParse(), op = body.loadUint(32); body.loadUintBig(64);
        if (op === 0x4f455845) body.loadCoins(); else if (op !== 0x4f434c53) continue;
        body.endParse();
        const before = decodeOrderState(activeOrderAccount(tx.before, manifest.templates.SpotOrder).data);
        const after = decodeOrderState(activeOrderAccount(tx.after, manifest.templates.SpotOrder).data);
        if (![before, after].every(state => state.factory.toRawString() === request.factory
          && state.owner.toRawString() === request.owner && state.nonce.toString() === request.nonce
          && state.termsCell?.equals(currentOrder.termsCell!))) continue;
        const sender = message.info.src;
        if (op === 0x4f455845 && before.state === 1 && after.state === 2 && !before.cancelRequested
          && after.execId === before.execId + 1 && after.executedSlices === before.executedSlices
          && after.keeper?.equals(sender) && after.prevKeeper?.toRawString() === before.keeper?.toRawString()
          && (!creation.terms.executor || creation.terms.executor.equals(sender) || sender.toRawString() === request.owner)) allowed.add(sender.toRawString());
        if (op === 0x4f434c53 && before.state !== 3 && after.state === 3 && after.closeReason === 3
          && tx.tx.now >= creation.terms.expiresAt) allowed.add(sender.toRawString());
      } catch { /* An unrelated or malformed input grants no graph identity. */ }
    }
    if (allowed.size > limits.accounts) throw unavailable();
    const unfundedAbsentRefund = (row: PhysicalBoundary, messageCell: Cell) => {
      try {
        const message = loadMessage(messageCell.beginParse());
        if (request.funding !== null || currentOrder.state !== 3 || currentOrder.executedSlices !== 0
          || row.evidence.account !== request.order || !checked(row).succeeded || message.info.type !== 'internal'
          || message.info.dest.toRawString() !== settlement.wallets.orderPay || !message.info.bounce || message.info.bounced) return false;
        for (const state of [checked(row).before, checked(row).after]) activeOrderAccount(state, manifest.templates.SpotOrder);
        const body = message.body.beginParse(); if (body.loadUint(32) !== 0x0f8a7ea5) return false; body.loadUintBig(64);
        if (body.loadCoins() !== creation.terms.amountIn || body.loadAddress().toRawString() !== request.owner
          || body.loadAddress().toRawString() !== request.owner || body.loadMaybeRef() || body.loadCoins() !== 0n) return false;
        if (body.loadBit()) { const payload = body.loadRef(); if (payload.bits.length || payload.refs.length || payload.isExotic) return false; } body.endParse();
        const bouncedBody = beginCell().storeUint(0xffffffff, 32)
          .storeBits(message.body.bits.substring(0, Math.min(256, message.body.bits.length))).endCell();
        return childHistory.filter(candidate => {
          const tx = checked(candidate), input = tx.tx.inMessage;
          return tx.tx.lt > checked(row).tx.lt && input?.info.type === 'internal' && input.info.bounced
            && input.info.src.toRawString() === settlement.wallets.orderPay && input.body.equals(bouncedBody);
        }).length === 1;
      } catch { return false; }
    };
    // A pool-originated opening belongs to this order only when reached from its causal transactions.
    // A later signed claim starts a new message chain on the same derived child.
    // A deferred opening (a refusal whose value funded neither a refund nor the account) carries no value or
    // StateInit: its account stays EMPTY until anyone repairs it from the pool's journal, and its delivery moves
    // nothing. It is the pool's own debt only with the pool's OwedCredited log and journal commitment in the same
    // transaction; the delivery is then not walked, and the account's later repair and claim are its own chain.
    const deferredOpenings = new Set<string>();
    const addPoolDebt = async (row:PhysicalBoundary, message:ReturnType<typeof loadMessage>, cell:Cell) => {
      const pin = manifest.templates.JettonOwedAccount;
      if (!pin || row.evidence.account !== request.pool || !checked(row).succeeded || message.info.type !== 'internal') return;
      const issued = productRecoveryChild(message, [request.pool], [], pin);
      const address = message.info.dest.toRawString();
      if (issued ? allowed.has(issued.account) : allowed.has(address)) return;
      const holder = Address.parse(request.pool);
      const opening = message.body.beginParse();
      if (message.body.isExotic || message.body.bits.length !== 96 || message.body.refs.length !== 1 || opening.loadUint(32) !== 0x4f574f50) return;
      const id = opening.loadUintBig(64), entry = opening.loadRef();
      opening.endParse();
      const record = entry.beginParse();
      const slot = record.loadUint(8), owner = record.loadAddress().toRawString();
      // The input slot is owed to the order (the slice's refund address), the output slot to the order's recipient.
      if (slot > 1 || owner !== (slot === creation.terms.sellIndex ? request.order : creation.terms.recipient.toRawString())) return;
      const poolBefore = activeOrderAccount(checked(row).before, manifest.templates.DlmmPool), poolState = activeOrderAccount(checked(row).after, manifest.templates.DlmmPool);
      const code = debtAccountCode(poolState.code, pin);
      if (debtAccountAddress(holder, id, code).toRawString() !== address || issued && issued.account !== address) return;
      if (!issued) {
        if (message.init || message.info.bounced || message.info.value.coins !== 0n || message.info.value.other?.size) return;
        const logs = [...checked(row).tx.outMessages.values()].flatMap(m => m.info.type === 'external-out' ? [m.body] : []);
        if (!isPoolDeferredDebt(manifest, request.pool, poolBefore.data, poolState.data, logs, id, entry)) return;
        deferredOpenings.add(messageHash(cell));
      }
      allowed.add(address);
      if (allowed.size > limits.accounts) throw unavailable();
      if (!issued) {
        // An account never repaired has no state: its proven absence at the head says nothing was claimed.
        const state = await source.getAccountState(address, { at: head, signal });
        if (!state.shardAccountBoc) {
          if (state.provenAbsent === true && state.anchor && state.anchor.genUtime <= head.utime && state.accountState === 'uninitialized'
            && state.balance === '0' && state.codeBoc === null && state.dataBoc === null && state.lastTxLt === undefined && state.lastTxHash === undefined)
            settlement.absentAccounts.push(address);
          else gaps.push({ code: 'current_account_unavailable', account: address });
          return;
        }
      }
      const rows = await history(address);
      for (const claim of rows) {
        const tx = checked(claim), input = tx.tx.inMessage;
        if (!tx.succeeded || tx.tx.lt <= checked(row).tx.lt || input?.info.type !== 'internal' || input.info.bounced
            || input.body.isExotic || input.body.bits.length < 32 || input.body.beginParse().preloadUint(32) !== 0x4f57434c) continue;
        const before = readDebtAccount(activeOrderAccount(tx.before, pin).data, holder, id);
        const after = readDebtAccount(activeOrderAccount(tx.after, pin).data, holder, id);
        if (before.phase !== 1 || after.phase !== 2 || !before.debt?.cell.equals(entry) || !after.debt?.cell.equals(entry)) continue;
        const signer = input.info.src.toRawString();
        const approval = await lookup(() => reader.sender(signer, claim), 'original_wallet_approval_unobserved', signer, String(tx.tx.lt));
        if (approval && checked(approval).succeeded) authorities.set(rowId(approval), approval);
        else if (approval) gaps.push({code:'original_wallet_approval_unobserved', account:signer, lt:String(tx.tx.lt)});
        pending.push(claim);
      }
    };
    let edges = 0;
    while (pending.length) {
      signal?.throwIfAborted(); const row = pending.shift()!, id = rowId(row); if (chosen.has(id)) continue;
      if (chosen.size >= limits.returnedTransactions) { gaps.push({ code: 'returned_transaction_limit', account: row.evidence.account }); break; }
      chosen.set(id, row);
      for (const cell of checked(row).outgoing.values()) {
        if (++edges > limits.messageEdges) { gaps.push({ code: 'message_edge_limit', account: row.evidence.account }); pending.length = 0; break; }
        if (edges % 16 === 0) { await new Promise<void>(resolve => setImmediate(resolve)); signal?.throwIfAborted(); }
        const message = loadMessage(cell.beginParse()); if (message.info.type !== 'internal') continue;
        const address = message.info.dest.toRawString();
        if (isPlatformActivityNotice(manifest, message, row.evidence.account, [request.pool, request.factory])) continue;
        if (manifest.schema === 'tonswap-release-v2' && row.evidence.account === request.factory
          && address === manifest.contracts.GasVault?.address && message.info.src.toRawString() === request.factory
          && !message.info.bounced && !message.info.bounce && !message.info.value.other?.size && !message.init
          && !message.body.isExotic && message.body.bits.length === 0 && message.body.refs.length === 0) continue;
        if (!allowed.has(address)) await addPoolDebt(row, message, cell);
        if (!allowed.has(address)) { gaps.push({ code: 'related_account_outside_operation', account: address }); continue; }
        if (deferredOpenings.has(messageHash(cell))) continue;
        if (absent.has(address)) {
          // Only a never-funded, zero-execution closed order may account for its
          // failed refund using proven current absence plus its original bounce.
          // This does not manufacture a failed wallet transaction or token credit.
          if (!unfundedAbsentRefund(row, cell)) gaps.push({ code: 'related_account_absent', account: address });
          continue;
        }
        // The order's own accounts are already complete; every other account is read at the blocks after the message.
        const own = histories.get(address);
        if (own) {
          const matches = own.filter(candidate => checked(candidate).tx.lt > checked(row).tx.lt && checked(candidate).incoming && sameMessage(cell, checked(candidate).incoming!));
          if (matches.length === 1) pending.push(matches[0]);
          else gaps.push({ code: matches.length ? 'ambiguous_related_transaction' : 'related_transaction_unobserved', account: address, lt: message.info.createdLt.toString() });
          continue;
        }
        const next = await consumer(address, cell, row); if (next) pending.push(next);
      }
    }
    for (const [id, authority] of authorities) {
      if (!chosen.has(id) && chosen.size >= limits.returnedTransactions) {
        gaps.push({ code: 'returned_transaction_limit', account: authority.evidence.account }); break;
      }
      chosen.set(id, authority);
    }
    settlement.transactions = [...chosen.values()].map(row => row.evidence);
  }
  return finish(response);
}

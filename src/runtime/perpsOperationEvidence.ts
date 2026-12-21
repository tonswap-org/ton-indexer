import { productRecoveryChild } from '../ledger/currentRecoveryPayments';
import { collectProductExecutionGraph } from './productExecutionEvidence';
import { consumesNativePerpsAdmission, currentPerpsBindingFromManifest, decodeNativePerpsRiskState, inspectNativePerpsEvidence, nativePerpsPendingAdmission, readBoundCurrentPerpsEngine, verifyCurrentPerpsTransaction } from '../ledger/currentPerpsProof';
import { decodePerpsPending, decodePerpsTrade, readPerpsEngineState, readPerpsEvents, PERPS_EVENT, type PerpsTrade } from '../ledger/perpsEngine';
import { beginCell, type Cell, type Transaction } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { createJettonWalletReader } from '../data/jettonWallet';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { createPhysicalEvidenceReader, PhysicalLookupGap, type PhysicalBoundary, type PhysicalEvidenceStore } from './physicalEvidence';
import { boundProductResponse, collectProductPhysicalGraph, productAddress, productCell, productDispatch, productUint,
  ProductEvidenceError, PRODUCT_EVIDENCE_LIMITS, requireProduct, type ProductDispatch, type ProductPhysicalGraph } from './productEvidence';
import { EVIDENCE_ANSWER_BYTES } from './evidenceSize';
export function perpsCheck(value: unknown): asserts value { if (!value) throw new ProductEvidenceError(503, 'upstream_unavailable'); }
const identity = <T>(read: () => T) => { try { return read(); } catch (error) { if (error instanceof ProductEvidenceError) throw error; throw new ProductEvidenceError(503, 'upstream_unavailable'); } };
/** Current PxStorage identity against the release, read by the ledger's one engine decoder. Business position
 * economics are proved separately from original transport boundaries, never by the current state alone. The pools
 * are the engine's own markets: the release's registered ones and every market listed since. */
export function readCurrentPerpsEngine(data: Cell, manifest: RuntimeReleaseManifest) {
  return identity(() => {
    const state = readBoundCurrentPerpsEngine(data, currentPerpsBindingFromManifest(manifest)), slot = state.ledger.slots.get(0)!;
    return { slot: { master: slot.master.toRawString(), wallet: slot.wallet?.toRawString() ?? null, optional: slot.optional },
      pools: new Map([...state.book.markets].map(([id, market]) => [id, market.pool.toRawString()])) };
  });
}
/** Current RiskVault identity. `current`: the engine's bucket is registered. */
export function readCurrentPerpsRiskVault(data: Cell, manifest: RuntimeReleaseManifest, current = false) {
  return identity(() => {
    const slot = decodeNativePerpsRiskState(data, currentPerpsBindingFromManifest(manifest), current).slots.get(0)!;
    return { slot: { master: slot.master.toRawString(), wallet: slot.wallet?.toRawString() ?? null, optional: slot.optional } };
  });
}
export type CurrentPerpsEvidenceRequest = { network: string; releaseId: string; manifestHash: string; owner: string; engine: string; riskVault: string;
  kind: PerpsTrade['kind']; marketId: number; queryId: string; gen: string | null; depositRaw: string; sourceWallet: string | null;
  bodyBoc: string; bodyHash: string; valueNano: string; createdAt: number; dispatch: ProductDispatch };
/** The command a request carries, by the ledger's decoder: its ladder leverage and market id are checked there. */
function readTrade(body: Cell) {
  let trade: PerpsTrade; try { trade = decodePerpsTrade(body); } catch { throw new ProductEvidenceError(400, 'bad_request'); }
  return { kind: trade.kind, query: trade.queryId, market: trade.marketId, gen: trade.gen ?? null };
}
export function readPerpsOperationRequest(value: unknown, manifest: RuntimeReleaseManifest) {
  try {
    requireProduct(value && typeof value === 'object' && !Array.isArray(value)); const v = value as Record<string, unknown>;
    requireProduct(Object.keys(v).sort().join() === ['network','releaseId','manifestHash','owner','engine','riskVault','kind','marketId','queryId','gen','depositRaw','sourceWallet','bodyBoc','bodyHash','valueNano','createdAt','dispatch'].sort().join());
    if (v.network !== manifest.network.slice(4) || v.releaseId !== manifest.releaseId || v.manifestHash !== manifest.manifestHash
      || v.engine !== manifest.contracts.PerpsEngine?.address || v.riskVault !== manifest.contracts.RiskVault?.address) throw new ProductEvidenceError(409, 'release_mismatch');
    for (const key of ['owner','engine','riskVault']) productAddress(v[key]); if (v.sourceWallet !== null) productAddress(v.sourceWallet);
    const query = productUint(v.queryId, 64), gen = v.gen === null ? null : productUint(v.gen, 64, true), deposit = productUint(v.depositRaw, 120), dispatch = productDispatch(v.dispatch);
    productUint(v.valueNano, 120, true); requireProduct(v.valueNano === dispatch.valueNano && Number.isSafeInteger(v.createdAt) && Number(v.createdAt) > 0);
    requireProduct(Number.isInteger(v.marketId) && Number(v.marketId) >= 1 && Number(v.marketId) < 0xffffffff);
    const body = productCell(v.bodyBoc, v.bodyHash); let command = body;
    if (v.sourceWallet !== null) {
      const s = body.beginParse(); requireProduct(deposit > 0n && s.loadUint(32) === 0x0f8a7ea5 && s.loadUintBig(64) === query && s.loadCoins() === deposit
        && s.loadAddress().toRawString() === v.engine && s.loadMaybeAddress()?.toRawString() === v.owner && !s.loadMaybeRef() && s.loadCoins() > 0n);
      const ref = s.loadBit(); command = ref ? s.loadRef() : beginCell().storeSlice(s).endCell(); if (ref) s.endParse();
    } else requireProduct(deposit === 0n);
    const trade = readTrade(command); requireProduct(trade.kind === v.kind && trade.query === query && trade.market === v.marketId && trade.gen === gen
      && (v.sourceWallet === null || ['open','increase','addMargin'].includes(trade.kind)) && (!['open','addMargin'].includes(trade.kind) || deposit > 0n));
    return { request: structuredClone(v) as CurrentPerpsEvidenceRequest, body };
  } catch (error) { if (error instanceof ProductEvidenceError) throw error; throw new ProductEvidenceError(400, 'bad_request'); }
}
export async function readPerpsEvidenceContext(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore,
  parsed: ReturnType<typeof readPerpsOperationRequest>, signal?: AbortSignal) {
  signal?.throwIfAborted(); perpsCheck(`ton:${source.network}` === manifest.network);
  const p = parsed.request, head = await source.head({ signal }); assertFreshHeadTime(head.utime);
  const physical = createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: PRODUCT_EVIDENCE_LIMITS.newTransactions });
  const [engineAccount, riskAccount] = await Promise.all([physical.current(p.engine), physical.current(p.riskVault)]);
  const reader = { ...physical, current: (account: string) => account === p.engine ? Promise.resolve(engineAccount)
    : account === p.riskVault ? Promise.resolve(riskAccount) : physical.current(account) };
  const engine = readCurrentPerpsEngine(activeOrderAccount(orderShard(engineAccount.shardAccountBoc!, p.engine).shard, manifest.contracts.PerpsEngine!.codeHash).data, manifest);
  const riskShard = orderShard(riskAccount.shardAccountBoc!, p.riskVault).shard;
  const frozenRisk = riskShard.account?.storage.state.type === 'frozen';
  const risk = frozenRisk ? null : readCurrentPerpsRiskVault(activeOrderAccount(riskShard, manifest.contracts.RiskVault!.codeHash).data, manifest, true);
  // A market is the engine's own record: the release's registered ones and every market listed since. One the
  // engine no longer holds was reclaimed after the request: its pool is then taken from the engine's state at the
  // request's own transactions (perpsMarketPoolAt), and the operation resolves as any other.
  const t3 = manifest.tokens.find(t => t.symbol === 'T3'); perpsCheck(t3 && t3.root === manifest.contracts.T3Hub?.address);
  const wallets = createJettonWalletReader({ source, tokens: [{ master: t3.root, masterCodeHash: t3.masterCodeHash, walletCodeHash: t3.walletCodeHash }] });
  const [ownerWallet, engineWallet, riskWallet] = await Promise.all([p.owner, p.engine, p.riskVault].map(owner => wallets.identity(t3.root, owner, { at: head, signal })));
  perpsCheck(engine.slot.wallet === engineWallet.wallet && (!risk || risk.slot.wallet === riskWallet.wallet));
  requireProduct(p.sourceWallet === null || p.sourceWallet === ownerWallet.wallet);
  const pins = new Map([[p.engine, manifest.contracts.PerpsEngine!.codeHash], [p.riskVault, manifest.contracts.RiskVault!.codeHash],
    ...[...engine.pools.values()].map(pool => [pool, manifest.templates.DlmmPool] as [string, string])]);
  return { head, reader, pins, t3, pools: new Set(engine.pools.values()), allowFrozenPins: new Set(frozenRisk ? [p.riskVault] : []), wallets: [
    { role: 'engine' as const, owner: p.engine, address: engineWallet.wallet }, { role: 'risk-vault' as const, owner: p.riskVault, address: riskWallet.wallet },
    { role: 'owner' as const, owner: p.owner, address: ownerWallet.wallet }],
    // A frozen RiskVault's identity is its frozen state commitment, proven over its whole chain (exceptional; O(its lifetime)).
    historyOnlyAccounts: frozenRisk ? [p.riskVault] : [], products: [p.engine, p.riskVault, engineWallet.wallet, riskWallet.wallet],
    continuity: [p.engine, p.riskVault], includeAccounts: [ownerWallet.wallet] };
}
export function verifyPerpsEvidenceHistory(manifest: RuntimeReleaseManifest, context: Awaited<ReturnType<typeof readPerpsEvidenceContext>>, rows: ProductPhysicalGraph['transactions']) {
  for (const row of rows) if (row.account === manifest.contracts.PerpsEngine?.address || row.account === manifest.contracts.RiskVault?.address) {
    const tx = verifyOrderTransaction(row), engine = row.account === manifest.contracts.PerpsEngine!.address;
    const expected = context.wallets.find(w => w.role === (engine ? 'engine' : 'risk-vault'))!;
    for (const shard of [tx.before, tx.after]) if (shard.account?.storage.state.type === 'active') {
      const data = activeOrderAccount(shard, context.pins.get(row.account)!).data;
      const state = engine ? readCurrentPerpsEngine(data, manifest) : readCurrentPerpsRiskVault(data, manifest);
      perpsCheck(state.slot.wallet === null || state.slot.wallet === expected.address);
    }
  }
}
/** The pool of `marketId` as the engine held it before or after one of its transactions, or null. */
function perpsMarketPoolAt(manifest: RuntimeReleaseManifest, tx: ReturnType<typeof verifyOrderTransaction>, marketId: number): string | null {
  for (const shard of [tx.before, tx.after]) {
    try { if (shard.account?.storage.state.type !== 'active') continue;
      const market = readPerpsEngineState(activeOrderAccount(shard, manifest.contracts.PerpsEngine!.codeHash).data).book.markets.get(marketId); if (market) return market.pool.toRawString(); }
    catch { /* a boundary that does not decode names no pool; the proof reports it */ }
  }
  return null;
}
const txRef = (row: PhysicalBoundary) => { const t = verifyOrderTransaction(row.evidence); return { account: row.evidence.account, lt: t.tx.lt.toString(), hash: t.hash }; };
/** How a two-step order ended, when that happened outside the owner's own message graph. `end` is the engine
 * transaction that removed the order from the pending book; `start` is the engine transaction that began it (the PXFI,
 * PXAC, PEXO, liquidation or owner message that reached the engine) and `sender` the account that sent that message.
 * `transactions` are the hops from the sender's transaction to `end`, oldest first; they and everything they caused
 * are among the response's rows. */
export type PerpsCompletion = { nonce: string; fillAt: number; sender: string | null; start: ReturnType<typeof txRef> | null; end: ReturnType<typeof txRef>; transactions: ReturnType<typeof txRef>[] };
/** The message chain that ended in `end`: back through RiskVault and the pool to the engine transaction that a message
 * from outside the product started, and that message's own sender. */
async function perpsCompletionChain(p: CurrentPerpsEvidenceRequest, end: PhysicalBoundary, pools: ReadonlySet<string>, reader: ReturnType<typeof createPhysicalEvidenceReader>) {
  const chain = [end]; let at = end, start: PhysicalBoundary | null = null;
  // At most: commit, RiskVault, fill reply, pool, the engine transaction that sent the query, and its sender.
  for (let hop = 0; hop < 6; hop++) {
    const m = verifyOrderTransaction(at.evidence).tx.inMessage; if (!m || m.info.type !== 'internal') break;
    const source = m.info.src.toRawString(), outside = at.evidence.account === p.engine && source !== p.riskVault && !pools.has(source);
    const from = await reader.sender(source, at); chain.push(from);
    if (outside) { start = at; break; }
    at = from;
  }
  return { rows: chain.reverse(), start };
}
/** The engine transaction that ended the request's pending order, with the chain that led to it. An order is ended by
 * whoever completes it (a third party's PXFI, the activity sweep, PEXO, a liquidation, the owner's next message), so
 * its end is rarely in the owner's message graph. An order the engine's current book still holds has not ended, and
 * nothing is searched. Otherwise retained engine rows after the intake are read first, then the engine is read forward
 * from the intake's block for a transaction that logs the order's open, increase or refusal; only one whose engine
 * state shows the order removed is taken (a refusal anyone can provoke with that query id is passed over). */
async function perpsAdmissionSettlement(manifest: RuntimeReleaseManifest, p: CurrentPerpsEvidenceRequest, rows: readonly PhysicalBoundary[],
  reader: ReturnType<typeof createPhysicalEvidenceReader>, pools: ReadonlySet<string>): Promise<{ rows: PhysicalBoundary[]; completion: PerpsCompletion | null }> {
  const b = currentPerpsBindingFromManifest(manifest), evidence = rows.map(row => row.evidence), none = { rows: [], completion: null };
  const admission = nativePerpsPendingAdmission(p, b, evidence); if (!admission) return none;
  const intake = rows.find(row => row.evidence.account === p.engine && verifyOrderTransaction(row.evidence).hash === admission.intakeHash);
  if (!intake) return none;
  const consumes = (row: PhysicalBoundary) => consumesNativePerpsAdmission(verifyCurrentPerpsTransaction(row.evidence), b, admission.key, admission.nonce);
  const ended = async (row: PhysicalBoundary) => { const chain = await perpsCompletionChain(p, row, pools, reader);
    return { rows: chain.rows, completion: { nonce: admission.nonce.toString(), fillAt: admission.fillAt, sender: chain.start ? chain.rows[0].evidence.account : null,
      start: chain.start ? txRef(chain.start) : null, end: txRef(row), transactions: chain.rows.map(txRef) } }; };
  // The end may already be among the rows (its refund reached the owner's wallet): its chain is still named.
  const own = rows.find(row => row.evidence.account === p.engine && consumes(row)); if (own) return ended(own);
  const status = inspectNativePerpsEvidence(p, b, evidence).status;
  if (status !== 'pending' && status !== 'unavailable') return none;
  const current = orderShard((await reader.current(p.engine)).shardAccountBoc!, p.engine).shard, head = current.lastTransactionLt;
  const held = readBoundCurrentPerpsEngine(activeOrderAccount(current, manifest.contracts.PerpsEngine!.codeHash).data, b).book.pendings.get(admission.key);
  if (held && decodePerpsPending(held).nonce === admission.nonce) return none;
  let lt = admission.intakeLt, hash = admission.intakeHash;
  for (let page = 0; page < 4 && lt < head; page++) {
    const next = await reader.retainedAfter(p.engine, lt.toString(), hash, 64);
    for (const row of next) if (consumes(row)) return ended(row);
    if (!next.length) break;
    const last = verifyOrderTransaction(next.at(-1)!.evidence); lt = last.tx.lt; hash = last.hash;
  }
  if (lt >= head) return none;
  const query = BigInt(p.queryId), ends = (tx: Transaction) => readPerpsEvents(tx.outMessages.values(), b.perps.engine).events.some(e =>
    e.type === 'trade' && ([PERPS_EVENT.open, PERPS_EVENT.increase, PERPS_EVENT.refusal] as number[]).includes(e.kind) && e.owner.toRawString() === p.owner && e.marketId === p.marketId && e.queryId === query);
  let after = admission.intakeLt;
  for (let attempt = 0; attempt < 4; attempt++) {
    let found: PhysicalBoundary;
    try { found = await reader.firstAfter(p.engine, intake.seqno - 1, tx => tx.lt > after && ends(tx)); }
    catch (error) { if (error instanceof PhysicalLookupGap && error.code === 'original_request_unobserved') return none; throw error; }
    if (consumes(found)) return ended(found);
    after = verifyOrderTransaction(found.evidence).tx.lt;
  }
  throw new PhysicalLookupGap('settling_transaction_unobserved', p.engine, after.toString());
}
export type CurrentPerpsOperationEvidence = ProductPhysicalGraph & { schema: 'tonswap-perps-operation-evidence-v1'; releaseId: string; manifestHash: string;
  asOf: { masterchainSeqno: number; unixTime: number; blockRootHash: string }; request: { kind: CurrentPerpsEvidenceRequest['kind']; owner: string; bodyHash: string };
  /** Null unless the request is an open or increase whose order was ended outside the owner's message graph. */
  completion: PerpsCompletion | null };
export async function collectPerpsOperationEvidence(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore,
  parsed: ReturnType<typeof readPerpsOperationRequest>, signal?: AbortSignal): Promise<CurrentPerpsOperationEvidence> {
  const p = parsed.request, c = await readPerpsEvidenceContext(manifest, source, store, parsed, signal);
  const found: { completion: PerpsCompletion | null } = { completion: null };
  const graph = await collectProductPhysicalGraph(source, store, c.head, { answerBytes: EVIDENCE_ANSWER_BYTES, activity: { manifest, sources: [p.engine] }, owner: p.owner, target: p.sourceWallet ?? p.engine, body: parsed.body, dispatch: p.dispatch,
    pins: c.pins, products: c.products, continuity: c.continuity, includeAccounts: c.includeAccounts, historyOnlyAccounts: c.historyOnlyAccounts,
    t3WalletCodeHash: c.t3.walletCodeHash, t3WalletRecordHash: manifest.templates.T3WalletRecord,
    allowFrozenPins: c.allowFrozenPins, reader: c.reader,
    settledBy: async (rows, reader) => { const ended = await perpsAdmissionSettlement(manifest, p, rows, reader, c.pools); found.completion = ended.completion; return ended.rows; },
    onCausal(row) {
      const tx = verifyOrderTransaction(row.evidence);
      const pool = row.evidence.account === p.engine ? perpsMarketPoolAt(manifest, tx, p.marketId) : null;
      if (pool && !c.pins.has(pool)) { c.pins.set(pool, manifest.templates.DlmmPool); c.pools.add(pool); }
      if (!tx.succeeded) return;
      const child = productRecoveryChild(tx.tx.inMessage, [p.engine, p.riskVault], c.wallets.map(w => w.address),
        manifest.templates.JettonOwedAccount, manifest.templates.T3WalletRecord);
      if (child && !c.pins.has(child.account)) {
        activeOrderAccount(tx.after, child.codeHash);
        c.pins.set(child.account, child.codeHash);
        c.products.push(child.account);
      }
    },
  }, signal);
  verifyPerpsEvidenceHistory(manifest, c, graph.transactions);
  assertFreshHeadTime(c.head.utime); signal?.throwIfAborted(); return boundProductResponse<CurrentPerpsOperationEvidence>({ schema: 'tonswap-perps-operation-evidence-v1',
    releaseId: manifest.releaseId, manifestHash: manifest.manifestHash, asOf: { masterchainSeqno: c.head.seqno, unixTime: c.head.utime, blockRootHash: c.head.rootHashHex },
    request: { kind: p.kind, owner: p.owner, bodyHash: p.bodyHash }, completion: found.completion, ...graph });
}

export type CurrentPerpsExecutionEvidence = Omit<CurrentPerpsOperationEvidence, 'schema' | 'completion'> & { schema: 'tonswap-perps-execution-evidence-v1' };

/** Confirm an ordinary open or close only from its original wallet dispatch,
 * collateral delivery, engine accounting, RiskVault execution and final effects. */
export async function collectPerpsExecutionEvidence(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore,
  parsed: ReturnType<typeof readPerpsOperationRequest>, signal?: AbortSignal): Promise<CurrentPerpsExecutionEvidence> {
  const p = parsed.request;
  requireProduct(p.kind === 'open' || p.kind === 'close');
  const c = await readPerpsEvidenceContext(manifest, source, store, parsed, signal);
  const graph = await collectProductExecutionGraph(source, store, c.head, {
    owner: p.owner, target: p.sourceWallet ?? p.engine, body: parsed.body, dispatch: p.dispatch,
    pins: c.pins, reader: c.reader, activity: { manifest, sources: [p.engine] },
    provesExecution(rows) {
      if (c.allowFrozenPins.size) return false;
      verifyPerpsEvidenceHistory(manifest, c, rows);
      return inspectNativePerpsEvidence(p, currentPerpsBindingFromManifest(manifest), rows).status === 'confirmed';
    },
  }, signal);
  const response = boundProductResponse<CurrentPerpsExecutionEvidence>({ schema: 'tonswap-perps-execution-evidence-v1',
    releaseId: manifest.releaseId, manifestHash: manifest.manifestHash, asOf: { masterchainSeqno: c.head.seqno,
      unixTime: c.head.utime, blockRootHash: c.head.rootHashHex }, request: { kind: p.kind, owner: p.owner, bodyHash: p.bodyHash }, ...graph });
  if (!response.coverage.complete) response.transactions = [];
  return response;
}

import { productRecoveryChild } from '../ledger/currentRecoveryPayments';
import { collectProductExecutionGraph } from './productExecutionEvidence';
import { consumesNativePerpsAdmission, currentPerpsBindingFromManifest, decodeNativePerpsEvent, inspectNativePerpsEvidence, nativePerpsPendingAdmission, verifyCurrentPerpsTransaction } from '../ledger/currentPerpsProof';
import { beginCell, type Cell, type Transaction } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { createJettonWalletReader } from '../data/jettonWallet';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { createPhysicalEvidenceReader, PhysicalLookupGap, type PhysicalBoundary, type PhysicalEvidenceStore } from './physicalEvidence';
import { boundProductResponse, collectProductPhysicalGraph, productAddress, productCell, productDispatch, productUint,
  ProductEvidenceError, PRODUCT_EVIDENCE_LIMITS, requireProduct, type ProductDispatch, type ProductPhysicalGraph } from './productEvidence';
import { perpsCheck, readCurrentPerpsEngine, readCurrentPerpsRiskVault } from './perpsEvidenceState';
import { EVIDENCE_ANSWER_BYTES } from './evidenceSize';
const ops = { open: 0x50584f50, increase: 0x50584d44, addMargin: 0x5058414d, removeMargin: 0x5058524d, close: 0x5058434c, funding: 0x50584643 };
export type CurrentPerpsEvidenceRequest = { network: string; releaseId: string; manifestHash: string; owner: string; engine: string; riskVault: string;
  kind: keyof typeof ops; marketId: number; queryId: string; gen: string | null; depositRaw: string; sourceWallet: string | null;
  bodyBoc: string; bodyHash: string; valueNano: string; createdAt: number; dispatch: ProductDispatch };
function readTrade(body: Cell) {
  const s = body.beginParse(), op = s.loadUint(32), kind = (Object.keys(ops) as Array<keyof typeof ops>).find(k => ops[k] === op); requireProduct(kind);
  const query = s.loadUintBig(64), market = s.loadUint(32); requireProduct(market >= 1 && market <= 4);
  let gen: bigint | null = null, deadline = 0;
  if (kind !== 'open') { gen = s.loadUintBig(64); deadline = s.loadUint(32); requireProduct(gen > 0n); }
  if (kind === 'open' || kind === 'increase' || kind === 'close') {
    const size = s.loadIntBig(128), limit = s.loadCoins(); requireProduct(size > -(1n << 127n) && (kind === 'close' || size !== 0n) && limit > 0n);
  }
  if (kind === 'open') { const leverage = s.loadUint(32); requireProduct(leverage >= 1 && leverage <= 10000); deadline = s.loadUint(32); }
  if (kind === 'removeMargin') requireProduct(s.loadCoins() > 0n);
  requireProduct(deadline > 0); s.endParse(); return { kind, query, market, gen };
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
    requireProduct(Number.isInteger(v.marketId) && manifest.perpsMarkets.some(m => m.marketId === v.marketId));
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
  perpsCheck(engine.pools.has(p.marketId)); const t3 = manifest.tokens.find(t => t.symbol === 'T3'); perpsCheck(t3 && t3.root === manifest.contracts.T3Hub?.address);
  const wallets = createJettonWalletReader({ source, tokens: [{ master: t3.root, masterCodeHash: t3.masterCodeHash, walletCodeHash: t3.walletCodeHash }] });
  const [ownerWallet, engineWallet, riskWallet] = await Promise.all([p.owner, p.engine, p.riskVault].map(owner => wallets.identity(t3.root, owner, { at: head, signal })));
  perpsCheck(engine.slot.wallet === engineWallet.wallet && (!risk || risk.slot.wallet === riskWallet.wallet));
  requireProduct(p.sourceWallet === null || p.sourceWallet === ownerWallet.wallet);
  const pins = new Map([[p.engine, manifest.contracts.PerpsEngine!.codeHash], [p.riskVault, manifest.contracts.RiskVault!.codeHash],
    ...[...engine.pools.values()].map(pool => [pool, manifest.templates.DlmmPool] as [string, string])]);
  return { head, reader, pins, t3, allowFrozenPins: new Set(frozenRisk ? [p.riskVault] : []), wallets: [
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
/** The engine transaction outside the owner's message graph that consumed the request's pending admission: a keeper's
 * liquidation (targeted or by the activity sweep) or an activity notice's expiry. Retained engine rows after the intake
 * are read first; otherwise the engine is read forward from the intake's block for a transaction that logs a refusal of
 * the request's owner, market and query, and only one whose engine state shows the admission removed is taken (a
 * refusal anyone can provoke with that query id, a refused liquidation of the same position, is passed over). */
async function perpsAdmissionSettlement(manifest: RuntimeReleaseManifest, p: CurrentPerpsEvidenceRequest, rows: readonly PhysicalBoundary[],
  reader: ReturnType<typeof createPhysicalEvidenceReader>): Promise<PhysicalBoundary[]> {
  const b = currentPerpsBindingFromManifest(manifest), evidence = rows.map(row => row.evidence);
  if (inspectNativePerpsEvidence(p, b, evidence).status !== 'pending') return [];
  const admission = nativePerpsPendingAdmission(p, b, evidence); if (!admission) return [];
  const intake = rows.find(row => row.evidence.account === p.engine && verifyOrderTransaction(row.evidence).hash === admission.intakeHash);
  if (!intake) return [];
  const consumes = (row: PhysicalBoundary) => consumesNativePerpsAdmission(verifyCurrentPerpsTransaction(row.evidence), b, admission.key, admission.nonce);
  const head = orderShard((await reader.current(p.engine)).shardAccountBoc!, p.engine).shard.lastTransactionLt;
  let lt = admission.intakeLt, hash = admission.intakeHash;
  for (let page = 0; page < 4 && lt < head; page++) {
    const next = await reader.retainedAfter(p.engine, lt.toString(), hash, 64);
    for (const row of next) if (consumes(row)) return [row];
    if (!next.length) break;
    const last = verifyOrderTransaction(next.at(-1)!.evidence); lt = last.tx.lt; hash = last.hash;
  }
  if (lt >= head) return [];
  const query = BigInt(p.queryId), refuses = (tx: Transaction) => tx.outMessages.values().some(m => {
    if (m.info.type !== 'external-out' || m.info.src.toRawString() !== p.engine) return false;
    try { const e = decodeNativePerpsEvent(m.body); return e.kind === 8 && e.owner.toRawString() === p.owner && e.marketId === p.marketId && e.queryId === query; }
    catch { return false; }
  });
  let after = admission.intakeLt;
  for (let attempt = 0; attempt < 4; attempt++) {
    let found: PhysicalBoundary;
    try { found = await reader.firstAfter(p.engine, intake.seqno - 1, tx => tx.lt > after && refuses(tx)); }
    catch (error) { if (error instanceof PhysicalLookupGap && error.code === 'original_request_unobserved') return []; throw error; }
    if (consumes(found)) return [found];
    after = verifyOrderTransaction(found.evidence).tx.lt;
  }
  throw new PhysicalLookupGap('settling_transaction_unobserved', p.engine, after.toString());
}
export type CurrentPerpsOperationEvidence = ProductPhysicalGraph & { schema: 'tonswap-perps-operation-evidence-v1'; releaseId: string; manifestHash: string;
  asOf: { masterchainSeqno: number; unixTime: number; blockRootHash: string }; request: { kind: CurrentPerpsEvidenceRequest['kind']; owner: string; bodyHash: string } };
export async function collectPerpsOperationEvidence(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore,
  parsed: ReturnType<typeof readPerpsOperationRequest>, signal?: AbortSignal): Promise<CurrentPerpsOperationEvidence> {
  const p = parsed.request, c = await readPerpsEvidenceContext(manifest, source, store, parsed, signal);
  const graph = await collectProductPhysicalGraph(source, store, c.head, { answerBytes: EVIDENCE_ANSWER_BYTES, activity: { manifest, sources: [p.engine] }, owner: p.owner, target: p.sourceWallet ?? p.engine, body: parsed.body, dispatch: p.dispatch,
    pins: c.pins, products: c.products, continuity: c.continuity, includeAccounts: c.includeAccounts, historyOnlyAccounts: c.historyOnlyAccounts,
    t3WalletCodeHash: c.t3.walletCodeHash, t3WalletRecordHash: manifest.templates.T3WalletRecord,
    allowFrozenPins: c.allowFrozenPins, reader: c.reader,
    settledBy: (rows, reader) => perpsAdmissionSettlement(manifest, p, rows, reader),
    onCausal(row) {
      const tx = verifyOrderTransaction(row.evidence);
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
    request: { kind: p.kind, owner: p.owner, bodyHash: p.bodyHash }, ...graph });
}

export type CurrentPerpsExecutionEvidence = Omit<CurrentPerpsOperationEvidence, 'schema'> & { schema: 'tonswap-perps-execution-evidence-v1' };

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

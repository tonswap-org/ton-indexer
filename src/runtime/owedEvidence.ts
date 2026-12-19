import { Address, type Cell } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { AccountStateResponse, ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { createJettonWalletReader } from '../data/jettonWallet';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { createPhysicalEvidenceReader, type PhysicalEvidenceStore } from './physicalEvidence';
import { launchAddress, readLaunchChild, readLaunchFactory, readLaunchpadProjectToken, readLaunchSaleConfig } from './launchpadEvidenceState';
import { publicPoolIdentity } from './poolOperationEvidence';
import { withOwedSale, owedHolderPin, readHolderLedger } from './currentOwedState';
import { productAddress, productCell, productDispatch, productUint, ProductEvidenceError, requireProduct,
  collectProductPhysicalGraph, boundProductResponse, PRODUCT_EVIDENCE_LIMITS, type ProductDispatch } from './productEvidence';
import { holderJournalStep, journalPosition, journalPredecessor, OWED_JOURNAL_HISTORY, OWED_JOURNAL_PAGE, type JournalPosition, type OwedJournalEntry } from './owedJournal';
import { DEBT_PAGE_SIZE, debtAccountAddress, debtAccountCode, readDebtAccount } from './debtAccount';
import { EVIDENCE_ANSWER_BYTES } from './evidenceSize';

export type OwedRequest={network:string;releaseId:string;manifestHash:string;owner:string;holder:string;slot:number;cursor?:string};
const unavailable=()=>new ProductEvidenceError(503,'upstream_unavailable');
function check(ok:unknown):asserts ok {if(!ok)throw unavailable();}
const keys=(v:Record<string,unknown>,expected:string[])=>requireProduct(Object.keys(v).sort().join()===expected.sort().join());
export function readOwedRequest(value:unknown,manifest:RuntimeReleaseManifest):OwedRequest {
  try {requireProduct(!!value&&typeof value==='object'&&!Array.isArray(value));const v=value as Record<string,unknown>;const fields = ['network','releaseId','manifestHash','owner','holder','slot'];
    if (Object.hasOwn(v, 'cursor')) { productUint(v.cursor, 64); fields.push('cursor'); }
    keys(v,fields);
    if(v.network!==manifest.network.slice(4)||v.releaseId!==manifest.releaseId||v.manifestHash!==manifest.manifestHash)throw new ProductEvidenceError(409,'release_mismatch');
    productAddress(v.owner);productAddress(v.holder);requireProduct(Number.isInteger(v.slot)&&Number(v.slot)>=0&&Number(v.slot)<256);owedHolderPin(manifest,String(v.holder),true);
    return structuredClone(v) as OwedRequest;
  }catch(error){if(error instanceof ProductEvidenceError)throw error;throw new ProductEvidenceError(400,'bad_request');}
}
export type OwedOperationRequest=OwedRequest & {kind:'account';debtId:string;queryId:string;amountRaw:string;bodyBoc:string;bodyHash:string;valueNano:string;dispatch:ProductDispatch};
/** A claim of one release debt account: OWCL from its owner, sent to the account. */
export function readOwedOperationRequest(value:unknown,manifest:RuntimeReleaseManifest){
  try {requireProduct(!!value&&typeof value==='object'&&!Array.isArray(value));const v=value as Record<string,unknown>;
    keys(v,['network','releaseId','manifestHash','owner','holder','slot','kind','debtId','queryId','amountRaw','bodyBoc','bodyHash','valueNano','dispatch']);
    const {kind,queryId,amountRaw,bodyBoc,bodyHash,valueNano,dispatch,debtId,...scope}=v;readOwedRequest(scope,manifest);requireProduct(kind==='account');
    productUint(debtId,64);productUint(queryId,64);productUint(amountRaw,120,true);const funding=productUint(valueNano,120,true),d=productDispatch(dispatch),body=productCell(bodyBoc,bodyHash),s=body.beginParse();
    requireProduct(BigInt(d.valueNano)<=funding);
    requireProduct(s.loadUint(32) === 0x4f57434c && s.loadAddress().toRawString() === scope.owner);
    s.endParse();
    return {request:structuredClone(v) as OwedOperationRequest, body};
  }catch(error){if(error instanceof ProductEvidenceError)throw error;throw new ProductEvidenceError(400,'bad_request');}
}
async function readOwedHolder(manifest:RuntimeReleaseManifest,source:ChainSource,request:OwedRequest,signal?:AbortSignal){
  check(`ton:${source.network}`===manifest.network);const head=await source.head({signal});assertFreshHeadTime(head.utime);const account=await source.getAccountState(request.holder,{at:head,signal});
  check(account.shardAccountBoc);
  const shard=orderShard(account.shardAccountBoc,request.holder).shard, native=shard.account?.storage.state;
  check(native?.type==='active' && native.state.code);
  const hash=native.state.code.hash().toString('hex');
  const saleTemplates=[manifest.templates.SaleFixed,manifest.templates.SaleBonding,manifest.templates.SaleAuction];
  let identityManifest=manifest, pin=owedHolderPin(manifest,request.holder,true);
  const isSale=pin.role==='DlmmPool' && !manifest.spotMarkets.some(m=>m.pool===request.holder) && manifest.templates.JettonOwedAccount && saleTemplates.includes(hash);
  const {data}=activeOrderAccount(shard,isSale?hash:pin.codeHash);
  if(isSale){
    const factory=manifest.contracts.SaleFactory, sale=readLaunchChild(data);
    check(factory && sale.id.role===0 && sale.debtJournal && sale.config && sale.id.factory===factory.address && hash===saleTemplates[sale.id.model]);
    const factoryAccount=await source.getAccountState(factory.address,{at:head,signal});
    check(factoryAccount.shardAccountBoc);
    const factoryState=activeOrderAccount(orderShard(factoryAccount.shardAccountBoc,factory.address).shard,factory.codeHash);
    const code=readLaunchFactory(factoryState.data,manifest).codes.get(sale.id.model);
    check(code && launchAddress(sale.id,code,true)===request.holder);
    const config=readLaunchSaleConfig(sale.config), project=config.terms.project;
    check(config.fee===manifest.contracts.FeeRouter?.address && sale.slots.size===2 && sale.slots.get(0)?.master===manifest.contracts.T3Hub?.address && sale.slots.get(1)?.master===project);
    const known=manifest.tokens.find(t=>t.root===project);
    const token=known??await readLaunchpadProjectToken(manifest,source,project,head,signal);
    check(token.decimals===config.terms.decimals);
    const tokens=known?manifest.tokens:[...manifest.tokens,{...token,symbol:project}];
    identityManifest=withOwedSale({...manifest,tokens},{address:request.holder,codeHash:hash,identityHash:data.beginParse().loadRef().hash().toString('hex'),project});
    pin=owedHolderPin(identityManifest,request.holder);
  }else if(pin.role==='DlmmPool'&&!manifest.spotMarkets.some(m=>m.pool===request.holder)){const p=await publicPoolIdentity(manifest,source,head,request.holder,data,signal);identityManifest={...p.identityManifest,spotMarkets:[...p.identityManifest.spotMarkets,p.market]};}
  const state=readHolderLedger(data,pin.role,identityManifest,request.holder),slot=state.slots.get(request.slot);
  check(slot?.wallet);const token=identityManifest.tokens.find(t=>t.root===slot.master);check(token);
  const wallets=createJettonWalletReader({source,tokens:[{master:token.root,masterCodeHash:token.masterCodeHash,walletCodeHash:token.walletCodeHash}]}),[holderWallet,ownerWallet]=await Promise.all([wallets.identity(token.root,request.holder,{at:head,signal}),wallets.identity(token.root,request.owner,{at:head,signal})]);
  check(holderWallet.wallet===slot.wallet&&ownerWallet.wallet!==slot.wallet);
  return { head, pin, account, shard, state, slot, token, holderWallet, ownerWallet, identityManifest };
}
/** Enumerate a bounded range of deterministic accounts at the holder's observed head. An
 * unreadable issued account is visible as a gap because its entitlement may need journal repair. */
export async function collectReleaseOwedEvidence(manifest: RuntimeReleaseManifest, source: ChainSource,
  store: PhysicalEvidenceStore, request: OwedRequest, signal?: AbortSignal) {
  const c = await readOwedHolder(manifest, source, request, signal);
  const start = BigInt(request.cursor ?? '0');
  if (start > c.state.nextId) throw new ProductEvidenceError(400, 'bad_request');
  const end = start + DEBT_PAGE_SIZE < c.state.nextId ? start + DEBT_PAGE_SIZE : c.state.nextId;
  const holder = Address.parse(request.holder);
  const current = activeOrderAccount(c.shard, c.pin.codeHash);
  const hash = manifest.templates.JettonOwedAccount;
  const code = debtAccountCode(current.code, hash);
  const options = { at: c.head, signal };
  const ids = Array.from({ length: Number(end - start) }, (_, i) => start + BigInt(i));
  const entries = await Promise.all(ids.map(async id => {
    const address = debtAccountAddress(holder, id, code).toRawString();
    const account = await source.getAccountState(address, options);
    if (!account.shardAccountBoc) {
      check(account.provenAbsent);
      return { id: String(id), address, status: 'unavailable' as const, empty: { repair: null } };
    }
    const shard = orderShard(account.shardAccountBoc, address).shard, kind = shard.account?.storage.state.type;
    if (!shard.account || kind === 'uninit') return { id: String(id), address, status: 'unavailable' as const, empty: { repair: null } };
    if (kind !== 'active') return { id: String(id), address, status: 'unavailable' as const };
    const active = activeOrderAccount(shard, hash);
    const state = readDebtAccount(active.data, holder, id);
    if (state.phase === 0) return { id: String(id), address, status: 'unavailable' as const, empty: { repair: state.repair } };
    if (!state.debt || state.debt.slot !== request.slot || state.debt.owner.toRawString() !== request.owner) return null;
    return { id: String(id), address, status: state.phase === 1 ? 'open' as const : 'claimed' as const,
      debtBoc: state.debt.cell.toBoc().toString('base64') };
  }));
  // An EMPTY account (never opened, or awaiting repair) holds no debt: whose debt it is comes from the holder's own
  // journal, the OwedOpen its issuance committed. Read back from the current holder state, each transaction's entries
  // rebuild its committed head (owedJournal.ts), so only the holder's genuine record can name the owner.
  const issued = await emptyIssuances(source, store, c, request.holder, code,
    entries.flatMap(entry => entry && 'empty' in entry ? [BigInt(entry.id)] : []), signal);
  const listed = entries.map(entry => {
    if (!entry || !('empty' in entry)) return entry;
    const { empty, ...plain } = entry, debt = issued.get(BigInt(entry.id));
    if (!debt || !empty) return plain;
    const d = debt.debt.beginParse(), slot = d.loadUint(8), owner = d.loadAddress().toRawString();
    if (slot !== request.slot || owner !== request.owner) return null;
    return { id: entry.id, address: entry.address, status: 'empty' as const, debtBoc: debt.debt.toBoc().toString('base64'), issuedAt: debt.at,
      repair: empty.repair ? { nonce: empty.repair.nonce.toString(), head: hex(empty.repair.head) } : null };
  });
  const response = {
    schema: 'tonswap-owed-accounts-v1' as const, releaseId: manifest.releaseId, manifestHash: manifest.manifestHash,
    asOf: { masterchainSeqno: c.head.seqno, unixTime: c.head.utime, blockRootHash: c.head.rootHashHex },
    request: { owner: request.owner, holder: request.holder, slot: request.slot },
    start: String(start), end: String(end), nextId: String(c.state.nextId), journal: c.state.journal.toString(16).padStart(64,'0'),
    totalRaw: String(c.state.totals.get(request.slot) ?? 0n), tokenRoot: c.token.root,
    holderWallet: c.holderWallet.wallet, ownerWallet: c.ownerWallet.wallet,
    entries: listed.filter(entry => entry !== null),
  };
  if (Buffer.byteLength(JSON.stringify(response)) > EVIDENCE_ANSWER_BYTES) throw new ProductEvidenceError(422, 'evidence_too_large');
  signal?.throwIfAborted();
  assertFreshHeadTime(c.head.utime);
  return response;
}
const hex = (value: bigint) => value.toString(16).padStart(64, '0');
type OwedHolder = Awaited<ReturnType<typeof readOwedHolder>>;
const holderLedger = (c: OwedHolder, holder: string) => (data: Cell) => readHolderLedger(data, c.pin.role, c.identityManifest, holder);
/** The issuance records of `ids` in the holder's journal, read back from its current state until the lowest id's
 * issuance, within OWED_JOURNAL_HISTORY transactions. An id not reached stays unattributed. */
async function emptyIssuances(source: ChainSource, store: PhysicalEvidenceStore, c: OwedHolder, holder: string,
  code: Cell, ids: bigint[], signal?: AbortSignal) {
  const found = new Map<bigint, { debt: Cell; at: JournalPosition }>();
  if (!ids.length) return found;
  const wanted = new Set(ids), lowest = ids.reduce((a, b) => a < b ? a : b), read = holderLedger(c, holder);
  const reader = createPhysicalEvidenceReader(source, store, c.head, { signal, newTransactions: PRODUCT_EVIDENCE_LIMITS.newTransactions });
  const seen = new Map<bigint, { debt: Cell; at: JournalPosition }>();
  let failed = false;
  await reader.history(holder, c.account, OWED_JOURNAL_HISTORY, row => {
    try {
      const step = holderJournalStep(row.evidence, holder, c.pin.codeHash, code, read);
      for (const e of step.entries) if (e.debt && wanted.has(e.id)) seen.set(e.id, { debt: e.debt, at: journalPosition(step.tx) });
      return step.before.nextId <= lowest;
    } catch { failed = true; return true; }
  });
  signal?.throwIfAborted();
  // A reconstruction that does not rebuild a committed head attributes nothing.
  if (!failed) for (const [id, value] of seen) found.set(id, value);
  return found;
}
export type OwedJournalRequest = OwedRequest & { id: string; head: string; limit?: number; at?: JournalPosition };
/** One page of a holder's debt journal for repairing debt account `id`: from `head` (the account's saved repair head,
 * or the holder's current journal head) back toward the first entry for `id`, at most `limit` (1..8) entries. `at`
 * names the holder transaction a previous page stopped in; it only chooses where reading starts. */
export function readOwedJournalRequest(value: unknown, manifest: RuntimeReleaseManifest): OwedJournalRequest {
  try {
    requireProduct(!!value && typeof value === 'object' && !Array.isArray(value)); const v = value as Record<string, unknown>;
    const { id, head, limit, at, ...scope } = v;
    readOwedRequest(scope, manifest); requireProduct(!Object.hasOwn(scope, 'cursor'));
    productUint(id, 64); requireProduct(typeof head === 'string' && /^[0-9a-f]{64}$/.test(head));
    if (limit !== undefined) requireProduct(Number.isInteger(limit) && Number(limit) >= 1 && Number(limit) <= OWED_JOURNAL_PAGE);
    if (at !== undefined) {
      requireProduct(!!at && typeof at === 'object' && !Array.isArray(at)); const p = at as Record<string, unknown>;
      keys(p, ['lt', 'hash']); productUint(p.lt, 64); requireProduct(p.lt !== '0' && typeof p.hash === 'string' && /^[0-9a-f]{64}$/.test(p.hash));
    }
    return structuredClone(v) as OwedJournalRequest;
  } catch (error) { if (error instanceof ProductEvidenceError) throw error; throw new ProductEvidenceError(400, 'bad_request'); }
}
/** Journal entries for a debt repair step (OwedFund kind 3), read from the holder's proven transaction history. Each
 * holder transaction's entries are rebuilt from its own OwedOpen and OwedPaid messages and must reproduce its committed
 * journal head and next id, and consecutive transactions are linked by their state, so an entry here is one the holder
 * journalled. The client still hashes each entry (`hash` of id, prev, debt) and links it to its head before sending. */
export async function collectOwedJournalEvidence(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore,
  request: OwedJournalRequest, signal?: AbortSignal) {
  const c = await readOwedHolder(manifest, source, request, signal), target = BigInt(request.id);
  if (target >= c.state.nextId) throw new ProductEvidenceError(400, 'bad_request');
  const code = debtAccountCode(activeOrderAccount(c.shard, c.pin.codeHash).code, manifest.templates.JettonOwedAccount), read = holderLedger(c, request.holder);
  const reader = createPhysicalEvidenceReader(source, store, c.head, { signal, newTransactions: PRODUCT_EVIDENCE_LIMITS.newTransactions });
  let start: AccountStateResponse = c.account;
  if (request.at) {
    let row; try { row = await reader.exact(request.holder, request.at.lt, request.at.hash); } catch (error) { if (signal?.aborted) throw error; throw unavailable(); }
    start = { ...c.account, shardAccountBoc: row.evidence.afterShardAccountBoc };
  }
  const head = BigInt('0x' + request.head), limit = request.limit ?? OWED_JOURNAL_PAGE, page: { e: OwedJournalEntry; at: JournalPosition }[] = [];
  let collecting = false, done = false, failed = false, passed = false, next: { head: bigint; at: JournalPosition | null } | null = null;
  let last: ReturnType<typeof verifyOrderTransaction> | null = null;
  const walked = await reader.history(request.holder, start, OWED_JOURNAL_HISTORY, row => {
    let step; try { step = holderJournalStep(row.evidence, request.holder, c.pin.codeHash, code, read); } catch { failed = true; return true; }
    last = step.tx;
    for (const e of [...step.entries].reverse()) {
      if (!collecting && e.hash === head) collecting = true;
      if (!collecting) continue;
      page.push({ e, at: journalPosition(step.tx) });
      if (e.id === target) { done = true; return true; }
      if (page.length === limit) { next = { head: e.prev, at: journalPosition(step.tx) }; return true; }
    }
    // This transaction issued `id` or came before it: a head above the issuance would have been met by now.
    if (step.before.nextId <= target) { passed = true; return true; }
    return false;
  });
  signal?.throwIfAborted();
  if (failed || walked.gaps.some(gap => gap.code !== 'archive_history_limit')) throw unavailable();
  if (!done && !next) {
    if (passed || walked.complete) throw new ProductEvidenceError(422, 'journal_head_not_found');
    // The read stopped at its work bound: the next request resumes before the last transaction read.
    const resume = last ? journalPredecessor(last) : null; if (!resume) throw unavailable();
    next = { head: collecting ? page.at(-1)!.e.prev : head, at: resume };
  }
  assertFreshHeadTime(c.head.utime);
  const resumeAt: { head: bigint; at: JournalPosition | null } | null = next;
  return { schema: 'tonswap-owed-journal-v1' as const, releaseId: manifest.releaseId, manifestHash: manifest.manifestHash,
    asOf: { masterchainSeqno: c.head.seqno, unixTime: c.head.utime, blockRootHash: c.head.rootHashHex },
    request: { holder: request.holder, slot: request.slot, id: request.id, head: request.head },
    nextId: String(c.state.nextId), journal: hex(c.state.journal),
    entries: page.map(({ e, at }) => ({ id: e.id.toString(), prev: hex(e.prev), debtBoc: e.debt ? e.debt.toBoc().toString('base64') : null, hash: hex(e.hash), at })),
    complete: done, next: resumeAt ? { head: hex(resumeAt.head), at: resumeAt.at } : null };
}
export async function collectOwedOperationEvidence(manifest:RuntimeReleaseManifest,source:ChainSource,store:PhysicalEvidenceStore,parsed:ReturnType<typeof readOwedOperationRequest>,signal?:AbortSignal){
  const p=parsed.request,c=await readOwedHolder(manifest,source,p,signal),pins=new Map([[p.holder,c.pin.codeHash],[c.holderWallet.wallet,c.token.walletCodeHash],[c.ownerWallet.wallet,c.token.walletCodeHash]]);
  check(BigInt(p.debtId) < c.state.nextId);
  const code = debtAccountCode(activeOrderAccount(c.shard,c.pin.codeHash).code,manifest.templates.JettonOwedAccount);
  const target = debtAccountAddress(Address.parse(p.holder),BigInt(p.debtId),code).toRawString();
  pins.set(target,manifest.templates.JettonOwedAccount);
  const reader=createPhysicalEvidenceReader(source,store,c.head,{signal,newTransactions:64}),historyOnlyAccounts:string[]=[];
  // The owner's wallet is read back to the dispatch; the holder and its wallet are shared and found at the blocks
  // of the operation's rows. A frozen wallet's identity is its frozen state commitment, proven from the latest
  // transaction before the dispatch whose original state was active (the freeze, or the wallet's last active row)
  // to its current head; rows before the dispatch are read for that proof only and never returned.
  for(const address of [c.holderWallet.wallet,c.ownerWallet.wallet]){const state=await reader.current(address);if(orderShard(state.shardAccountBoc!,address).shard.account?.storage.state.type==='frozen')historyOnlyAccounts.push(address);}
  const graph=await collectProductPhysicalGraph(source,store,c.head,{answerBytes:EVIDENCE_ANSWER_BYTES,owner:p.owner,target,body:parsed.body,dispatch:p.dispatch,pins,reader,historyOnlyAccounts,historyLimit:historyOnlyAccounts.length?10000:256,
    v21Wallets:c.token.masterCodeHash===manifest.templates.JettonV21Minter && c.token.walletCodeHash===manifest.templates.JettonV21Wallet
      ?new Set([c.holderWallet.wallet,c.ownerWallet.wallet]):undefined,
    products:[...new Set([target,p.holder,c.holderWallet.wallet])],includeAccounts:historyOnlyAccounts.includes(c.ownerWallet.wallet)?[]:[c.ownerWallet.wallet],allowFrozenPins:new Set([c.holderWallet.wallet,c.ownerWallet.wallet])},signal);
  for (const row of graph.transactions) if (row.account === p.holder) {
    const tx = verifyOrderTransaction(row);
    for (const shard of [tx.before,tx.after]) if (shard.account?.storage.state.type === 'active') {
      const state = readHolderLedger(activeOrderAccount(shard,c.pin.codeHash).data,c.pin.role,c.identityManifest,p.holder);
      check(state.slots.get(p.slot)?.master === c.token.root);
    }
  }
  signal?.throwIfAborted();assertFreshHeadTime(c.head.utime);
  return boundProductResponse({schema:'tonswap-owed-operation-evidence-v1' as const,releaseId:manifest.releaseId,manifestHash:manifest.manifestHash,asOf:{masterchainSeqno:c.head.seqno,unixTime:c.head.utime,blockRootHash:c.head.rootHashHex},request:{kind:p.kind,owner:p.owner,holder:p.holder,slot:p.slot,bodyHash:p.bodyHash,debtId:p.debtId},...graph});
}

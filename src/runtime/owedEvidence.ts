import { Address, type ShardAccount } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { createJettonWalletReader } from '../data/jettonWallet';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { orderHash } from '../orders/discovery';
import { createPhysicalEvidenceReader, type PhysicalEvidenceStore } from './physicalEvidence';
import { currentOwedArchive, OWED_ARCHIVE_LIMITS, type ArchiveState, type CurrentLaunchpadOwedArchiveEvidence } from './launchpadOwedArchiveEvidence';
import { launchAddress, readLaunchChild, readLaunchFactory, readLaunchpadProjectToken, readLaunchSaleConfig } from './launchpadEvidenceState';
import { publicPoolIdentity } from './poolOperationEvidence';
import { emptyOwedArchive, withOwedSale, owedHolderPin, readCurrentOwedState, readHolderLedger } from './currentOwedState';
import { productAddress, productCell, productDispatch, productUint, ProductEvidenceError, requireProduct,
  collectProductPhysicalGraph, boundProductResponse, type ProductDispatch } from './productEvidence';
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
export type OwedOperationRequest=OwedRequest & {kind:'direct'|'archive'|'account';debtId?:string;queryId:string;amountRaw:string;bodyBoc:string;bodyHash:string;valueNano:string;dispatch:ProductDispatch};
export function readOwedOperationRequest(value:unknown,manifest:RuntimeReleaseManifest){
  try {requireProduct(!!value&&typeof value==='object'&&!Array.isArray(value));const v=value as Record<string,unknown>;const fields = ['network','releaseId','manifestHash','owner','holder','slot','kind','queryId','amountRaw','bodyBoc','bodyHash','valueNano','dispatch'];
    if (v.kind === 'account') { productUint(v.debtId,64); fields.push('debtId'); }
    keys(v,fields);
    const {kind,queryId,amountRaw,bodyBoc,bodyHash,valueNano,dispatch,debtId,...scope}=v;readOwedRequest(scope,manifest);requireProduct(kind==='direct'||kind==='archive'||kind==='account');
    const query=productUint(queryId,64),amount=productUint(amountRaw,120,true),funding=productUint(valueNano,120,true),d=productDispatch(dispatch),body=productCell(bodyBoc,bodyHash),s=body.beginParse();
    requireProduct(BigInt(d.valueNano)<=funding);
    if (kind === 'account') {
      requireProduct(s.loadUint(32) === 0x4f57434c && s.loadAddress().toRawString() === scope.owner);
      s.endParse();
      return {request:structuredClone(v) as OwedOperationRequest, body};
    }
    requireProduct(s.loadUint(32)===(kind==='direct'?0x434c4d4a:0x434c4d41)&&s.loadUintBig(64)===query&&s.loadUint(8)===scope.slot);
    if(kind==='archive')s.loadUintBig(64);requireProduct(s.loadAddress().toRawString()===scope.owner);
    if(kind==='archive'){requireProduct(s.loadCoins()===amount);let proof=s.loadRef();for(let i=0;i<64;i++){requireProduct(!proof.isExotic);const q=proof.beginParse();q.loadUintBig(256);const next=q.loadMaybeRef();q.endParse();requireProduct((next===null)===(i===63));if(next)proof=next;}}
    s.endParse();return{request:structuredClone(v) as OwedOperationRequest,body};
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
function archiveContext(c: Awaited<ReturnType<typeof readOwedHolder>>, request: OwedRequest) {
  const { state, pin, identityManifest, token, slot } = c;
  check(state.format === 'archive' && request.cursor === undefined);
  const readState=(value:ShardAccount,empty:ArchiveState,allowUninitialized:boolean)=>{
    if(value.account?.storage.state.type!=='active'){check(allowUninitialized&&value.lastTransactionLt===0n&&value.lastTransactionHash===0n);return empty;}
    const parsed=readCurrentOwedState(activeOrderAccount(value,pin.codeHash).data,pin.role,identityManifest,request.holder),historical=parsed.slots.get(request.slot);
    if(historical)check(historical.master===token.root&&(historical.wallet===null||historical.wallet===slot.wallet));
    return parsed.owed.get(request.slot)?.archive??empty;
  };
  return { ...c, state, readState };
}
export async function readOwedEvidenceContext(manifest:RuntimeReleaseManifest,source:ChainSource,request:OwedRequest,signal?:AbortSignal) {
  return archiveContext(await readOwedHolder(manifest, source, request, signal), request);
}
/** The owner's direct entry from the holder's current state, and its unconsumed archived credits from the holder's
 * archive replay kept between requests, each with its witness against the current archive. No partially replayed
 * tree or getter-only owner label authorizes an archived claim. */
export async function collectOwedEvidence(manifest:RuntimeReleaseManifest,source:ChainSource,store:PhysicalEvidenceStore,request:OwedRequest,signal?:AbortSignal){
  const c = await readOwedEvidenceContext(manifest, source, request, signal);
  return collectArchive(c, manifest, source, store, request, signal);
}

async function collectArchive(c: ReturnType<typeof archiveContext>, manifest:RuntimeReleaseManifest,source:ChainSource,store:PhysicalEvidenceStore,request:OwedRequest,signal?:AbortSignal) {
  const {head,pin}=c,book=c.state.owed.get(request.slot),archive=book?.archive??emptyOwedArchive(),direct=book?.entries.get(Address.parse(request.owner))??0n;
  const records:NonNullable<CurrentLaunchpadOwedArchiveEvidence['archive']>['records']=[];
  if(archive.count>0n){
    const reader=createPhysicalEvidenceReader(source,store,head,{signal,newTransactions:OWED_ARCHIVE_LIMITS.newTransactions}),scope=orderHash({schema:'tonswap-current-owed-archive-replay-v1',releaseId:manifest.releaseId,manifestHash:manifest.manifestHash,holder:request.holder,slot:request.slot,role:pin.role,codeHash:pin.codeHash,master:c.token.root,wallet:c.slot.wallet});
    const replay=await currentOwedArchive({store,reader,scope,holder:request.holder,slot:request.slot,owner:request.owner,current:c.account,seqno:head.seqno,readState:c.readState,signal});
    // Until the kept replay reaches the holder's current state the answer is unavailable; the next request resumes it.
    if(replay.gaps)throw new ProductEvidenceError(503,'upstream_unavailable');
    check(replay.candidateCount<=OWED_ARCHIVE_LIMITS.records);records.push(...replay.records);
  }
  const query=async(method:string,args:any[])=>{const result=await source.runGetMethod(request.holder,method,args,{at:head,signal});check([0,1].includes(result.exitCode));return result.stack;},arg=[{type:'int',value:BigInt(request.slot)}];
  const [a,minimum,archiveMinimum]=await Promise.all([query('get_owed_archive',arg),query('get_min_claim',arg),query('get_min_archive_claim',arg)]);
  check(a.length===3&&a.every((v,i)=>v.type==='int'&&v.value===[archive.count,archive.root,archive.total][i]));
  const value=(stack:typeof minimum)=>{check(stack.length===1&&stack[0].type==='int'&&stack[0].value>0n&&stack[0].value<1n<<120n);return String(stack[0].value);};
  const response={schema:'tonswap-owed-evidence-v1' as const,releaseId:manifest.releaseId,manifestHash:manifest.manifestHash,asOf:{masterchainSeqno:head.seqno,unixTime:head.utime,blockRootHash:head.rootHashHex},request:{owner:request.owner,holder:request.holder,slot:request.slot},coverage:{complete:true as const,gaps:[]},holder:{address:request.holder,shardAccountBoc:c.account.shardAccountBoc!},tokenRoot:c.token.root,holderWallet:c.slot.wallet,ownerWallet:c.ownerWallet.wallet,directRaw:String(direct),minimumNano:value(minimum),archiveMinimumNano:value(archiveMinimum),archive:{count:String(archive.count),root:archive.root.toString(16).padStart(64,'0'),total:String(archive.total),records}};
  check(Buffer.byteLength(JSON.stringify(response))<=OWED_ARCHIVE_LIMITS.bytes);signal?.throwIfAborted();assertFreshHeadTime(head.utime);return response;
}
/** Enumerate a bounded range of deterministic accounts at the holder's observed head. An
 * unreadable issued account is visible as a gap because its entitlement may need journal repair. */
export async function collectReleaseOwedEvidence(manifest: RuntimeReleaseManifest, source: ChainSource,
  store: PhysicalEvidenceStore, request: OwedRequest, signal?: AbortSignal) {
  const c = await readOwedHolder(manifest, source, request, signal);
  if (c.state.format === 'archive') return collectArchive(archiveContext(c, request), manifest, source, store, request, signal);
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
      return { id: String(id), address, status: 'unavailable' as const };
    }
    const shard = orderShard(account.shardAccountBoc, address).shard;
    if (shard.account?.storage.state.type !== 'active') return { id: String(id), address, status: 'unavailable' as const };
    const active = activeOrderAccount(shard, hash);
    const state = readDebtAccount(active.data, holder, id);
    if (state.phase === 0) return { id: String(id), address, status: 'unavailable' as const };
    if (!state.debt || state.debt.slot !== request.slot || state.debt.owner.toRawString() !== request.owner) return null;
    return { id: String(id), address, status: state.phase === 1 ? 'open' as const : 'claimed' as const,
      debtBoc: state.debt.cell.toBoc().toString('base64') };
  }));
  const response = {
    schema: 'tonswap-owed-accounts-v1' as const, releaseId: manifest.releaseId, manifestHash: manifest.manifestHash,
    asOf: { masterchainSeqno: c.head.seqno, unixTime: c.head.utime, blockRootHash: c.head.rootHashHex },
    request: { owner: request.owner, holder: request.holder, slot: request.slot },
    start: String(start), end: String(end), nextId: String(c.state.nextId), journal: c.state.journal.toString(16).padStart(64,'0'),
    totalRaw: String(c.state.totals.get(request.slot) ?? 0n), tokenRoot: c.token.root,
    holderWallet: c.holderWallet.wallet, ownerWallet: c.ownerWallet.wallet,
    entries: entries.filter(entry => entry !== null),
  };
  if (Buffer.byteLength(JSON.stringify(response)) > EVIDENCE_ANSWER_BYTES) throw new ProductEvidenceError(422, 'evidence_too_large');
  signal?.throwIfAborted();
  assertFreshHeadTime(c.head.utime);
  return response;
}
export async function collectOwedOperationEvidence(manifest:RuntimeReleaseManifest,source:ChainSource,store:PhysicalEvidenceStore,parsed:ReturnType<typeof readOwedOperationRequest>,signal?:AbortSignal){
  const p=parsed.request,c=await readOwedHolder(manifest,source,p,signal),pins=new Map([[p.holder,c.pin.codeHash],[c.holderWallet.wallet,c.token.walletCodeHash],[c.ownerWallet.wallet,c.token.walletCodeHash]]);
  check((c.state.format === 'accounts') === (p.kind === 'account'));
  let target = p.holder;
  if (p.kind === 'account') {
    check(c.state.format === 'accounts' && p.debtId !== undefined && BigInt(p.debtId) < c.state.nextId);
    const code = debtAccountCode(activeOrderAccount(c.shard,c.pin.codeHash).code,manifest.templates.JettonOwedAccount);
    target = debtAccountAddress(Address.parse(p.holder),BigInt(p.debtId),code).toRawString();
    pins.set(target,manifest.templates.JettonOwedAccount);
  }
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
      if (c.state.format === 'archive') archiveContext(c,p).readState(shard,emptyOwedArchive(),false);
      else {
        const state = readHolderLedger(activeOrderAccount(shard,c.pin.codeHash).data,c.pin.role,c.identityManifest,p.holder);
        check(state.format === 'accounts' && state.slots.get(p.slot)?.master === c.token.root);
      }
    }
  }
  signal?.throwIfAborted();assertFreshHeadTime(c.head.utime);
  return boundProductResponse({schema:'tonswap-owed-operation-evidence-v1' as const,releaseId:manifest.releaseId,manifestHash:manifest.manifestHash,asOf:{masterchainSeqno:c.head.seqno,unixTime:c.head.utime,blockRootHash:c.head.rootHashHex},request:{kind:p.kind,owner:p.owner,holder:p.holder,slot:p.slot,bodyHash:p.bodyHash,...(p.kind === 'account' ? {debtId:p.debtId} : {})},...graph});
}

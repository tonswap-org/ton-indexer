import { Address, beginCell, Cell, contractAddress, loadMessage } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { currentT3WalletAddress, readCurrentT3Wallet, readCurrentT3RecordState } from '../ledger/currentT3State';
import { t3Attempt } from '../ledger/currentT3Wire';
import { orderCell, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { createPhysicalEvidenceReader, type PhysicalBoundary, type PhysicalEvidenceStore, type PhysicalGap } from './physicalEvidence';
import { isProvenAbsentWallet } from './productEvidence';
import { readT3OperationRequest, T3EvidenceError, type CurrentT3Request } from './t3OperationRequest';

/** A redemption names the wallet whose original burn selects its T3WalletRecord. */
export function readT3WalletClaimRequest(value: unknown, manifest: RuntimeReleaseManifest) {
 const parsed = readT3OperationRequest(value, manifest);
 if (parsed.request.kind !== 'redeem') throw new T3EvidenceError(400, 'bad_request');
 return { ...parsed, request: parsed.request as Extract<CurrentT3Request, { kind: 'redeem' }> };
}

export type T3RecordBurnEvidence = {
 schema:'tonswap-t3-wallet-record-evidence-v1';releaseId:string;manifestHash:string;
 asOf:{masterchainSeqno:number;unixTime:number;blockRootHash:string};
 request:{kind:'redeem';owner:string;wallet:string;bodyHash:string};
 coverage:{complete:boolean;gaps:PhysicalGap[]};wallet:{address:string;codeBoc:string;dataBoc:string};
 record:{address:string;codeBoc:string;dataBoc:string}|null;transactions:OrderTransactionEvidence[];
};
function embedded(root:Cell,hash:string):Cell{
 const stack=[root],visited=new Set<string>();
 while(stack.length){const cell=stack.pop()!,id=cell.hash().toString('hex');if(id===hash)return cell;
  if(!visited.has(id)){visited.add(id);stack.push(...cell.refs);}}
 throw new T3EvidenceError(503,'upstream_unavailable');
}

/** The wallet's immutable original burn selects exactly one record. Only its own history can add later owner commands. */
export async function collectT3RecordBurnEvidence(manifest:RuntimeReleaseManifest,source:ChainSource,store:PhysicalEvidenceStore,
 parsed:ReturnType<typeof readT3WalletClaimRequest>,signal?:AbortSignal):Promise<T3RecordBurnEvidence>{
 const p=parsed.request,hub=manifest.contracts.T3Hub!,head=await source.head({signal});assertFreshHeadTime(head.utime);
 if(manifest.network!=='ton:'+source.network)throw new T3EvidenceError(503,'upstream_unavailable');
 const token=manifest.tokens.find(t=>t.root===hub.address);
 if(!token||token.masterCodeHash!==hub.codeHash||token.walletCodeHash!==manifest.templates.T3Wallet||!manifest.templates.T3WalletRecord)throw new T3EvidenceError(503,'upstream_unavailable');
 const reader=createPhysicalEvidenceReader(source,store,head,{signal,newTransactions:64}),wallet=await reader.current(p.wallet);
 if(!wallet.codeBoc||!wallet.dataBoc)throw new T3EvidenceError(503,'upstream_unavailable');
 const code=orderCell(wallet.codeBoc),state=readCurrentT3Wallet(wallet.dataBoc);
 if(code.hash().toString('hex')!==manifest.templates.T3Wallet||state.owner!==p.owner||state.master!==hub.address||state.proofCodeHash!==manifest.templates.T3RecoveryProof||
  currentT3WalletAddress(Address.parse(p.owner),Address.parse(hub.address),state.proofCodeHash,code)!==p.wallet)throw new T3EvidenceError(400,'bad_request');
 const childCode=embedded(code,manifest.templates.T3WalletRecord);
 const result:T3RecordBurnEvidence={schema:'tonswap-t3-wallet-record-evidence-v1',releaseId:manifest.releaseId,manifestHash:manifest.manifestHash,
  asOf:{masterchainSeqno:head.seqno,unixTime:head.utime,blockRootHash:head.rootHashHex},request:{kind:'redeem',owner:p.owner,wallet:p.wallet,bodyHash:p.bodyHash},
  coverage:{complete:false,gaps:[]},wallet:{address:p.wallet,codeBoc:wallet.codeBoc,dataBoc:wallet.dataBoc},record:null,transactions:[]};
 const rows=new Map<string,PhysicalBoundary>(),add=(row:PhysicalBoundary)=>{rows.set(row.evidence.account+':'+verifyOrderTransaction(row.evidence).hash,row);};
 try{
  if(!p.dispatch)throw Error('Missing original burn');
  const origin=await reader.exact(p.wallet,p.dispatch.lt,p.dispatch.hash),tx=verifyOrderTransaction(origin.evidence),input=tx.tx.inMessage;
  if(!tx.succeeded||input?.info.type!=='internal'||input.info.bounced||input.info.src.toRawString()!==p.owner||!input.body.equals(parsed.body))throw Error('Original burn differs');
  const candidates=tx.tx.outMessages.values().filter(m=>m.info.type==='internal'&&m.info.dest.toRawString()===hub.address&&m.body.bits.length===32&&m.body.refs.length===1&&m.body.beginParse().loadUint(32)===0x54335742);
  if(candidates.length!==1)throw Error('Missing original burn attempt');
  const a=t3Attempt(candidates[0].body.refs[0]);
  if(!a.burn||a.originLt!==tx.tx.lt||a.attempt!==0n||a.sentAt!==tx.tx.now||a.owner!==p.owner||a.recipient!==p.owner||a.amount!==BigInt(p.amountRaw)||a.queryId!==BigInt(p.queryId)||!a.customPayload?.equals(parsed.intent))throw Error('Burn terms differ');
  add(origin);
  const data=beginCell().storeAddress(Address.parse(p.wallet)).storeUint(a.id,64).storeUint(0,2).storeUint(0,64).storeUint(a.originLt,64).storeUint(0,256).storeUint(0,16).storeUint(0,32).endCell();
  // A burn whose payout never failed has no record: its account is proven absent at the head.
  const address=contractAddress(0,{code:childCode,data}).toRawString(),observed=await source.getAccountState(address,{at:head,signal});
  const child=isProvenAbsentWallet(observed,head)?observed:await reader.current(address);
  if(child.accountState==='active'){
   if(!child.codeBoc||!child.dataBoc||!orderCell(child.codeBoc).equals(childCode))throw Error('Unexpected record code');
   const current=readCurrentT3RecordState(child.dataBoc);
   if(current.wallet!==p.wallet||current.id!==a.id||current.originLt!==a.originLt||current.terms!==BigInt('0x'+a.cell.refs[0].hash().toString('hex')))throw Error('Unexpected record identity');
   result.record={address,codeBoc:child.codeBoc,dataBoc:child.dataBoc};
   const history=await reader.history(address,child,256);result.coverage.gaps.push(...history.gaps);
   if(!history.complete)throw Error('Incomplete record history');
   for(const step of history.rows){
    const t=verifyOrderTransaction(step.evidence),m=t.tx.inMessage;
    if(!t.succeeded||m?.info.type!=='internal'||m.info.bounced||m.body.bits.length<32)continue;
    const action=m.body.beginParse().loadUint(32);
    if(action===0x54335846&&m.info.src.toRawString()===p.wallet){add(step);add(await reader.sender(p.wallet,step));continue;}
    if(action!==0x54335843&&action!==0x54335852)continue;
    add(step);
    if(action===0x54335843)add(await reader.sender(p.owner,step));
    for(const raw of t.outgoing.values()){
     const out=loadMessage(raw.beginParse());if(out.info.type!=='internal'||out.info.dest.toRawString()!==p.wallet||out.body.bits.length!==32)continue;
     if([0x54335750,0x54335753].includes(out.body.beginParse().loadUint(32)))add(await reader.consumer(p.wallet,raw,step));
    }
   }
  }else if(child.accountState!=='uninitialized')throw Error('Unknown burn record state');
 }catch(error){if(signal?.aborted)throw error;result.coverage.gaps.push({code:'burn_record_evidence_unavailable',account:p.wallet});}
 if(rows.size>256)throw new T3EvidenceError(422,'evidence_too_large');
 result.transactions=[...rows.values()].sort((a,b)=>{const x=verifyOrderTransaction(a.evidence).tx.lt,y=verifyOrderTransaction(b.evidence).tx.lt;return x<y?-1:x>y?1:0;}).map(row=>row.evidence);
 result.coverage.complete=!result.coverage.gaps.length;
 assertFreshHeadTime(head.utime);if(Buffer.byteLength(JSON.stringify(result))>8*1024*1024)throw new T3EvidenceError(422,'evidence_too_large');
 return result;
}

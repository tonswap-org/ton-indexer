/** Native source-bound holders and exact original causal graph; synthetic
 * sandbox heads/transport do not constitute public consensus qualification. */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Address, Cell, loadMessage } from '@ton/core';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { readCurrentOwedState, owedHolderPin } from '../runtime/currentOwedState';
import { collectOwedEvidence, collectOwedOperationEvidence, readOwedOperationRequest, readOwedEvidenceContext } from '../runtime/owedEvidence';
import { collectProductPhysicalGraph } from '../runtime/productEvidence';
import { ProductEvidenceError } from '../runtime/productEvidence';
import { currentOwedFixture } from './support/currentOwedFixture';
import { currentOwedNativeAdapter } from './support/currentOwedNativeAdapter';

async function main(){
 const directory=process.argv[2];const order=['layouts','direct-refused','archive-refused','direct-delivered','archive-delivered','protected-failed','protected-marked','protected-delivered'];const rank=(file:string)=>order.indexOf(file.replace(/-(default|x6)\.json$/,''));const files=directory?readdirSync(directory).filter(f=>f.endsWith('.json')).sort((a,b)=>(a.endsWith('-x6.json')?1:0)-(b.endsWith('-x6.json')?1:0)||rank(a)-rank(b)):[];const fixtures=directory?(function*(){for(const file of files)yield{file,capture:JSON.parse(readFileSync(join(directory,file),'utf8'))};})():currentOwedFixture().cases();const now=Date.now;let cases=0,layouts=0;
 try{for(const{file,capture:c}of fixtures){
  if(c.schema==='tonswap-current-owed-layout-native-v1'){
   assert.equal(c.holders.length,11);for(const h of c.holders){const row=c.currentAccounts.find((r:any)=>r.address===h.address);assert(row);const pin=owedHolderPin(c.manifest,h.address);assert.equal(pin.role,h.role);assert.equal(pin.codeHash,h.codeHash);const state=readCurrentOwedState(activeOrderAccount(orderShard(row.originalShardAccountBoc,h.address).shard,pin.codeHash).data,pin.role,c.manifest,h.address);assert(state.slots.size>0);assert(state.owed.size===0||[...state.owed.values()].every(v=>v.total===0n));layouts++;}continue;
  }
  if(!c.plan)continue;const p=c.plan,a=currentOwedNativeAdapter(c);Date.now=()=>a.head.utime*1000;
  const request={...p.scope,kind:p.kind,queryId:p.queryId,amountRaw:p.amountRaw,bodyBoc:p.bodyBoc,bodyHash:p.bodyHash,valueNano:p.valueNano,dispatch:c.dispatch},parsed=readOwedOperationRequest(request,a.manifest);
  const result=await collectOwedOperationEvidence(a.manifest,a.source,a.store,parsed);assert(result.coverage.complete,`${file}: ${JSON.stringify(result.coverage)}`);assert(result.transactions.length<=256);
  const ids=new Set(result.transactions.map(r=>{const t=verifyOrderTransaction(r);return `${r.account}:${t.tx.lt}:${t.hash}`;}));
  // The operation proof includes the exact owner dispatch and the physical
  // claim legs, including any successful retry and recipient credit. The
  // permissionless MARK updates recovery state and only returns TON excess;
  // the wallet-claim proof authenticates that state separately.
  for (const row of c.transactions) {
    const t = verifyOrderTransaction(row);
    const originalOwner = row.account === p.scope.owner && String(t.tx.lt) === c.dispatch.lt && t.hash === c.dispatch.hash;
    if (!originalOwner && ![p.scope.holder, p.from.address, p.to.address].includes(row.account)) continue;
    const message = t.incoming && loadMessage(t.incoming.beginParse());
    const mark = row.account === p.from.address && message?.info.type === 'internal' && !message.info.bounced
      && message.body.bits.length >= 32 && message.body.beginParse().preloadUint(32) === 0x5433574b;
    if (mark) continue;
    const id = `${row.account}:${t.tx.lt}:${t.hash}`;
    assert(ids.has(id), `${file}: original claim leg missing ${id}`);
  }
  const original=c.transactions.find((r:any)=>r.account===p.scope.holder);assert(original);const originalTx=verifyOrderTransaction(original);a.control.missingBoundary=`${original.account}:${originalTx.tx.lt}:${originalTx.hash}`;const missing=await collectOwedOperationEvidence(a.manifest,a.source,a.store,parsed);assert.equal(missing.coverage.complete,false);a.control.missingBoundary='';
  // The direct/archive owner candidate is independently reconstructed from
  // original holder state/history. The response does not assert delivery.
  // The holder's archive replay is kept with the store; a request the replay has not reached the current state for
  // is unavailable, and the next one resumes it.
  let discovery:Awaited<ReturnType<typeof collectOwedEvidence>>|undefined,requests=0;for(;requests<160&&!discovery;requests++){try{discovery=await collectOwedEvidence(a.manifest,a.source,a.store,p.scope);}catch(error){if(!(error instanceof ProductEvidenceError&&error.status===503))throw error;}}assert(discovery,'Bounded complete native archive required');if(requests>1)console.log(file,'archive replay reached the current state after',requests,'requests');assert(discovery.coverage.complete);const context=await readOwedEvidenceContext(a.manifest,a.source,p.scope);const book=context.state.owed.get(p.scope.slot);assert.equal(discovery.directRaw,String(book?.entries.get(Address.parse(p.scope.owner))??0n));
  if(file.includes('refused')){
   const sourceRows=c.completeTransactions.filter((row:any)=>row.account===p.from.address).map((row:any)=>({row,t:verifyOrderTransaction(row)})).sort((x:any,y:any)=>x.t.tx.lt<y.t.tx.lt?-1:1);assert(sourceRows.length>256,'Real shared source history must exceed response bound');// The frozen source is proved from the transaction that froze it: that row is required, rows before it are not read.
   const freeze=sourceRows.find((r:any)=>r.t.tx.lt<BigInt(c.dispatch.lt)&&r.t.tx.oldStatus==='active'&&r.t.tx.endStatus==='frozen');assert(freeze,'The source froze before the dispatch');a.control.missingBoundary=`${p.from.address}:${freeze.t.tx.lt}:${freeze.t.hash}`;const missingHistory=await collectOwedOperationEvidence(a.manifest,a.source,a.store,parsed);assert.equal(missingHistory.coverage.complete,false,'Missing pre-dispatch freezing transaction must refuse');a.control.missingBoundary='';const genesis=sourceRows[0];assert(genesis.t.tx.lt<freeze.t.tx.lt&&genesis.t.tx.oldStatus==='uninitialized');a.control.missingBoundary=`${p.from.address}:${genesis.t.tx.lt}:${genesis.t.hash}`;assert.equal((await collectOwedOperationEvidence(a.manifest,a.source,a.store,parsed)).coverage.complete,true,'A row before the freeze is not needed');a.control.missingBoundary='';
   const pins=new Map([[p.scope.holder,context.pin.codeHash],[p.from.address,context.token.walletCodeHash],[p.to.address,context.token.walletCodeHash]]);
   // The shared source wallet's history exceeds the response bound; it is never walked, only its rows of this claim are found.
   const shared=await collectProductPhysicalGraph(a.source,a.store,a.head,{owner:p.scope.owner,target:p.scope.holder,body:Cell.fromBase64(p.bodyBoc),dispatch:c.dispatch,pins,products:[p.scope.holder,p.from.address],includeAccounts:[p.to.address]});
   assert(!shared.transactions.some(row=>row.account===p.from.address&&verifyOrderTransaction(row).tx.lt<BigInt(c.dispatch.lt)),'shared source wallet history is not returned');
  }
  cases++;console.log(file,result.transactions.length,'exact causal rows; missing originals/provenance refused');
 }}finally{Date.now=now;}
 assert.equal(cases,14);assert.equal(layouts,22);console.log(`${cases} native owed operation/discovery cases and ${layouts} native holder layouts passed.`);
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});

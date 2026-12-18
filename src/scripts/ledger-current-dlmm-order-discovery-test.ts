import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { currentDlmmMarketOriginals } from './support/currentDlmmFixture';
import { currentDlmmMarketGraphFixture } from './support/currentDlmmMarketGraphFixture';
import { currentDlmmProjectionFixture } from './support/currentDlmmProjectionFixture';
import { currentDlmmBindingFromManifest, verifyCurrentT3Transaction } from '../ledger/currentDlmmPhysical';
import { LedgerGraphBuilder } from '../ledger/graph';
import { createJettonWalletReader } from '../data/jettonWallet';
import type { WalletIdentityStore } from '../ledger/identities';
import type { PostgresLedgerStore } from '../ledger/store';
async function main(){for(const config of ['default','x6']){
 const c=currentDlmmMarketOriginals().find(c=>c.file===`order-0-filled-${config}.json`)!,f=currentDlmmMarketGraphFixture(c),binding={release:f.binding.release,pools:[{pool:f.binding.pool,market:f.binding.market,t3:f.binding.t3,x:f.binding.x,wallets:f.wallets}]},input=currentDlmmProjectionFixture({binding,request:{owner:c.original.wallet},transactions:f.evidence});
 const identities={resolve:async(a:string)=>input.wallets.get(a)??null,known:async()=>null,reader:createJettonWalletReader({source:f.source,tokens:f.binding.release.tokens.map(t=>({master:t.root,masterCodeHash:t.masterCodeHash,walletCodeHash:t.walletCodeHash}))})} as unknown as WalletIdentityStore;
 const graph=new LedgerGraphBuilder('localnet', f.source, f.ledger.store as PostgresLedgerStore, identities, f.ledger.refreshDependency.bind(f.ledger),
   { currentDlmmBinding: currentDlmmBindingFromManifest(f.binding.release) });
 // The owner's first signed transaction is release setup, unrelated to the order (before its creation dispatch).
 const setup=c.completeTransactions.map(verifyCurrentT3Transaction).find((t:any)=>t.account===c.original.wallet&&t.tx.inMessage?.info.type==='external-in')!,create=c.actions.find((a:any)=>a.kind==='create');
 assert(setup&&create&&BigInt(setup.tx.lt)<BigInt(create.ownerDispatch.lt),'owner setup precedes the order');
 const ownerGeneration=f.dependencies.find(d=>d.account===c.original.wallet)!.generation,result=await graph.build(c.original.wallet,ownerGeneration,{boundary:f.adapter.head});
 assert.equal(result.bindings[`current-dlmm-orders:${f.binding.release.contracts.SpotOrderFactory!.address}`],true,JSON.stringify(result.issues));assert(result.currentDlmmBinding?.pools[0].wallets.some(w=>w.owner===c.original.order));assert(result.chains.has(c.original.order));assert.equal(result.chains.get(c.original.wallet)!.transactions.length,f.histories.get(c.original.wallet)!.length);assert(result.chains.get(c.original.wallet)!.transactions.some(t=>t.lt===String(setup.tx.lt)),'unrelated original setup remains in ordinary owner history');
 f.control.getterOutage=true;const missing=await graph.build(c.original.wallet,ownerGeneration,{boundary:f.adapter.head});assert.equal(missing.bindings[`current-dlmm-orders:${f.binding.release.contracts.SpotOrderFactory!.address}`],false);assert(missing.issues.includes('dlmm_current_order_discovery_unavailable'));f.control.getterOutage=false;f.control.missingBoundary=c.original.wallet;const withoutOriginal=await graph.build(c.original.wallet,ownerGeneration,{boundary:f.adapter.head});assert.equal(withoutOriginal.bindings[`current-dlmm-orders:${f.binding.release.contracts.SpotOrderFactory!.address}`],false);assert(withoutOriginal.issues.includes('dlmm_current_order_discovery_unavailable'));console.log(config,'original factory/child and canonical input-wallet graph qualified; getter outage and missing original owner boundary retained unresolved');
 // The factory serves every user. Ten thousand transactions for other users are
 // not this owner's evidence: only the factory's exchanges with the owner and
 // its orders are read, so the factory's lifetime is no bound on discovery.
 f.control.missingBoundary='';const factory=f.binding.release.contracts.SpotOrderFactory!.address,stored=f.ledger.store.rawHistory.bind(f.ledger.store),template=f.histories.get(factory)![0],stranger=`0:${'5a'.repeat(32)}`;
 const others=Array.from({length:10_001},(_,i)=>({account:factory,raw:{...template.raw,lt:String(i+1),hash:createHash('sha256').update(`other:${i}`).digest('base64'),inMessage:{...template.raw.inMessage,source:stranger,createdLt:String(i+1)},outMessages:[]}}));
 (f.ledger.store as any).rawHistory=async(generation:string)=>{const rows=await stored(generation);return rows[0]?.account===factory?[...others,...rows]:rows;};
 const busy=await graph.build(c.original.wallet,ownerGeneration,{boundary:f.adapter.head});
 assert.equal(busy.chains.get(factory)!.transactions.length,10_001+f.histories.get(factory)!.length);
 assert.equal(busy.bindings[`current-dlmm-orders:${factory}`],true,`a busy factory stays readable: ${JSON.stringify(busy.issues)}`);assert(!busy.issues.includes('dlmm_current_order_discovery_unavailable'));
 assert(busy.sharedAccounts.includes(factory)&&busy.sharedAccounts.includes(f.binding.pool)&&!busy.sharedAccounts.includes(c.original.order)&&!busy.sharedAccounts.includes(c.original.wallet),'release contracts are shared chains; the owner and its order are not');
 }console.log('Current Order discovery: production native default/x6 positive, refusal and busy-factory cases passed.');}
void main().catch(e=>{console.error(e);process.exitCode=1;});

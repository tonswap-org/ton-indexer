import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import fastify from 'fastify';
import { currentDlmmMarketOriginals } from './support/currentDlmmFixture';
import { currentDlmmMarketGraphFixture } from './support/currentDlmmMarketGraphFixture';
import type { AccountStateResponse } from '../data/dataSource';
import { CurrentDlmmMarketGraphBuilder, provenEmptyMarketWallet } from '../ledger/currentDlmmMarketGraph';
import { currentT3MarketBoundary, currentT3OriginalBoundary, currentT3ProjectionBoundary } from '../ledger/currentT3Proof';
import { verifyCurrentPerpsTransaction } from '../ledger/currentPerpsProof';
import { verifyCurrentOptionTransaction } from '../ledger/currentOptionsProof';
import { verifyLaunchpadTransaction } from '../ledger/currentLaunchpadProof';
import { verifyCurrentT3Transaction, type CurrentT3TransactionEvidence } from '../ledger/currentDlmmPhysical';
import { boundaryState, boundaryTransaction } from '../runtime/physicalEvidence';
import { projectCurrentDlmmMarket } from '../ledger/currentDlmmMarketProjection';
import { DlmmMarketService } from '../ledger/marketService';
import { registerMarketLedgerRoutes } from '../ledger/marketRoutes';
import { PostgresMarketStore } from '../ledger/marketStore';
import type { CurrentDlmmMarketProjection } from '../ledger/currentDlmmMarketTypes';
import type { LedgerSqlPool } from '../ledger/store';
import type { Logger } from '../utils/logger';
const logger:Logger={info:()=>{},warn:()=>{},error:()=>{},debug:()=>{}};

function checkMarketBoundary(original: CurrentT3TransactionEvidence) {
 const {account} = original;
 const node = {account,raw:boundaryTransaction({evidence:original,seqno:2})} as Parameters<typeof currentT3MarketBoundary>[0];
 const before = boundaryState(account,original.beforeShardAccountBoc,1);
 const after = boundaryState(account,original.afterShardAccountBoc,2);
 const {evidence,hash} = currentT3MarketBoundary(node,before,after);
 assert.deepEqual(evidence,original);
 assert.equal(hash,currentT3OriginalBoundary(node,before,after).hash);
 for (const [product, verify] of [
  ['dlmm', verifyCurrentT3Transaction], ['perps', verifyCurrentPerpsTransaction],
  ['options', verifyCurrentOptionTransaction], ['launchpad', verifyLaunchpadTransaction],
 ] as const) {
  const checked = currentT3ProjectionBoundary(node,before,after,product);
  assert.deepEqual(checked, {evidence:original,hash});
  const row = checked.evidence;
  const verified = verify(row);
  assert.equal(verified.hash,hash);
  assert.equal(verify(row),verified);
  for (const key of ['account','transactionBoc','beforeShardAccountBoc','afterShardAccountBoc'] as const) {
   row[key] = key === 'account' ? '0:'+'a'.repeat(64) : '!';
   assert.throws(()=>verify(row),Error,product+' changed '+key+' must invalidate verification');
   row[key] = original[key];
  }
  assert.throws(()=>currentT3ProjectionBoundary(node,before,{...after,state:{...after.state,balance:'-1'}},product),/state_snapshot_mismatch/);
  assert.throws(()=>currentT3ProjectionBoundary(node,before,{...after,state:{...after.state,shardAccountBoc:undefined}},product),/original_state_boundary_unavailable/);
 }
 assert.throws(()=>currentT3MarketBoundary({...node,account:'0:'+'b'.repeat(64)},before,after));
 assert.throws(()=>currentT3MarketBoundary({...node,raw:{...node.raw,rawBoc:'!'}},before,after));
 assert.throws(()=>currentT3MarketBoundary(node,before,{...after,state:{...after.state,balance:'-1'}}),/state_snapshot_mismatch/);
 assert.throws(()=>currentT3MarketBoundary(node,before,{...after,state:{...after.state,lastTxLt:'0'}}),/state_snapshot_cursor_mismatch/);
}

async function main(){
 const wallet='0:'+'1'.repeat(64);
 const boundary={workchain:-1,shard:'-9223372036854775808',seqno:22,utime:88,rootHashHex:'a'.repeat(64),fileHashHex:'b'.repeat(64)};
 const {utime,...block}=boundary;
 const anchor={shardBlock:{...block,workchain:0,seqno:34},genUtime:utime-1};
 const absent:AccountStateResponse={accountState:'uninitialized',provenAbsent:true,balance:'0',sourceMasterchain:boundary,
   anchor,codeBoc:null,dataBoc:null,codeHash:null};
 const complete={head_lt:null,head_hash:null,complete:true,source_complete:true};
 const source={getAccountState:async (address:string,options?:{at?:unknown})=>{
   assert.equal(address,wallet);assert.equal(options?.at,boundary);return absent;
 }};
 assert(await provenEmptyMarketWallet(source,wallet,boundary,complete,true,0));
 for (const overrides of [{head_lt:'0'},{head_hash:'0'.repeat(64)},{complete:false},{source_complete:false}]) {
   assert(!await provenEmptyMarketWallet(source,wallet,boundary,{...complete,...overrides},true,0));
 }
 assert(!await provenEmptyMarketWallet(source,wallet,boundary,complete,false,0));
 assert(!await provenEmptyMarketWallet(source,wallet,boundary,complete,true,1));
 for (const overrides of [{provenAbsent:undefined},{sourceMasterchain:{...boundary,rootHashHex:'c'.repeat(64)}},
   {anchor:undefined},{anchor:{...anchor,genUtime:utime+1}},{balance:'1'},{codeHash:'f'.repeat(64)},
   {lastTxLt:'0'},{shardAccountBoc:'malformed'},{dataBoc:'malformed'}]) {
   assert(!await provenEmptyMarketWallet({getAccountState:async()=>({...absent,...overrides})},wallet,boundary,complete,true,0));
 }
 console.log('Empty market wallet requires complete history and exact current absence proof');
 const originals=currentDlmmMarketOriginals();for(const config of ['default','x6']){
 const f=currentDlmmMarketGraphFixture(originals.find(c=>c.file===`order-0-filled-${config}.json`)),builder=new CurrentDlmmMarketGraphBuilder(f.ledger,f.source),g=await builder.build(f.binding);
 if(g.issues.length)console.log('graph diagnostic',g.issues,f.adapter.control,f.adapter.refusedAccounts);assert.deepEqual(g.issues,[],`${config} actual current graph`);const p=projectCurrentDlmmMarket(f.binding,g.evidence,g.wallets,g.dependencies,g.executionSeqnos,g.archives,g.anchors);assert.equal(p.observations.length,3,JSON.stringify(p.candidates));assert.equal(p.historyComplete,true,JSON.stringify(p.issues));
 checkMarketBoundary(g.evidence.find(e=>e.account===f.binding.pool)!);
 checkMarketBoundary(g.evidence.find(e=>e.account!==f.binding.pool)!);
 const db=new PGlite(),pool={query:async(sql:string,args?:any[])=>args===undefined?(await db.exec(sql)).at(-1)??{rows:[]}:db.query(sql,args),connect:async()=>({...pool,release:()=>{}}),end:async()=>db.close()} as unknown as LedgerSqlPool,store=new PostgresMarketStore<CurrentDlmmMarketProjection>(pool,'dlmm-market-ledger-v2');await store.initialize();
 const service=new DlmmMarketService(f.ledger,f.source,store,[f.binding],logger);await service.stop();await service.sync(f.binding.pool);const first=await service.page(f.binding.pool,{});assert.equal(first.coverage?.schema,'dlmm-market-ledger-v2');assert.equal(first.coverage?.historyComplete,true);const generation=first.coverage!.generation;
 const app=fastify();registerMarketLedgerRoutes(app,service);await app.ready();const url=`/api/indexer/v1/markets/${encodeURIComponent(f.binding.pool)}`;
 const response=await app.inject(`${url}/observations?limit=1`);assert.equal(response.statusCode,200);assert.equal(response.headers['cache-control'],'no-store');const page=response.json();assert.equal(page.observations.length,1);assert.equal(page.observations[0].settlementMode,'physical-credit');assert(page.nextCursor);assert.equal((await app.inject(`${url}/observations?limit=1&cursor=${page.nextCursor}`)).json().coverage.generation,generation);
 assert.equal((await app.inject(`${url}/candidates?limit=1`)).json().candidates.length,1);assert.equal((await app.inject(`${url}/candidates?cursor=${page.nextCursor}`)).statusCode,400);
 for(const suffix of ['?limit=0','?limit=501','?from_utime=2&to_utime=1','?cursor=bad','?generation=bad'])assert.equal((await app.inject(`${url}/observations${suffix}`)).statusCode,400);
 assert.equal((await app.inject('/api/indexer/v1/markets/invalid/observations')).statusCode,400);assert.equal((await app.inject(`/api/indexer/v1/markets/${encodeURIComponent(f.binding.t3.root)}/observations`)).statusCode,404);
 const priorIdentityCalls=f.control.identityCalls;const limited=await new CurrentDlmmMarketGraphBuilder(f.ledger,f.source,1).build(f.binding);assert(limited.issues.includes('market_related_account_limit'));assert.equal(f.control.identityCalls,priorIdentityCalls,'identity RPC budget checked before discovery');assert.equal(projectCurrentDlmmMarket(f.binding,limited.evidence,limited.wallets,limited.dependencies,limited.executionSeqnos,limited.archives,limited.anchors).observations.length,0);
 if(config==='default'){
  const cached=new Map(f.states);
  for(const [key,row] of cached) if(!key.startsWith(f.binding.pool+':')){
   const seqno=f.adapter.head.seqno+1;
   f.states.set(key,{seqno,state:{...row.state,sourceMasterchain:{...row.state.sourceMasterchain,seqno}}});
  }
  const older=await builder.build(f.binding);
  assert(!older.evidence.some(e=>e.account!==f.binding.pool),'wallet evidence from after the pinned market head must not enter the projection');
  for(const [key,row] of cached)f.states.set(key,row);
 }
 f.control.badExecutionSeqno=true;
 await service.sync(f.binding.pool);
 const mismatched=await service.page(f.binding.pool,{});
 assert(mismatched.coverage!.issues.includes('market_execution_block_unavailable'));
 assert.equal(mismatched.coverage!.historyComplete,false);
 assert.equal(mismatched.coverage!.totalObservations,0,'transactions with no in-bound pool evidence cannot qualify an observation');
 assert.equal((await service.page(f.binding.pool,{generation})).coverage!.historyComplete,true);
 f.control.badExecutionSeqno=false;
 f.control.missingRootCacheContext=true;const sourceReads=f.control.rootSourceReads,refreshed=await builder.build(f.binding);assert(f.control.rootSourceReads>sourceReads,'old cache context refreshed from configured source');assert.equal(projectCurrentDlmmMarket(f.binding,refreshed.evidence,refreshed.wallets,refreshed.dependencies,refreshed.executionSeqnos,refreshed.archives,refreshed.anchors).historyComplete,true);f.control.missingRootSourceContext=true;const noContext=await builder.build(f.binding);assert(noContext.issues.includes('market_historical_precision_unavailable'));assert.equal(projectCurrentDlmmMarket(f.binding,noContext.evidence,noContext.wallets,noContext.dependencies,noContext.executionSeqnos,noContext.archives,noContext.anchors).historyComplete,false);f.control.missingRootCacheContext=false;f.control.missingRootSourceContext=false;
 f.control.stale=true;await service.sync(f.binding.pool);const stale=await service.page(f.binding.pool,{});assert.equal(stale.coverage!.historyComplete,false);assert(stale.coverage!.issues.includes('market_current_boundary_unavailable'));assert.equal((await service.page(f.binding.pool,{generation})).coverage!.historyComplete,true);f.control.stale=false;
 f.control.getterOutage=true;const missing=await builder.build(f.binding);assert(missing.issues.includes('market_current_identity_unavailable'));assert.equal(projectCurrentDlmmMarket(f.binding,missing.evidence,missing.wallets,missing.dependencies,missing.executionSeqnos,missing.archives,missing.anchors).observations.length,0);
 await app.close();await store.pool.end();console.log(`${config}: current original graph/service/API, strict execution-block precision, limits, getter outage and immutable pages passed`);
 }console.log('Current market service qualification passed. 現行の市場サービスの検証に合格しました。');}
void main().catch(e=>{console.error(e);process.exitCode=1;});

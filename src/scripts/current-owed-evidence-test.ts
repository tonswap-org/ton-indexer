import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Address, beginCell, Cell } from '@ton/core';
import { runtimeManifestFixture, runtimeAddress } from './fixtures/runtimeManifest';
import { readOwedJournalRequest, readOwedRequest, readOwedOperationRequest } from '../runtime/owedEvidence';
import { OWED_ROLES } from '../runtime/currentOwedState';
import { ProductEvidenceError } from '../runtime/productEvidence';
import { buildRuntimeManifestBundle } from '../config/releaseManifest';
import { registerRoutes } from '../api/routes';
import { buildOpenApi } from '../api/openapi';
import type { IndexerService } from '../indexerService';
async function run(){
  const manifest=runtimeManifestFixture(),owner=runtimeAddress(900);let count=0;
  const base={network:manifest.network.slice(4),releaseId:manifest.releaseId,manifestHash:manifest.manifestHash,owner,holder:manifest.contracts.SwapCoordinator!.address,slot:0};
  for(const holder of [...OWED_ROLES.flatMap(role=>manifest.contracts[role]?[manifest.contracts[role]!.address]:[]),...manifest.spotMarkets.map(m=>m.pool)]){assert.equal(readOwedRequest({...base,holder},manifest).holder,holder);count++;}
  for(const change of [{extra:1},{owner:'-1:'+'1'.repeat(64)},{owner:runtimeAddress(0)},{slot:-1},{slot:256},{slot:0.5},{slot:'0'},{holder:'0:'+'0'.repeat(64)},{manifestHash:'ff'.repeat(32)},{releaseId:'other'},{network:'mainnet'}]){assert.throws(()=>readOwedRequest({...base,...change},manifest),ProductEvidenceError);count++;}
  assert.equal(readOwedRequest({...base,holder:runtimeAddress(999)},manifest).holder,runtimeAddress(999),'Unknown pool is only a bounded candidate until canonical factory proof');count++;
  // A release owed claim: OWCL from the owner to one of the holder's debt accounts.
  const claimBody=(who:string)=>beginCell().storeUint(0x4f57434c,32).storeAddress(Address.parse(who)).endCell(), claim=claimBody(owner);
  const accountRequest={...base,kind:'account',debtId:'0',queryId:'1',amountRaw:'17',bodyBoc:claim.toBoc().toString('base64'),bodyHash:claim.hash().toString('hex'),
    valueNano:'1000',dispatch:{lt:'1',hash:'01'.repeat(32),valueNano:'1000'}};
  for (const debtId of ['0','1','18446744073709551615']) {
    assert.equal(readOwedOperationRequest({...accountRequest,debtId},manifest).request.debtId,debtId); count++;
  }
  const wrongOwner=claimBody(runtimeAddress(901)), trailing=beginCell().storeSlice(claim.beginParse()).storeBit(false).endCell();
  for (const change of [{extra:true},{owner:runtimeAddress(901)},{bodyHash:'ff'.repeat(32)},{bodyBoc:accountRequest.bodyBoc+'AA'},{amountRaw:'0'},{valueNano:'0'},{queryId:'01'},
    {dispatch:null},{dispatch:{...accountRequest.dispatch,lt:'0'}},{dispatch:{...accountRequest.dispatch,valueNano:'1001'}},
    {debtId:undefined},{debtId:'18446744073709551616'},{debtId:'01'},{kind:'direct'},{kind:'archive'},
    {bodyBoc:wrongOwner.toBoc().toString('base64'),bodyHash:wrongOwner.hash().toString('hex')},
    {bodyBoc:trailing.toBoc().toString('base64'),bodyHash:trailing.hash().toString('hex')}]) {
    assert.throws(()=>readOwedOperationRequest({...accountRequest,...change},manifest),ProductEvidenceError); count++;
  }
  const journal={...base,id:'3',head:'ab'.repeat(32)};
  assert.deepEqual(readOwedJournalRequest({...journal,limit:8,at:{lt:'5',hash:'cd'.repeat(32)}},manifest),{...journal,limit:8,at:{lt:'5',hash:'cd'.repeat(32)}});count++;
  for (const change of [{extra:true},{cursor:'0'},{id:undefined},{id:'01'},{head:'AB'.repeat(32)},{head:'ab'},{limit:0},{limit:9},{limit:'8'},{at:{lt:'0',hash:'cd'.repeat(32)}},{at:{lt:'5'}},{at:{lt:'5',hash:'cd'.repeat(32),x:1}},{at:null}])
    { assert.throws(()=>readOwedJournalRequest({...journal,...change},manifest),ProductEvidenceError); count++; }
  assert.throws(()=>readOwedJournalRequest({...journal,releaseId:'other'},manifest),(e:unknown)=>e instanceof ProductEvidenceError&&e.status===409);count++;
  const bundle=buildRuntimeManifestBundle(manifest),app=Fastify();let calls=0,unavailable=false;
  const collect=async(_p:any,signal?:AbortSignal)=>{calls++;assert(signal);if(unavailable)throw new ProductEvidenceError(503,'upstream_unavailable');return{coverage:{complete:false,gaps:[]}} as any;};
  registerRoutes(app,{network:'testnet'},{} as IndexerService,undefined,undefined,undefined,undefined,bundle.contracts,bundle.metadata,{source:{} as any,orders:{page:async()=>{throw Error();},owedEvidence:collect,owedOperationEvidence:collect,owedJournal:collect}});
  try{for(const[name,payload]of [['evidence',base],['operation-evidence',accountRequest],['journal',journal]] as const){const url=`/api/indexer/v1/owed/${name}`;
    for(let i=0;i<2;i++){const r=await app.inject({method:'POST',url,payload});assert.equal(r.statusCode,200,r.body);assert.equal(r.headers['cache-control'],'no-store');assert.equal(r.headers['x-tonswap-release'],manifest.manifestHash);}
    assert.equal((await app.inject({method:'POST',url:url+'?extra=1',payload})).statusCode,400);
    assert.equal((await app.inject({method:'POST',url,payload:{...payload,extra:true}})).statusCode,400);
    assert.equal((await app.inject({method:'POST',url,payload,headers:{'x-tonswap-release':'ff'.repeat(32)}})).statusCode,409);
    assert.equal((await app.inject({method:'POST',url,payload:{...payload,extra:'a'.repeat(192*1024)}})).statusCode,413);
    unavailable=true;assert.equal((await app.inject({method:'POST',url,payload})).statusCode,503);unavailable=false;
    assert((buildOpenApi({network:'testnet'} as any) as any).paths[url]);
  }assert.equal(calls,9);const info=(await app.inject('/api/indexer/v1/service-info')).json();assert(info.endpoints.owedEvidence&&info.endpoints.owedOperationEvidence&&info.endpoints.owedJournal==='/api/indexer/v1/owed/journal');
  }finally{await app.close();}
  console.log(`${count} exact current owed request assertions, API release/size/no-store/deadline/service-discovery gates passed.`);
}
run().catch(error=>{console.error(error);process.exitCode=1;});

import { createOperationEvidenceGate } from '../runtime/operationEvidenceGate';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {Cell,loadTransaction} from '@ton/core';
import type {OrderTransactionEvidence} from '../orders/evidence';
import {readLaunchpadOwedArchiveRequest,collectLaunchpadOwedArchiveEvidence} from '../runtime/launchpadOwedArchiveEvidence';
import {originalProductCaptureAdapter} from './current-launchpad-native-evidence-test';
function archiveCaptureAdapter(c:any){
 const originals=new Map<string,{evidence:OrderTransactionEvidence;seqno:number}>(),latest=new Map<string,{evidence:OrderTransactionEvidence;lt:bigint}>();
 for(const evidence of c.completeTransactions as OrderTransactionEvidence[]){
  const cell=Cell.fromBase64(evidence.transactionBoc),tx=loadTransaction(cell.beginParse());
  originals.set(`${evidence.account}:${tx.lt}:${cell.hash().toString('hex')}`,{evidence,seqno:c.head.seqno});
  if(!latest.has(evidence.account)||latest.get(evidence.account)!.lt<tx.lt)latest.set(evidence.account,{evidence,lt:tx.lt});
 }
 const observed=new Set(c.calls.filter((call:any)=>call.kind==='account').map((call:any)=>call.address));
 // Current account observations still verify against their original latest
 // transition. The production reader verifies every requested historical BOC.
 const a=originalProductCaptureAdapter({...c,completeTransactions:[...latest].filter(([address])=>observed.has(address)).map(([,row])=>row.evidence)});
 const withheld=(account:string,lt:string|bigint,hash:string)=>a.control.missingAccount===account||a.control.missingBoundary===`${account}:${lt}:${hash}`;
 a.store.evidenceBoundary=async(account,lt,hash)=>withheld(account,lt,hash)?null:originals.get(`${account}:${lt}:${hash}`)??null;
 // Every original row, oldest first per account, as the persistent store serves retained rows to forward replays.
 const ordered=new Map<string,{lt:bigint;hash:string;evidence:OrderTransactionEvidence;seqno:number}[]>();
 for(const [key,row] of originals){const [workchain,id,lt,hash]=key.split(':'),account=`${workchain}:${id}`;ordered.set(account,[...ordered.get(account)??[],{lt:BigInt(lt),hash,...row}]);}
 for(const rows of ordered.values())rows.sort((x,y)=>x.lt<y.lt?-1:x.lt>y.lt?1:0);
 a.store.evidenceAfter=async(account,lt,limit)=>(ordered.get(account)??[]).filter(row=>row.lt>BigInt(lt)).slice(0,limit).filter(row=>!withheld(account,row.lt,row.hash)).map(row=>({lt:row.lt.toString(),hash:row.hash,evidence:row.evidence,seqno:row.seqno}));
 return a;
}
async function main(){
 const[directory,output,selectedStage]=process.argv.slice(2);assert(isAbsolute(directory)&&isAbsolute(output));const cases:unknown[]=[],now=Date.now;
 const stages=['appended','consumed','appended-again'];assert(!selectedStage||stages.includes(selectedStage));
 try{for(const stage of selectedStage?[selectedStage]:stages){const started=performance.now();
  const dir=join(directory,stage),file=readdirSync(dir).find(f=>f.endsWith('-complete.json'));assert(file);
  const bytes=readFileSync(join(dir,file)),metadataBytes=readFileSync(join(dir,'archive.json')),c=JSON.parse(bytes.toString()),expected=JSON.parse(metadataBytes.toString());
  const a=archiveCaptureAdapter(c),manifest=c.release;Date.now=()=>a.head.utime*1000;
  console.log(stage,'fixture indexed ms',Math.round(performance.now()-started));const collectionStarted=performance.now();
  const request=readLaunchpadOwedArchiveRequest(expected.request,manifest), gate=createOperationEvidenceGate(), attempts:unknown[]=[];
  let response:Awaited<ReturnType<typeof collectLaunchpadOwedArchiveEvidence>>|undefined;
  // The Sale's archive replay is kept with the store across requests; until it reaches the current state a request
  // answers incomplete with the replay's gap, and the next one resumes it.
  for(let attempt=0;attempt<200&&!response;attempt++){
    // A request past the shared deadline is refused (the client sees it unavailable) and the client asks again: the
    // replay's committed steps stay with the store, so the next request resumes them. Recorded as a timed-out attempt.
    const started=performance.now(),result=await gate.run(active=>collectLaunchpadOwedArchiveEvidence(manifest,a.source,a.store,request,active),()=>Error('Shared evidence gate unavailable'))
      .catch(error=>{if(error instanceof DOMException&&error.name==='TimeoutError')return null;throw error;});
    if(!result){attempts.push({attempt,elapsedMs:performance.now()-started,timedOut:true});console.log(stage,'request',JSON.stringify(attempts.at(-1)));continue;}
    const pending=result.coverage.gaps.filter(gap=>gap.code.startsWith('replay_'));
    attempts.push({attempt,elapsedMs:performance.now()-started,...pending.length?{gaps:pending.map(gap=>gap.code)}:{}});if(!pending.length)response=result;
    console.log(stage,'request',JSON.stringify(attempts.at(-1)));
  }
  await gate.stop();assert(response,'Bounded repeated requests must complete original history');
  const collectionMs=Math.round(performance.now()-collectionStarted);console.log(stage,'collection ms',collectionMs);
  assert(response.coverage.complete,JSON.stringify({stage,coverage:response.coverage,control:a.control,refused:a.refusedAccounts}));assert(response.archive);
  assert.equal(response.archive.count,expected.archive.count);assert.equal(response.archive.total,expected.archive.total);
  assert.equal(BigInt('0x'+response.archive.root).toString(),expected.archive.root);
  assert.deepEqual(response.archive.records.map(r=>[r.id,r.owner,r.amountRaw]),expected.archive.records.map((r:any)=>[r.id,r.owner,r.amountRaw]));
  for(let i=0;i<response.archive.records.length;i++)assert(Cell.fromBase64(response.archive.records[i].proofBoc).equals(Cell.fromBase64(expected.archive.records[i].proofBoc)));
  a.control.missingAccount=request.sale;assert(!(await collectLaunchpadOwedArchiveEvidence(manifest,a.source,{...a.store},request)).coverage.complete);a.control.missingAccount='';
  const abort=new AbortController();abort.abort();await assert.rejects(collectLaunchpadOwedArchiveEvidence(manifest,a.source,{...a.store},request,abort.signal));
  const relevant=c.completeTransactions.filter((r:OrderTransactionEvidence)=>r.account===request.sale).length;
  cases.push({stage,collectionMs,sharedDeadlineMs:20000,attempts,sourceSha256:createHash('sha256').update(bytes).digest('hex'),metadataSha256:createHash('sha256').update(metadataBytes).digest('hex'),originalTransactions:c.completeTransactions.length,relevantSaleTransactions:relevant,manifest,request,response});
  console.log(stage,relevant,'original Sale transactions',response.archive.count,'archive records',response.archive.records.length,'selected live records');
 }
 writeFileSync(output,JSON.stringify({schema:'tonswap-launchpad-owed-native-overflow-test-v1',qualification:'Every live collection request uses the unchanged shared 20s gate and resumes the Sale archive replay kept with the store. Original native 1024-live-slot overflow, consumed sparse leaf and subsequent append. Exact current getter and independent producer witness comparison; sandbox source/head/release metadata is synthetic, no deployment authority.',cases},null,2)+'\n',{flag:'wx'});
 }finally{Date.now=now;}
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1;});

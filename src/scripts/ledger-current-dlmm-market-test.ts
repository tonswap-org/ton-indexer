import { Address, beginCell, Cell, Dictionary, storeShardAccount } from '@ton/core';
import { sha256_sync } from '@ton/crypto';
import { marketProjectionFingerprint } from '../ledger/marketStore';
import { freshMasterchainBlock } from '../data/freshRead';
import { proofBlock, proofMasterchain } from './support/fakeLiteEngine';
import { currentDlmmMarketMaster, validateCurrentMarketHead } from '../ledger/currentDlmmMarketPrecision';
import assert from 'node:assert/strict';
import { currentDlmmSpotOriginals,currentDlmmMarketOriginals } from './support/currentDlmmFixture';
import { currentDlmmMarketFixture } from './support/currentDlmmMarketFixture';
import { projectCurrentDlmmMarket,validateCurrentDlmmMarketProjection,validateCurrentDlmmMarketObservation, CURRENT_MARKET_PROOF_BYTES, CURRENT_MARKET_GRAPH_BYTES } from '../ledger/currentDlmmMarketProjection';
import { decodeSwapEvent } from '../ledger/currentDlmmState';
import { verifyCurrentT3Transaction } from '../ledger/currentDlmmPhysical';
let cases=0,observations=0;
for(const c of currentDlmmMarketOriginals()){
 const f=currentDlmmMarketFixture(c),p=f.projection;console.log(c.file,JSON.stringify({candidates:p.candidates.map(x=>({status:x.status,issues:x.issues})),precision:p.observations.map(x=>[x.assetPrecision.input.status,x.assetPrecision.output.status,x.assetPrecision.input.issues,x.assetPrecision.output.issues])}));
 assert.equal(p.candidates.filter(x=>x.status==='unresolved').length,0,c.file);const successful=f.evidence.map(verifyCurrentT3Transaction).filter((t:any)=>t.account===f.binding.pool).flatMap((t:any)=>t.tx.outMessages.values().flatMap((m:any)=>{const e=m.info.type==='external-out'?decodeSwapEvent(m.body):null;return e&&e.status===0?[e]:[];}));assert.equal(p.observations.length,successful.length,c.file);validateCurrentDlmmMarketProjection(p);
 for(const o of p.observations){assert.equal(o.assetPrecision.input.status,'resolved');assert.equal(o.assetPrecision.output.status,'resolved');assert.equal(o.finalizedUtime,o.deliveredUtime);assert.equal(BigInt(o.fees.grossT3Raw),BigInt(o.fees.protocolT3Raw)+BigInt(o.fees.lpT3Raw));
  for(const hash of [o.input.request.hash,o.input.debit.hash,o.input.credit.hash,o.output.credit.hash]){const missing=projectCurrentDlmmMarket(f.binding,f.evidence.filter((e:any)=>verifyCurrentT3Transaction(e).hash!==hash),f.wallets,f.dependencies,f.seqnos,f.archives,f.anchors);assert(!missing.observations.some(x=>x.id===o.id));}
  const forged=structuredClone(o);forged.outputRaw=String(BigInt(forged.outputRaw)+1n);assert.throws(()=>validateCurrentDlmmMarketObservation(forged,f.binding));const absent=projectCurrentDlmmMarket(f.binding,f.evidence,f.wallets,f.dependencies,f.seqnos,new Map(),f.anchors);assert.equal(absent.observations.find(x=>x.id===o.id)!.assetPrecision.input.status,'unresolved');assert.equal(absent.historyComplete,false);observations++;
 }cases++;
}
assert.equal(cases,20);assert(observations>=20);console.log(`Current DLMM market ${cases} native worlds, ${observations} physical trades passed with original request/debit/credit, exact fee allocation, precision and missing-evidence refusals. Mock archive brackets are explicitly synthetic.`);

const offchainFixture=currentDlmmMarketFixture(currentDlmmSpotOriginals()[0]),offchain=offchainFixture.projection,offchainBinding=offchainFixture.binding;assert(offchain.observations.length>0);assert(offchain.observations.some(o=>o.assetPrecision.input.status==='unresolved'||o.assetPrecision.output.status==='unresolved'));assert.equal(offchain.historyComplete,false);console.log('Original off-chain-only T3 metadata remains explicitly unresolved.');

// Wrapped GRAM's minter keeps its supply and metadata alone, without an admin; its precision is read from that state.
{const b=structuredClone(offchainBinding) as any,code=beginCell().storeUint(7,32).endCell(),root='0:'+'77'.repeat(32);
 b.release.contracts.WrappedGram={address:root,codeHash:code.hash().toString('hex')};b.x={...b.x,symbol:'WGRAM',root,decimals:9,masterCodeHash:code.hash().toString('hex'),walletCodeHash:b.release.templates.JettonV21Wallet};
 const boc=(decimals:string,admin=false)=>{const values=Dictionary.empty(Dictionary.Keys.Buffer(32),Dictionary.Values.Cell());values.set(sha256_sync('decimals'),beginCell().storeUint(0,8).storeStringTail(decimals).endCell());
  const metadata=beginCell().storeUint(0,8).storeDict(values).endCell(),data=beginCell().storeCoins(5n);if(admin)data.storeAddress(null).storeAddress(null);
  return beginCell().store(storeShardAccount({lastTransactionHash:1n,lastTransactionLt:1n,account:{addr:Address.parse(root),storageStats:{used:{cells:1n,bits:1n},storageExtra:null,lastPaid:0,duePayment:null},storage:{lastTransLt:1n,balance:{coins:1n},state:{type:'active',state:{code,data:data.storeRef(metadata).endCell()}}}}} as any)).endCell().toBoc().toString('base64');};
 const m=currentDlmmMarketMaster(b,root,boc('9'));assert.deepEqual([m.decimals,m.method],[9,'onchain-explicit']);
 assert.throws(()=>currentDlmmMarketMaster(b,root,boc('6')),/release_decimals/);assert.throws(()=>currentDlmmMarketMaster(b,root,boc('9',true)));
 delete b.release.contracts.WrappedGram;assert.throws(()=>currentDlmmMarketMaster(b,root,boc('9')));}

const final=currentDlmmMarketFixture(currentDlmmMarketOriginals().find(c=>c.file==='order-0-filled-default.json')),original=final.projection.observations[0];
const reject=(edit:(o:typeof original)=>void)=>{const o=structuredClone(original);edit(o);assert.throws(()=>validateCurrentDlmmMarketObservation(o,final.binding));};
reject(o=>{o.proof.executionSeqno++;for(const p of Object.values(o.assetPrecision)){p.archive!.executionSeqno++;p.archive!.before.seqno++;p.archive!.after.seqno++;}});
reject(o=>{o.proof.executionAnchor!.masterchain.rootHashHex='e'.repeat(64);});
reject(o=>{o.proof.executionAnchor!.afterShardAccountBoc=o.proof.transactions[0].beforeShardAccountBoc;});
reject(o=>{o.proof.executionAnchor!.shard.genUtime=o.acceptance.utime-1;});
reject(o=>{o.proof.executionAnchor!.shard.genUtime=o.proof.executionAnchor!.masterchain.utime+1;});
reject(o=>{o.assetPrecision.input.archive!.after.state.sourceMasterchain!.fileHashHex='e'.repeat(64);});
reject(o=>{o.assetPrecision.input.archive!.before.state.sourceMasterchain!.seqno--;});
reject(o=>{o.assetPrecision.input.archive!.before.state.sourceMasterchain!.utime=o.proof.executionAnchor!.masterchain.utime+1;});
reject(o=>{o.assetPrecision.input.archive!.after.state.anchor!.shardBlock.shard='invalid';});
reject(o=>{o.proof.executionAnchor!.shard.shardBlock.shard=BigInt('0x'+o.pool.slice(2,18))<(1n<<63n)?'-4611686018427387904':'4611686018427387904';});
reject(o=>{o.assetPrecision.input.archive!.before.state.codeBoc='!'.repeat(8*1024*1024+1);});
reject(o=>{o.proof.transactions[0].transactionBoc='!'.repeat(CURRENT_MARKET_PROOF_BYTES+1);});
assert.throws(()=>projectCurrentDlmmMarket(final.binding,[{...final.evidence[0],transactionBoc:'!'.repeat(CURRENT_MARKET_GRAPH_BYTES+1)}],final.wallets,final.dependencies,final.seqnos,final.archives,final.anchors),/byte bound/);
assert.throws(()=>projectCurrentDlmmMarket(final.binding,new Array(10001).fill(null),final.wallets,final.dependencies,final.seqnos,final.archives,final.anchors),/graph bound/);
// Only the pool's own token wallets can tell it of a payment. The same notifications, were they sent by any other account, are not trade candidates at all.
const foreign=final.wallets.map(w=>w.owner===final.binding.pool?{...w,address:'0:'+'9'.repeat(64)}:w),ignored=projectCurrentDlmmMarket(final.binding,final.evidence,foreign,final.dependencies,final.seqnos,final.archives,final.anchors);
assert(final.projection.candidates.length>0);assert.deepEqual(ignored.candidates,[]);assert.deepEqual(ignored.observations,[]);
const unanchored=projectCurrentDlmmMarket(final.binding,final.evidence,final.wallets,final.dependencies,final.seqnos,final.archives);assert(unanchored.observations.length>0);assert(unanchored.observations.every(o=>o.assetPrecision.input.status==='unresolved'));assert.equal(unanchored.historyComplete,false);
console.log('Configured-source execution anchors, independent shard/masterchain identities, foreign/malformed/time/size negatives and missing-context precision refusals passed.');

const formatShard=proofBlock(80,1700000000),formatMaster=proofMasterchain(100,1700000001,formatShard);const sourceFormat={...freshMasterchainBlock(formatMaster.id),utime:1700000001};assert.equal(sourceFormat.shard,'-9223372036854775808');validateCurrentMarketHead(sourceFormat);assert.throws(()=>validateCurrentMarketHead({...sourceFormat,shard:'8000000000000000'}));console.log('Actual freshMasterchainBlock source format accepted; invented hexadecimal shard context refused.');


// LiteClient includes the code hash in both historical root frames. Older
// archives omit it. Re-read each observation just as the durable store does.
for (const file of ['order-0-filled-default.json', 'order-0-filled-x6.json']) {
  const f = currentDlmmMarketFixture(currentDlmmMarketOriginals().find(c => c.file === file));
  const archives = structuredClone(f.archives);
  const project = () => projectCurrentDlmmMarket(f.binding, f.evidence, f.wallets, f.dependencies, f.seqnos, archives, f.anchors);
  assert(f.projection.historyComplete);
  const originalHash = marketProjectionFingerprint(f.projection);
  for (const bracket of archives.values()) {
    for (const { state } of [bracket.before, bracket.after]) {
      state.codeHash = Cell.fromBase64(state.codeBoc!).hash().toString('hex');
    }
  }
  const live = project();
  assert.equal(live.historyComplete, true, file);
  assert.equal(live.observations.length, f.projection.observations.length);
  assert.match(marketProjectionFingerprint(live), /^[0-9a-f]{64}$/);
  for (const point of ['before', 'after'] as const) {
    for (const bracket of archives.values()) bracket[point].state.codeHash = '0'.repeat(64);
    const mismatch = project();
    assert.equal(mismatch.historyComplete, false);
    assert(mismatch.observations.some(o => [o.assetPrecision.input, o.assetPrecision.output].some(
      p => p.status === 'unresolved' && p.issues.includes('market_precision_root_identity'))));
    assert.doesNotThrow(() => marketProjectionFingerprint(mismatch));
    for (const bracket of archives.values()) delete bracket[point].state.codeHash;
  }
  assert.equal(marketProjectionFingerprint(project()), originalHash);
}
console.log('Historical token code hash presence, mismatch and legacy replay passed');

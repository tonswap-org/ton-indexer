import assert from 'node:assert/strict';
import { currentPerpsProjectionFixture,currentPerpsGraphFixture } from './support/currentPerpsFixture';
import { projectOwnerLedger } from '../ledger/project';
import { verifyOrderTransaction } from '../orders/evidence';
import { Address, beginCell, Cell } from '@ton/core';
import { matchesPerpsSettlementDelivery, type NativePerpsProofBinding } from '../ledger/currentPerpsProof';
import { decodePerpsTrade as decodeNativePerpsTrade, PERPS_OP, PERPS_REASON } from '../ledger/perpsEngine';
import { currentPerpsEngineBoundary, currentPerpsEvents, inspectNativePerpsEvidence, verifyCurrentPerpsTransaction } from '../ledger/currentPerpsProof';
import { decodeOracleEvidence, decodeOracleResult, decodePerpsEcho, decodePerpsPosition, perpsDrawLimit, perpsPositionKey } from '../ledger/perpsEngine';
import { perpsLiquidationFund, perpsPlanLiquidate } from '../ledger/currentPerpsEconomics';
import { perpsStage1Fixture, type PerpsStage1Case } from './support/perpsStage1Fixture';
import { loadShardAccount, loadTransaction, storeShardAccount, storeTransaction } from '@ton/core';
import { decodeCurrentPerpsOperations } from '../ledger/currentPerps';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';
export function perpsCaptureBinding(c: any): NativePerpsProofBinding {
 const a=(v:any)=>typeof v==='string'?Address.parse(v):new Address(v.workChain,Buffer.from(v.hash.data));
 const b={...c.binding};for(const key of ['engine','governance','feeSink','treasury','riskVault','t3Root','activityRelay'])if(b[key]!==undefined)b[key]=a(b[key]);
 b.markets=new Map(b.markets.map(([id,v]:[number,unknown])=>[id,a(v)]));
 if(!Array.isArray(b.launchPools))throw Error('Perps capture predates PxPeers.launchPools; capture it again from the current contracts');b.launchPools=b.launchPools.map(a);
 const m=runtimeManifestFixture();return{perps:b,network:c.request.network,releaseId:c.request.releaseId,manifestHash:c.request.manifestHash,riskVaultHash:b.riskVaultHash ?? m.contracts.RiskVault!.codeHash,proofCodeHash:b.proofCodeHash ?? m.templates.T3RecoveryProof};
}
function checkSponsoredSettlementDelivery() {
  const terms=beginCell().storeUint(0x52565354,32).storeUint(7,64).endCell();
  const payer=beginCell().storeAddress(Address.parse('0:'+'11'.repeat(32))).endCell();
  const envelope=(body:Cell, excess:Cell)=>beginCell().storeSlice(body.beginParse()).storeRef(excess).endCell();
  assert(matchesPerpsSettlementDelivery(envelope(terms,payer), terms, true));
  const masterchainPayer=beginCell().storeAddress(Address.parse('-1:'+'22'.repeat(32))).endCell();
  assert(matchesPerpsSettlementDelivery(envelope(terms,masterchainPayer), terms, true));
  assert(matchesPerpsSettlementDelivery(terms, terms, false));
  assert(!matchesPerpsSettlementDelivery(terms, terms, true));
  assert(!matchesPerpsSettlementDelivery(envelope(terms,payer), terms, false));
  assert(!matchesPerpsSettlementDelivery(envelope(terms,payer), Cell.EMPTY, true));
  assert(!matchesPerpsSettlementDelivery(envelope(terms,Cell.EMPTY), terms, true));
  assert(!matchesPerpsSettlementDelivery(envelope(terms,beginCell().storeSlice(payer.beginParse()).storeBit(false).endCell()), terms, true));
}

function checkOriginalPerpsCommand() {
  const queryId = (1n << 64n) - 1n;
  const header = () => beginCell().storeUint(PERPS_OP.close, 32).storeUint(queryId, 64).storeUint(1, 32)
    .storeUint(1, 64).storeUint(0xffffffff, 32).storeInt(0, 128);
  // The engine reads the declared number of bytes. These original commands encode the same limit.
  const canonical = header().storeCoins(1n).endCell();
  const padded = header().storeUint(2, 4).storeUint(1, 16).endCell();
  assert(!canonical.equals(padded));
  assert.deepEqual(decodeNativePerpsTrade(padded), decodeNativePerpsTrade(canonical));
  for (const invalid of [
    header().storeUint(2, 4).storeUint(1, 8).endCell(),
    beginCell().storeSlice(padded.beginParse()).storeBit(false).endCell(),
    beginCell().storeSlice(padded.beginParse()).storeRef(Cell.EMPTY).endCell(),
  ]) assert.throws(() => decodeNativePerpsTrade(invalid));
}

/* What each owner request of the stage-1 sandbox captures must resolve to. Amounts are the contracts' own: the default
 * fee table [30,30,30,20,10] bps with a quarter to the insurance fund, on the scripted pool's prices. */
type Expected={outcome:'confirmed'|'refunded'|'rejected'|'accepted';owed?:string;reason?:number;fee?:string;fund?:string;out?:string;leverage?:number;filled?:boolean;superseded?:boolean};
const R=PERPS_REASON,EXPECTED:Record<string,Record<string,Expected>>={
 lifecycle:{open:{outcome:'confirmed',fee:'15000000',fund:'3750000',out:'0',leverage:20000,filled:true},increase:{outcome:'confirmed',fee:'3000000',fund:'750000',out:'0',leverage:20000,filled:true},
  addMargin:{outcome:'confirmed',fee:'0',fund:'0',out:'0',leverage:20000},removeMargin:{outcome:'confirmed',fee:'0',fund:'0',out:'500000000',leverage:20000},
  'close-partial':{outcome:'confirmed',fee:'6300000',fund:'1575000',out:'2587700000',leverage:20000},funding:{outcome:'confirmed',fee:'0',fund:'0',out:'0',leverage:20000},close:{outcome:'confirmed',fee:'12600000',fund:'3150000',out:'5175400000'}},
 // An accepted order nobody could fill: the window at its fill second and the one after were not covered.
 void:{open:{outcome:'refunded',reason:R.void,fee:'15000000',fund:'15000000',out:'5985000000'}},
 // The liveness gate closed after the open was accepted: it fills at its level, and the next request is refused free.
 commitment:{open:{outcome:'confirmed',fee:'10000000',fund:'2500000',out:'0',leverage:50000,filled:true},increase:{outcome:'refunded',reason:R.level,fee:'0',fund:'0',out:'1000000000'}},
 // The order's own limit against the fill price refunds in full.
 limit:{open:{outcome:'refunded',reason:R.limit,fee:'0',fund:'0',out:'6000000000'}},
 // Refused before it was accepted: no notional, so no charge.
 capacityAtAccept:{open:{outcome:'refunded',reason:R.capacity,fee:'0',fund:'0',out:'2000000000'}},
 activityFill:{open:{outcome:'confirmed',fee:'15000000',fund:'3750000',out:'0',leverage:20000,filled:true}},
 expireFill:{open:{outcome:'confirmed',fee:'15000000',fund:'3750000',out:'0',leverage:20000,filled:true}},
 ownerNext:{open:{outcome:'confirmed',fee:'15000000',fund:'3750000',out:'0',leverage:20000,filled:true},'close-superseded':{outcome:'rejected',fee:'0',fund:'0',out:'0',superseded:true}},
 // A liquidation of the position overtook the pending increase: its deposit returned in the liquidation's transfer.
 liquidation:{open:{outcome:'confirmed',fee:'10000000',fund:'2500000',out:'0',leverage:100000,filled:true},increase:{outcome:'refunded',reason:R.liquidatable,fee:'0',fund:'0',out:'1000000000'}},
 // A listed market pumped between acceptance and fill: the excess does not fit the listed cap, and no refusal but a void is charged.
 capacityAtFill:{open:{outcome:'refunded',reason:R.capacity,fee:'0',fund:'0',out:'14000000000'}},
 // The market died: a third party settled the position for its owner, which is no request of the owner's.
 windDown:{open:{outcome:'confirmed',fee:'15000000',fund:'3750000',out:'0',leverage:20000,filled:true}},
 voidReach:{open:{outcome:'refunded',reason:R.void,fee:'15000000',fund:'15000000',out:'5985000000'}},
 // A market the engine listed: no release manifest names it.
 listing:{'open-listed':{outcome:'confirmed',fee:'6000000',fund:'1500000',out:'0',leverage:10000,filled:true},'open-reclaimed':{outcome:'refunded',reason:R.limit,fee:'0',fund:'0',out:'3000000000'}},
 selfLiquidation:{open:{outcome:'confirmed',fee:'10000000',fund:'2500000',out:'0',leverage:100000,filled:true},increase:{outcome:'refunded',reason:R.liquidatable,fee:'0',fund:'0',out:'1000000000'}},
 // The activity sweep overtook the pending increase: its deposit is owed in the debt account the sweep opened, until
 // the owner claims it.
 sweep:{open:{outcome:'confirmed',fee:'10000000',fund:'2500000',out:'0',leverage:100000,filled:true},increase:{outcome:'accepted',reason:R.liquidatable,fee:'0',fund:'0',out:'0',owed:'1000000000'}},
};
const hashOf=(row:PerpsStage1Case['rows'][number])=>verifyOrderTransaction(row).hash;
/** The same transaction with one engine event replaced by a body the engine cannot have written. */
function withUndecodableEvent(row:PerpsStage1Case['rows'][number]){
 const tx=loadTransaction(Cell.fromBase64(row.transactionBoc).beginParse());let bodyHash='';
 for(const key of tx.outMessages.keys()){const m=tx.outMessages.get(key)!;if(m.info.type!=='external-out'||m.body.beginParse().preloadUint(32)!==PERPS_OP.event||bodyHash)continue;
  const s=m.body.beginParse();s.skip(40);const body=beginCell().storeUint(PERPS_OP.event,32).storeUint(0,8).storeSlice(s).endCell();bodyHash=body.hash().toString('hex');tx.outMessages.set(key,{...m,body});}
 assert(bodyHash,'the transaction logs an engine event');
 // The account's state after the transaction names it by hash, so the changed transaction needs that state renamed too.
 const changed=beginCell().store(storeTransaction(tx)).endCell(),shard=loadShardAccount(Cell.fromBase64(row.afterShardAccountBoc).beginParse());
 const after=beginCell().store(storeShardAccount({...shard,lastTransactionHash:BigInt('0x'+changed.hash().toString('hex'))})).endCell();
 return{row:{...row,transactionBoc:changed.toBoc().toString('base64'),afterShardAccountBoc:after.toBoc().toString('base64')},bodyHash};
}
async function main(){
 checkOriginalPerpsCommand();
 checkSponsoredSettlementDelivery();
 let checks=0;const fixture=perpsStage1Fixture();
 assert.deepEqual(fixture.cases.map(c=>c.name).sort(),Object.keys(EXPECTED).sort());
 for(const c of fixture.cases){
  const b=c.binding,operations=decodeCurrentPerpsOperations(c.owner,b,c.rows),requests=c.steps.filter(s=>s.request);
  assert.equal(operations.length,requests.length,`${c.name}: every owner request and nothing else is inferred from the owner's original messages`);
  for(const step of requests){
   const p=step.request!,want=EXPECTED[c.name][step.label],name=`${c.name}/${step.label}`;assert(want,name);
   const select=(rows=c.rows,binding=b)=>decodeCurrentPerpsOperations(c.owner,binding,rows).find(o=>o.request.dispatch.hash===p.dispatch.hash&&o.request.bodyHash===p.bodyHash);
   const op=operations.find(o=>o.request.dispatch.hash===p.dispatch.hash&&o.request.bodyHash===p.bodyHash);assert(op,name);const e=op.economics,proof=inspectNativePerpsEvidence(p,b,c.rows);
   // The inferred request is the one the web would have recorded, apart from its own clock.
   assert.deepEqual({...op.request,createdAt:0},{...p,createdAt:0},`${name}: inferred request`);assert.deepEqual(op.proof,proof);
   assert.equal(e.outcome,want.outcome,`${name}: ${e.issue}`);assert('transactionHash'in proof&&proof.status===want.outcome,name);assert.equal(proof.reason,want.reason??null,name);
   assert.equal(e.feeRaw,want.fee,name);assert.equal(e.fundFeeRaw,want.fund,name);assert.equal(e.paidOutRaw,want.out,name);assert.equal(e.pendingOutRaw,want.owed??'0',name);assert.equal(e.paidInRaw,p.depositRaw,name);
   assert.equal(proof.superseded===true,want.superseded===true,name);
   if(want.owed)assert(proof.debt&&proof.debt.holder===p.engine&&BigInt(proof.debt.amountRaw)>=BigInt(want.owed)&&BigInt(proof.debt.id)>=0n,`${name}: the owner debt that holds the deposit`);else assert.equal(proof.debt,undefined,name);assert.equal(proof.feeRaw,want.outcome==='refunded'&&want.fee!=='0'?want.fee:undefined,name);
   if(want.leverage)assert.equal(e.positionAfter?.leverageBps,want.leverage,name);
   assert.equal(e.fill!==null,want.filled===true,`${name}: fill evidence`);
   if(e.fill){
    // The fill second is fixed at acceptance; the pool served its short window afterwards, and the trade is at that
    // price moved by the size's impact.
    assert(e.fill.fillAt>Math.floor(p.createdAt/1000)&&BigInt(e.fill.servedAt)>=BigInt(e.fill.fillAt)&&BigInt(e.fill.priceRaw)>0n&&!e.fill.retried,name);
    assert(BigInt(e.fillPriceRaw)>=BigInt(e.fill.priceRaw)===(BigInt(e.positionAfter!.sizeRaw)>0n),`${name}: impact against the trade`);
   }
   if(want.outcome==='refunded')assert.equal(BigInt(e.paidOutRaw)+BigInt(e.feeRaw),BigInt(p.depositRaw),`${name}: the refund is the deposit less the charge`);
   // The order's own part of what came back: the deposit less the charge for every refused order, also one whose deposit
   // is still owed after a sweep; nothing for any other operation.
   assert.equal(e.orderRefundRaw,want.reason!==undefined&&(p.kind==='open'||p.kind==='increase')?String(BigInt(p.depositRaw)-BigInt(e.feeRaw)):null,`${name}: order refund`);
   if(e.orderRefundRaw!==null)assert(BigInt(e.orderRefundRaw)<=BigInt(e.localPayoutRaw)||want.owed,`${name}: the refund is within the transfer`);
   if(want.superseded)assert(e.cash.length===0&&equalJson(e.positionBefore,e.positionAfter),`${name}: the command changed nothing`);
   assert.equal(new Set(e.cash.map(l=>l.ownerTransaction+':'+l.direction)).size,e.cash.length,'cash cannot count twice');checks++;
   // Negative evidence, on one request of each kind of outcome.
   if(!(c.name==='lifecycle'||step.label==='open'&&['void','limit','ownerNext'].includes(c.name)||want.superseded||c.name==='liquidation'||c.name==='sweep'||c.name==='listing'))continue;
   const terminal='transactionHash'in proof?proof.transactionHash:'';
   const wrong=select(c.rows,{...b,perps:{...b.perps,engineHash:'00'.repeat(32)}});assert(!wrong||wrong.economics.outcome==='unresolved',name);checks++;
   assert(!decodeCurrentPerpsOperations(b.perps.governance.toRawString(),b,c.rows).some(o=>o.request.dispatch.hash===p.dispatch.hash),name);
   assert(!select(c.rows.filter(row=>hashOf(row)!==p.dispatch.hash)),`${name}: no owner dispatch, no operation`);checks++;
   // Without the transaction that ended it the operation is pending, never guessed.
   if(terminal!==intakeOf(c,p)){const open=inspectNativePerpsEvidence(p,b,c.rows.filter(row=>hashOf(row)!==terminal));assert.equal(open.status,p.kind==='open'||p.kind==='increase'||!p.sourceWallet?'pending':open.status,`${name}: without its terminal transaction`);assert(open.status==='pending'||open.status==='unavailable');checks++;}
   for(const leg of e.cash){const missing=select(c.rows.filter(row=>hashOf(row)!==(leg.direction==='in'?leg.creditTransaction:leg.debitTransaction)));assert(!missing||missing.economics.outcome==='unresolved'||missing.economics.pendingOutRaw!=='0',`${name}: missing physical original remains incomplete`);if(missing)assert(!missing.economics.cash.some(l=>l.ownerTransaction===leg.ownerTransaction));checks++;}
   if(e.fill){
    // An entry is confirmed only with the reply that filled it, the pool transaction that served that reply and
    // RiskVault's execution of the reservation.
    const rows=c.rows.map(row=>({row,t:verifyOrderTransaction(row)})),commit=rows.find(r=>r.t.hash===terminal)!,vault=rows.find(r=>r.row.account===p.riskVault&&r.t.tx.outMessages.values().some(m=>commit.t.tx.inMessage&&m.body.equals(commit.t.tx.inMessage.body)&&m.info.type==='internal'&&commit.t.tx.inMessage.info.type==='internal'&&m.info.createdLt===commit.t.tx.inMessage.info.createdLt))!;
    assert(vault,`${name}: RiskVault execution`);const noVault=inspectNativePerpsEvidence(p,b,c.rows.filter(row=>row!==vault.row));assert.equal(noVault.status,'unavailable',`${name}: commit without the vault's execution`);checks++;
    const reply=rows.find(r=>r.row.account===p.engine&&r.t.tx.outMessages.values().some(m=>vault.t.tx.inMessage&&m.info.type==='internal'&&vault.t.tx.inMessage.info.type==='internal'&&m.info.createdLt===vault.t.tx.inMessage.info.createdLt&&m.body.equals(vault.t.tx.inMessage.body)))!;assert(reply,`${name}: fill reply`);
    const noReply=select(c.rows.filter(row=>row!==reply.row));assert(noReply&&noReply.economics.outcome==='unresolved'&&noReply.economics.fill===null&&/fill reply/.test(noReply.economics.issue??''),`${name}: no fill reply, no economics`);checks++;
    const served=rows.find(r=>r.row.account===c.pool&&r.t.tx.outMessages.values().some(m=>reply.t.tx.inMessage&&m.info.type==='internal'&&reply.t.tx.inMessage.info.type==='internal'&&m.info.createdLt===reply.t.tx.inMessage.info.createdLt))!;
    if(served){const noPool=select(c.rows.filter(row=>row!==served.row));assert(noPool&&noPool.economics.outcome==='unresolved',`${name}: no pinned pool answer, no economics`);checks++;
     const wrongPool=select(c.rows,{...b,perps:{...b.perps,poolHash:'11'.repeat(32)}});assert(wrongPool&&wrongPool.economics.outcome==='unresolved',`${name}: pool code pin`);checks++;}
   }
   // An engine event that does not decode is reported by its body hash, never read as no event.
   if('transactionHash'in proof&&(e.fill||want.outcome==='refunded'||want.owed)){const index=c.rows.findIndex(row=>hashOf(row)===terminal),bad=withUndecodableEvent(c.rows[index]),rows=c.rows.map((row,i)=>i===index?bad.row:row);
    assert.deepEqual(inspectNativePerpsEvidence(p,b,rows),{status:'unavailable',issue:'perps_event_undecoded:'+bad.bodyHash},`${name}: undecodable event`);checks++;}
  }
  // The ordinary owner ledger carries the same operations, with every T3 movement exactly once.
  if(['lifecycle','void','liquidation'].includes(c.name)){
   const input=currentPerpsProjectionFixture({binding:b,request:{owner:c.owner},transactions:c.rows}),projected=await projectOwnerLedger(input);
   for(const op of operations){
    const e=op.economics,event=projected.events.find(v=>v.settlement?.currentPerps?.requestBodyHash===op.request.bodyHash&&v.settlement?.currentPerps?.dispatch.hash===op.request.dispatch.hash);assert(event,`${c.name}/${op.request.kind}: projected operation`);
    const financial=event.movements.filter(m=>m.asset.master===b.perps.t3Root.toRawString()),total=(direction:string)=>financial.filter(m=>m.direction===direction).reduce((n,m)=>n+BigInt(m.amountRaw??'0'),0n).toString();
    assert.equal(total('out'),e.paidInRaw,`${c.name}/${op.request.kind}: physical collateral exactly once`);
    assert.equal(event.settlement!.status,'confirmed',`${c.name}/${op.request.kind}: ${event.issues}`);// The owner ledger holds the transactions it could anchor; the economics are the same.
    assert.deepEqual({...event.settlement!.currentPerps,evidenceHashes:[]},{...e,evidenceHashes:[]});
    assert(event.movements.every(m=>m.asset.kind==='native'||m.asset.kind==='jetton'),'Position accounting is not another owner asset');checks++;
   }
  }
  console.log(c.name,operations.map(o=>`${o.request.kind}:${o.economics.outcome}`).join(' '));
 }
 // Liquidations are not owner requests. Each one the engine logged is its own rule applied to the position at the
 // short window: the slice, the penalty, the reward, the fund's payout and the overshoot.
 let liquidations=0,partial=0,funded=0;
 for(const c of fixture.cases)for(const row of c.rows){
  if(row.account!==c.binding.perps.engine.toRawString())continue;const t=verifyCurrentPerpsTransaction(row);
  for(const e of currentPerpsEvents(t,c.binding)){
   if(e.type!=='liquidation')continue;const before=currentPerpsEngineBoundary(t,c.binding,false),after=currentPerpsEngineBoundary(t,c.binding),key=perpsPositionKey(e.owner,e.marketId);
   const old=decodePerpsPosition(before.book.positions.get(key)!,key),market=after.book.markets.get(e.marketId)!,start=before.book.markets.get(e.marketId)!,reply=decodeOracleResult(t.tx.inMessage!.body),echo=decodePerpsEcho(reply.echo),evidence=decodeOracleEvidence(reply.evidence);
   const plan=perpsPlanLiquidate(market.params,old,market.funding.index,evidence.short,after.peers.launchPools.has(market.pool));assert.equal(plan.status,0);
   assert.deepEqual([e.size,e.fill,e.penalty,e.lpPayout,e.unpaidLoss,e.overshootBps],[plan.position.size,evidence.short,plan.penalty,plan.lpPayout,plan.unpaidLoss,plan.overshootBps],`${c.name}: liquidation plan`);
   const rest=after.book.positions.get(key);assert.deepEqual(rest?decodePerpsPosition(rest,key):null,plan.position.size===0n?null:plan.position,`${c.name}: position after the liquidation`);
   // A targeted liquidation pays its reward to the liquidator; the activity sweep's stays in the fund.
   const money=perpsLiquidationFund(before.book.fund,plan,perpsDrawLimit(start.totals,start.params),start.risk.draw,echo.kind==='liquidate');
   assert.deepEqual([e.reward,e.fundPaid,after.book.fund,market.risk.draw],[money.reward,money.paid,money.fund,money.draw],`${c.name}: fund accounting of the liquidation`);
   if(echo.kind==='sweep')assert.equal(e.reward,0n);liquidations++;if(plan.position.size!==0n)partial++;if(money.paid>0n)funded++;checks++;
  }
 }
 assert(liquidations>=3&&partial>=1&&funded>=1,'partial, full and fund-paid liquidations are captured');
 const lifecycle=fixture.cases.find(c=>c.name==='lifecycle')!,input=currentPerpsProjectionFixture({binding:lifecycle.binding,request:{owner:lifecycle.owner},transactions:lifecycle.rows});
 const missing=await projectOwnerLedger({...input,stateAt:async()=>null});assert(!missing.events.some(e=>e.settlement?.currentPerps&&e.settlement.status==='confirmed'));checks++;
 const noT3=await projectOwnerLedger({...input,t3Hubs:new Map()});// Without the hub's binding no T3 transfer is proven, so only an operation that moved no T3 stays confirmed.
 assert(noT3.events.filter(e=>e.settlement?.currentPerps).every(e=>e.settlement!.status!=='confirmed'||e.settlement!.currentPerps!.paidInRaw==='0'&&e.settlement!.currentPerps!.paidOutRaw==='0'));checks++;
 console.log(`Current Perps (stage 1): ${checks} original owner, two-step fill, independent economics, physical cash, projection and missing-evidence checks passed on sandbox captures of contracts ${fixture.contractsCommit.slice(0,8)}. Recapture at the contract freeze.`);
}
const equalJson=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
/** The engine transaction that took the request in: the first one of the engine after the owner's dispatch that names the request's query. */
function intakeOf(c:PerpsStage1Case,p:NonNullable<PerpsStage1Case['steps'][number]['request']>){
 const proofWithout=(hash:string)=>inspectNativePerpsEvidence(p,c.binding,c.rows.filter(row=>hashOf(row)!==hash));
 const full=inspectNativePerpsEvidence(p,c.binding,c.rows);return'transactionHash'in full&&proofWithout(full.transactionHash).status==='pending'?'':('transactionHash'in full?full.transactionHash:'');
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});

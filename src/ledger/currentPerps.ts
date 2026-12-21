import { Address, beginCell, Cell } from '@ton/core';
import { activeOrderAccount, type OrderTransactionEvidence } from '../orders/evidence';
import { perpsLiquidationRewardTo, provePerpsRiskPayment, matchesPerpsSettlementDelivery, currentPerpsCash, currentPerpsDescendants, currentPerpsEngineBoundary, currentPerpsEvents, currentPerpsMessageLink, currentPerpsPayoutTarget, currentPerpsRiskBoundary, currentPerpsRiskSettlement, currentPerpsSettlement, decodeCurrentPerpsTransfer, inspectNativePerpsEvidence, perpsRequestTrade, proveCurrentPerpsPayment, verifyCurrentPerpsTransaction, type CurrentPerpsCashLeg, type CurrentPerpsTransaction, type NativePerpsProofBinding, type PerpsEvidence, type PerpsEvidenceRequest } from './currentPerpsProof';
import { decodeOracleEvidence, decodeOracleQuery, decodeOracleResult, decodePerpsEcho, decodePerpsPending, decodePerpsPosition, decodePerpsTrade, oracleVerdict, perpsPositionKey, PERPS_EVENT, PERPS_LADDER_BPS, type PerpsLiquidationEvent, type PerpsPosition, type PerpsTradeEvent } from './perpsEngine';
import { emptyPerpsPosition, perpsAccrueFunding, perpsFeeSplit, perpsObserveFunding, perpsPlanClose, perpsPlanFundingClaim, perpsPlanOpen, perpsPlanRemove, type PerpsPlan } from './currentPerpsEconomics';
const raw=(a:Address|null|undefined)=>a?.toRawString()??null,one=<T>(v:T[])=>v.length===1?v[0]:null;
function need(v:unknown,why:string):asserts v{if(!v)throw Error('Current Perps ledger: '+why);}
const maybe=<T>(f:()=>T)=>{try{return f();}catch{return null;}};
const equal=(a:unknown,b:unknown)=>JSON.stringify(a,(_k,v)=>typeof v==='bigint'?v.toString():v)===JSON.stringify(b,(_k,v)=>typeof v==='bigint'?v.toString():v);
type Engine=ReturnType<typeof currentPerpsEngineBoundary>;
const position=(t:Engine,key:bigint)=>{const c=t.book.positions.get(key);return c?decodePerpsPosition(c,key):null;};
const pending=(t:Engine,key:bigint)=>{const c=t.book.pendings.get(key);return c?decodePerpsPending(c):null;};
export const currentPerpsPositionAmounts=(p:PerpsPosition|null)=>p?{generation:p.gen.toString(),leverageBps:PERPS_LADDER_BPS[p.level] as number,sizeRaw:p.size.toString(),marginRaw:p.margin.toString(),entryNotionalRaw:p.entryNotional.toString(),lastFundingIndexRaw:p.lastFundingIndex.toString(),reservedRaw:p.counterparty.reserved.toString(),pendingFundingRaw:p.counterparty.pendingFunding.toString(),collectedLossRaw:p.counterparty.collectedLoss.toString(),remainingEntitlementRaw:p.counterparty.remainingEntitlement.toString()}:null;
/** `feeRaw` is the trading fee of a committed operation, or what a refused order's refund is short of its deposit by.
 * `fundFeeRaw` is the part of it the insurance fund received (a quarter of a trading fee, all of a refusal's charge).
 * `fill` is the historical evidence an entry was filled on: the order's fill second, when the pool served it, and the
 * short-window price at that second, before the size's impact (`fillPriceRaw` is after it). */
/** `orderRefundRaw`: for a refused open or increase, the part of what was paid back that is the order's own deposit
 * (less its charge). It is less than `localPayoutRaw` only when a liquidation overtook the order and closed the
 * position: the engine then sends the order's refund and the position's remainder as one transfer. Null for any
 * operation that was not a refused order. */
export type CurrentPerpsEconomics={orderRefundRaw:string|null;kind:PerpsEvidenceRequest['kind'];outcome:'unresolved'|'accepted'|'confirmed'|'refunded'|'rejected';owner:string;engine:string;riskVault:string;marketId:number;queryId:string;generation:string|null;requestBodyHash:string;dispatch:{lt:string;hash:string};positionBefore:ReturnType<typeof currentPerpsPositionAmounts>;positionAfter:ReturnType<typeof currentPerpsPositionAmounts>;depositRaw:string;feeRaw:string;fundFeeRaw:string;fundingAccruedRaw:string;fundingCollectedRaw:string;fundingCancelledRaw:string;unpaidLossRaw:string;realizedLossRaw:string;fillPriceRaw:string;entryNotionalDeltaRaw:string;lpPayoutRaw:string;localPayoutRaw:string;paidInRaw:string;paidOutRaw:string;pendingOutRaw:string;aggregateOwed:boolean;
 fill:{fillAt:number;servedAt:string;priceRaw:string;retried:boolean}|null;cash:CurrentPerpsCashLeg[];evidenceHashes:string[];issue?:string};
export type CurrentPerpsOperation={request:PerpsEvidenceRequest;proof:PerpsEvidence;economics:CurrentPerpsEconomics};
function infer(owner:CurrentPerpsTransaction,m:ReturnType<CurrentPerpsTransaction['tx']['outMessages']['values']>[number],b:NativePerpsProofBinding):PerpsEvidenceRequest|null{
 try{
  if(!owner.succeeded||m.info.type!=='internal'||m.info.bounced||m.body.isExotic||m.body.bits.length<32)return null;
  let trade,deposit=0n,sourceWallet:string|null=null;
  if(m.body.beginParse().preloadUint(32)===0x0f8a7ea5){const q=decodeCurrentPerpsTransfer(m.body);if(q.owner!==raw(b.perps.engine)||q.response!==owner.account||q.custom||q.forwardValue<=0n)return null;trade=decodePerpsTrade(q.payload);if(q.query!==trade.queryId)return null;deposit=q.amount;sourceWallet=raw(m.info.dest);}
  else{if(raw(m.info.dest)!==raw(b.perps.engine))return null;trade=decodePerpsTrade(m.body);}
  return{network:b.network,releaseId:b.releaseId,manifestHash:b.manifestHash,owner:owner.account,engine:b.perps.engine.toRawString(),riskVault:b.perps.riskVault.toRawString(),kind:trade.kind,marketId:trade.marketId,queryId:trade.queryId.toString(),gen:trade.gen?.toString()??null,depositRaw:deposit.toString(),sourceWallet,bodyBoc:m.body.toBoc().toString('base64'),bodyHash:m.body.hash().toString('hex'),valueNano:m.info.value.coins.toString(),createdAt:owner.tx.now*1000,dispatch:{lt:owner.tx.lt.toString(),hash:owner.hash,valueNano:m.info.value.coins.toString()}};
 }catch{return null;}
}
/** The pool transaction that answered an engine query, with its code pinned, and the query the engine sent it. The
 * pool is the one the engine's own state names for the market: a listed market is in no release manifest. `filled`: the
 * reply completed an order, which also accrues the market's funding to the second the engine processed it. */
function poolAnswer(t:CurrentPerpsTransaction,p:PerpsEvidenceRequest,b:NativePerpsProofBinding,txs:CurrentPerpsTransaction[],filled=false){
 const market=currentPerpsEngineBoundary(t,b,false).book.markets.get(p.marketId);need(market,'engine market');
 const pool=one(txs.filter(q=>q.account===raw(market.pool)&&q.succeeded&&currentPerpsMessageLink(q,t)));need(pool,'original pinned pool result');for(const a of [pool.before,pool.after])activeOrderAccount(a,b.perps.poolHash);
 need(one(txs.filter(q=>q.account===p.engine&&q.succeeded&&currentPerpsMessageLink(q,pool))),'original oracle query');need(pool.tx.inMessage,'pool query');
 const result=decodeOracleResult(t.tx.inMessage!.body),query=decodeOracleQuery(pool.tx.inMessage.body);need(result.queryId===BigInt(p.queryId)&&query.queryId===result.queryId&&query.echo.equals(result.echo),'original query echo');
 const prior=market,after=currentPerpsEngineBoundary(t,b).book.markets.get(p.marketId);need(after,'engine market');const evidence=decodeOracleEvidence(result.evidence);
 // px_oracle_result observes the market's funding from every valid reply before it acts on it.
 const observed=perpsObserveFunding(prior.funding,prior.params,evidence,BigInt(t.tx.now));
 need(equal(filled?perpsAccrueFunding(observed,BigInt(t.tx.now)):observed,after.funding),'original funding checkpoint');
 return{result,query,evidence,echo:decodePerpsEcho(result.echo),funding:after.funding};
}
/** An exit's reply: current evidence the engine priced the close, margin removal or funding claim on. The trade is at
 * the trader-adverse extreme of spot and the three windows; the forced price every survival check uses is the short
 * window. */
function exitOracle(t:CurrentPerpsTransaction,p:PerpsEvidenceRequest,b:NativePerpsProofBinding,txs:CurrentPerpsTransaction[],old:PerpsPosition){
 const{query,evidence,echo}=poolAnswer(t,p,b,txs),trade=perpsRequestTrade(p),now=BigInt(t.tx.now);
 need(!query.depth&&query.at===0n&&(echo.kind==='exit'||echo.kind==='funding'||echo.kind==='remove')&&echo.kind===({close:'exit',funding:'funding',removeMargin:'remove'} as Record<string,string>)[p.kind]&&echo.marketId===p.marketId&&now-echo.sentAt<=60n,'exit echo');
 need(raw(echo.owner)===p.owner&&echo.gen===trade.gen&&echo.deadline===trade.deadline,'exit echo owner and terms');
 if(echo.kind==='exit')need(echo.size===trade.size&&echo.limit===trade.limit,'close echo');if(echo.kind==='remove')need(echo.amount===trade.amount,'remove echo');
 need(oracleVerdict.priced(evidence,now)&&(p.kind!=='removeMargin'||oracleVerdict.aligned(evidence)),'current priced oracle');
 return{price:oracleVerdict.fill(evidence,p.kind==='removeMargin'?old.size>0n:old.size<0n),forced:evidence.short};
}
/** An entry's fill: the reply to the order's completion, which made the reservation the commit then applied. It is
 * historical evidence for exactly the order's fill second with a healthy short window, and the reservation holds
 * that window's price, the second the pool served it and the funding index the position starts at. Whoever sent the completion, the reply names the order by
 * its nonce. */
function fillOracle(p:PerpsEvidenceRequest,b:NativePerpsProofBinding,txs:CurrentPerpsTransaction[],commit:CurrentPerpsTransaction,key:bigint){
 const order=pending(currentPerpsEngineBoundary(commit,b,false),key);need(order?.reservation,'commit reservation');
 const fills=txs.filter(t=>t.account===p.engine&&t.succeeded&&t.tx.lt<commit.tx.lt&&maybe(()=>{const echo=decodePerpsEcho(decodeOracleResult(t.tx.inMessage!.body).echo),held=pending(currentPerpsEngineBoundary(t,b,false),key),made=pending(currentPerpsEngineBoundary(t,b),key);
  return echo.kind==='fill'&&echo.nonce===order.nonce&&held?.nonce===order.nonce&&!held.reservation&&made?.nonce===order.nonce&&!!made.reservation;})===true);
 const t=one(fills);need(t,'original fill reply');const{query,evidence,echo,funding}=poolAnswer(t,p,b,txs,true),held=pending(currentPerpsEngineBoundary(t,b,false),key)!,made=pending(currentPerpsEngineBoundary(t,b),key)!;
 need(echo.kind==='fill'&&raw(echo.owner)===p.owner&&echo.marketId===p.marketId&&held.sentAt!==0&&echo.sentAt===BigInt(held.sentAt)&&BigInt(t.tx.now)-echo.sentAt<=60n,'fill echo');
 need(!query.depth&&query.at===BigInt(held.fillAt)&&oracleVerdict.fillEvidence(evidence,BigInt(held.fillAt)).covered,'historical evidence for the fill second');
 need(equal(made.reservation,order.reservation)&&order.reservation.price===evidence.short&&order.reservation.servedAt===evidence.servedAt&&order.reservation.index===funding.index&&order.fillAt===held.fillAt,'saved fill price');
 return{transaction:t,order,index:order.reservation.index,price:evidence.short,fill:{fillAt:held.fillAt,servedAt:evidence.servedAt.toString(),priceRaw:evidence.short.toString(),retried:held.retried}};
}
/** Requests are selected from original owner messages, never fixture labels or
 * query IDs. Every economic delta and payment retains its own source boundary. */
export function decodeCurrentPerpsOperations(owner:string,b:NativePerpsProofBinding,evidence:readonly OrderTransactionEvidence[]):CurrentPerpsOperation[]{
 const txs=evidence.map(verifyCurrentPerpsTransaction).sort((a,b)=>a.tx.lt<b.tx.lt?-1:a.tx.lt>b.tx.lt?1:a.hash.localeCompare(b.hash));need(txs.length<=10000&&new Set(txs.map(t=>t.hash)).size===txs.length,'original bounds');
 const requests=txs.filter(t=>t.account===owner).flatMap(t=>t.tx.outMessages.values().flatMap(m=>{const p=infer(t,m,b);return p?[p]:[];}));
 return requests.map(request=>{
  const p=request,origin=txs.find(t=>t.hash===p.dispatch.hash)!,rows=evidence.filter(e=>verifyCurrentPerpsTransaction(e).tx.lt>=origin.tx.lt),selected=txs.filter(t=>t.tx.lt>=origin.tx.lt),proof=inspectNativePerpsEvidence(p,b,rows),causal=currentPerpsDescendants(origin,selected);
  const economics:CurrentPerpsEconomics={orderRefundRaw:null,kind:p.kind,outcome:'unresolved',owner,engine:p.engine,riskVault:p.riskVault,marketId:p.marketId,queryId:p.queryId,generation:p.gen,requestBodyHash:p.bodyHash,dispatch:{lt:p.dispatch.lt,hash:p.dispatch.hash},positionBefore:null,positionAfter:null,depositRaw:p.depositRaw,feeRaw:'0',fundFeeRaw:'0',fundingAccruedRaw:'0',fundingCollectedRaw:'0',fundingCancelledRaw:'0',unpaidLossRaw:'0',realizedLossRaw:'0',fillPriceRaw:'0',entryNotionalDeltaRaw:'0',lpPayoutRaw:'0',localPayoutRaw:'0',paidInRaw:'0',paidOutRaw:'0',pendingOutRaw:'0',aggregateOwed:false,fill:null,cash:[],evidenceHashes:[...causal]};
  try{
   if(!('transactionHash'in proof))return{request,proof,economics};const terminal=selected.find(t=>t.hash===proof.transactionHash);need(terminal,'terminal boundary');const before=currentPerpsEngineBoundary(terminal,b,false),after=currentPerpsEngineBoundary(terminal,b),key=perpsPositionKey(Address.parse(owner),p.marketId),old=position(before,key),next=position(after,key),trade=perpsRequestTrade(p);
   const logged=currentPerpsEvents(terminal,b),event=one(logged.filter((e):e is PerpsTradeEvent=>e.type==='trade'&&raw(e.owner)===owner&&e.marketId===p.marketId&&e.queryId===BigInt(p.queryId)));
   // A liquidation that overtook the order returns its deposit in the liquidation's own transfer, under its query id.
   const liquidation=event?.kind===PERPS_EVENT.refusal?one(logged.filter(l=>l.type==='liquidation'&&raw(l.owner)===owner&&l.marketId===p.marketId)):null;
   economics.positionBefore=currentPerpsPositionAmounts(old);economics.positionAfter=currentPerpsPositionAmounts(next);economics.generation=proof.gen;
   if(event&&event.kind!==PERPS_EVENT.refusal){
    const market=after.book.markets.get(p.marketId),start=before.book.markets.get(p.marketId);need(market&&start,'engine market');const launchPool=after.peers.launchPools.has(market.pool),index=market.funding.index,from=old??emptyPerpsPosition();
    let plan:PerpsPlan;
    if(p.kind==='open'||p.kind==='increase'){
     const filled=fillOracle(p,b,selected,terminal,key),terms=filled.order.terms;economics.fill=filled.fill;causal.add(filled.transaction.hash);
     plan=perpsPlanOpen(market.params,from,filled.index,terms.size,filled.order.deposit,filled.price,filled.price,terms.limit,terms.level,before.book.fees[terms.level],terms.gen,launchPool,false);
    }else if(p.kind==='addMargin'){const funded={...from,margin:from.margin+BigInt(p.depositRaw)};plan={status:0,position:funded,fee:0n,payout:0n,lpPayout:0n,loss:0n,unpaidLoss:0n,notionalDelta:0n,fillPrice:event.fill,penalty:0n,reward:0n,overshootBps:0,funding:{amount:0n,collected:0n,unpaid:0n,cancelled:0n}};}
    else{need(old&&maybe(()=>decodeOracleResult(terminal.tx.inMessage!.body)),'original oracle reply');const o=exitOracle(terminal,p,b,selected,old);
     plan=p.kind==='removeMargin'?perpsPlanRemove(market.params,old,index,trade.amount!,o.price,o.forced,launchPool):p.kind==='funding'?perpsPlanFundingClaim(market.params,old,index,o.price,o.forced,launchPool)
      :perpsPlanClose(market.params,old,index,trade.size!,o.price,o.forced,trade.limit!,before.book.fees[old.level],launchPool);}
    need(plan.status===0,'the engine committed what its own rules refuse');
    need(equal(next,plan.position.size===0n?null:plan.position),'position accounting');need(event.fee===plan.fee&&event.lpPayout===plan.lpPayout&&event.unpaidLoss===plan.unpaidLoss&&(p.kind==='addMargin'||event.fill===plan.fillPrice),'event accounting');
    const split=perpsFeeSplit(plan.fee);
    need(after.book.marginLiability-before.book.marginLiability===plan.position.margin-(old?.margin??0n)&&after.book.feesAccrued-before.book.feesAccrued===split.accrued&&after.book.fund-before.book.fund===split.fund&&after.book.lossPending-before.book.lossPending===plan.loss&&after.book.collectedLossHeld-before.book.collectedLossHeld===plan.position.counterparty.collectedLoss-(old?.counterparty.collectedLoss??0n),'book accounting');
    // Open interest is kept per side and ladder level; the position's own lane takes the whole change.
    const long=(old?.size??plan.position.size)>0n,lane=old?.level??plan.position.level;
    for(let level=0;level<PERPS_LADDER_BPS.length;level++)for(const side of ['long','short'] as const)need(market.totals[side][level]-start.totals[side][level]===(level===lane&&(side==='long')===long?plan.notionalDelta:0n),'open interest accounting');
    Object.assign(economics,{feeRaw:String(plan.fee),fundFeeRaw:String(split.fund),fundingAccruedRaw:String(plan.funding.amount),fundingCollectedRaw:String(plan.funding.collected),fundingCancelledRaw:String(plan.funding.cancelled),unpaidLossRaw:String(plan.unpaidLoss),realizedLossRaw:String(plan.loss),fillPriceRaw:String(event.fill),entryNotionalDeltaRaw:String(plan.notionalDelta),lpPayoutRaw:String(plan.lpPayout),localPayoutRaw:String(plan.payout)});
   }else if(proof.feeRaw){need(event&&event.fee===BigInt(proof.feeRaw),'refusal charge');economics.feeRaw=proof.feeRaw;economics.fundFeeRaw=proof.feeRaw;}
   if(p.sourceWallet){const source=one(selected.filter(t=>t.account===p.sourceWallet&&currentPerpsMessageLink(origin,t))),q=decodeCurrentPerpsTransfer(Cell.fromBase64(p.bodyBoc));need(source,'deposit original');const credit=currentPerpsPayoutTarget(source,q,b,owner,p.engine,selected,causal);need(credit,'deposit credit');economics.cash.push(currentPerpsCash(source,credit,owner,p.engine,q.amount,owner));economics.paidInRaw=p.depositRaw;}
   const holderWallet=raw(after.ledger.slots.get(0)?.wallet);need(holderWallet,'current engine wallet');const local=proveCurrentPerpsPayment(terminal,holderWallet,p.engine,owner,liquidation?liquidation.queryId:BigInt(p.queryId),Cell.EMPTY,b,selected,causal,owner,liquidation?perpsLiquidationRewardTo(terminal,liquidation as PerpsLiquidationEvent,owner):0n);economics.cash.push(...local.cash);
   // A refund is what was physically sent. Beside a liquidation that closed the position it is one transfer with the
   // owner's remainder, which this operation then carries whole: the wallet moved one amount.
   if(event?.kind===PERPS_EVENT.refusal&&(p.kind==='open'||p.kind==='increase'))economics.orderRefundRaw=String(BigInt(p.depositRaw)-event.fee);
   if(proof.status==='refunded'||event?.kind===PERPS_EVENT.refusal||!event)economics.localPayoutRaw=String(local.amount);else need(local.amount===BigInt(economics.localPayoutRaw),'local payout equals accounting');
   // A refusal pays no LP share: a settlement record beside it is the position's own (a liquidation that pre-empted it).
   const record=proof.reason===null?after.book.settlements.get(key):undefined;let lpExpected=0n,lpPaid=0n;
   if(record){const command=currentPerpsRiskSettlement(currentPerpsSettlement(record).body);lpExpected=command.payout;
    const execution=selected.find(t=>t.account===p.riskVault&&t.succeeded&&t.tx.inMessage && matchesPerpsSettlementDelivery(t.tx.inMessage.body,currentPerpsSettlement(record).body,Boolean(b.perps.walletRecordHash))&&selected.some(sender=>sender.account===p.engine&&sender.succeeded&&currentPerpsMessageLink(sender,t)&&(sender.hash===terminal.hash||maybe(()=>currentPerpsEngineBoundary(sender,b,false).book.settlements.get(key)?.equals(record))===true)));
    if(execution){const state=currentPerpsRiskBoundary(execution,b),wallet=raw(state.slots.get(0)?.wallet);need(wallet,'risk wallet');const paid=provePerpsRiskPayment(execution,wallet,p.riskVault,owner,b,selected,causal);economics.cash.push(...paid.cash);lpPaid=paid.delivered?paid.amount:0n;for(const h of currentPerpsDescendants(execution,selected))causal.add(h);}
   }
   const seen=new Set<string>();economics.cash=economics.cash.filter(leg=>{const id=leg.ownerTransaction+':'+leg.direction;need(!seen.has(id),'cash cannot count twice');seen.add(id);return true;});
   economics.aggregateOwed=economics.cash.some(l=>l.aggregateOwed);economics.paidOutRaw=String((local.delivered?local.amount:0n)+lpPaid);economics.pendingOutRaw=String(local.amount+lpExpected+(proof.debt?BigInt(p.depositRaw):0n)-BigInt(economics.paidOutRaw));need(BigInt(economics.pendingOutRaw)>=0n,'cash bound');
   for(const cash of economics.cash){causal.add(cash.debitTransaction);causal.add(cash.creditTransaction);}// Retain original commands for each recovery payment, including independent
   // whole-owed claims and wallet retries, without counting them as new cash.
   for(const child of [...selected].reverse())if(causal.has(child.hash))for(const parent of selected)if(currentPerpsMessageLink(parent,child))causal.add(parent.hash);
   economics.evidenceHashes=[...causal];economics.outcome=proof.status;
  }catch(error){economics.issue=error instanceof Error?error.message:'Current Perps accounting unavailable';economics.outcome='unresolved';economics.cash=[];economics.positionBefore=null;economics.positionAfter=null;economics.generation=p.gen;economics.aggregateOwed=false;economics.fill=null;economics.orderRefundRaw=null;for(const key of ['feeRaw','fundFeeRaw','fundingAccruedRaw','fundingCollectedRaw','fundingCancelledRaw','unpaidLossRaw','realizedLossRaw','fillPriceRaw','entryNotionalDeltaRaw','lpPayoutRaw','localPayoutRaw','paidInRaw','paidOutRaw','pendingOutRaw'] as const)economics[key]='0';}
  return{request,proof,economics};
 });
}

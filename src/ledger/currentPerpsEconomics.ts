/* The stage-1 Perps engine's arithmetic, ported rule for rule from contracts/perps/engine_math.tolk,
 * engine_state.tolk (apply_plan), engine_commit.tolk (px_liquidation_commit), insurance_fund.tolk, engine_flow.tolk
 * (px_void_charge) and shared/risk/counterparty.tolk. Divisions floor as the TVM's do. A plan carries a status exactly
 * as the engine's does: PERPS_REASON.ok or the refusal the engine would give. Nothing here decides an outcome on its
 * own: the ledger compares these results with what the engine emitted and stored. */
import { PERPS_LADDER_BPS, PERPS_LEVELS, PERPS_REASON, oracleVerdict, perpsMarketTarget, type OracleEvidence, type PerpsFeeTable, type PerpsLevelOi, type PerpsMarket, type PerpsPosition } from './perpsEngine';
export const perpsAbs=(n:bigint)=>n<0n?-n:n;
const min=(a:bigint,b:bigint)=>a<b?a:b,max=(a:bigint,b:bigint)=>a>b?a:b;
const BPS=10000n,SCALE=1000000000n,LIMIT=1n<<120n,SIZE_LIMIT=1n<<127n;
export const PERPS_RULES={
 /** MIN_PERPS_ENTRY_NOTIONAL: a position's entry notional is at least this, and a smaller rest is a complete exit. */
 minEntryNotional:750000000n,
 /** The share of every trading fee that goes to the insurance fund; the rest accrues to the fee sink. */
 fundFeeShareBps:2500n,
 /** The vault reserves the profit cap plus this share of the notional. */
 reserveFloorBps:1500n,
 /** The profit cap: this many margins, at most the notional. */
 profitCapMargins:10n,
 /** A liquidation's penalty: this share of the position's maintenance rate, on the closed notional. */
 liquidationPenaltyBps:2500n,
 /** The liquidator's reward on the closed notional, at most the penalty due. */
 liquidationRewardBps:10n,
 liquidationSlack:16n,
 /** Positions at this ladder level and above count toward the insurance fund's target. */
 fundLevel:3,
 impactCapBps:350n,fundingInterval:3600n,fundingValidity:600n,
} as const;
export const perpsFloor=(n:bigint,d:bigint)=>{if(d<=0n)throw Error('Perps divisor');const q=n/d;return n<0n&&n%d!==0n?q-1n:q;};
const ceil=(n:bigint,d:bigint)=>-perpsFloor(-n,d);
const clamp128=(n:bigint)=>max(-SIZE_LIMIT,min(SIZE_LIMIT-1n,n));
const levelBps=(level:number)=>{if(!Number.isInteger(level)||level<0||level>=PERPS_LEVELS)throw Error('Perps level');return BigInt(PERPS_LADDER_BPS[level]);};
export const emptyPerpsPosition=():PerpsPosition=>({gen:0n,level:0,size:0n,margin:0n,entryNotional:0n,lastFundingIndex:0n,counterparty:{reserved:0n,pendingFunding:0n,collectedLoss:0n,remainingEntitlement:0n}});
export type CurrentPerpsMarket=PerpsMarket;
type Params=PerpsMarket['params'];
type Counterparty=PerpsPosition['counterparty'];
const copy=(p:PerpsPosition):PerpsPosition=>({...p,counterparty:{...p.counterparty}});
export const perpsNotional=(size:bigint,price:bigint)=>perpsAbs(size)*price/SCALE;

/** px_fund: funding accrued to `index`. A positive amount is booked as a claim on the vault, capped by the reserve and
 * the entitlement; a negative one cancels booked claims first, is then collected from the margin, and what the margin
 * cannot pay is returned as `unpaid`. Neither a booked claim nor a reserve release is cash. */
export function currentPerpsFunding(p:PerpsPosition,index:bigint){
 const position=copy(p),cp=position.counterparty;position.lastFundingIndex=index;
 const amount=p.size===0n?0n:perpsFloor(p.entryNotional*(index-p.lastFundingIndex)*(p.size>0n?-1n:1n),BPS);
 let collected=0n,unpaid=0n,cancelled=0n;
 if(amount>0n)cp.pendingFunding=min(cp.pendingFunding+amount,min(cp.reserved,cp.remainingEntitlement));
 if(amount<0n){cancelled=min(cp.pendingFunding,-amount);cp.pendingFunding-=cancelled;cp.remainingEntitlement-=cancelled;const debt=-amount-cancelled;collected=min(debt,p.margin);unpaid=min(debt-collected,LIMIT-1n);position.margin-=collected;cp.collectedLoss+=collected;}
 return{position,amount,collected,unpaid,cancelled};
}
/** px_fill: the oracle price moved against the trade by its impact, which grows with its notional at that price in
 * units of `depthUnit` (raw T3) and saturates at 350 bps. */
export function currentPerpsFill(m:{params:Params},size:bigint,price:bigint){
 const p=m.params,ratio=min(perpsAbs(size)*price/p.depthUnit,(PERPS_RULES.impactCapBps+1n)*SCALE),impact=min(PERPS_RULES.impactCapBps,p.impactAlpha*ratio/SCALE+p.impactBeta*(ratio*ratio/SCALE)/SCALE);
 return price+perpsFloor((size>0n?price:-price)*impact,BPS);
}
const withinLimit=(size:bigint,price:bigint,limit:bigint)=>limit>0n&&(size>0n?price<=limit:price>=limit);
/** Base maintenance at every level, raised by the size tiers: +100 bps above 5 depth units, +200 above 10. The size is
 * the position's entry notional, so a move of the price alone never changes its tier. */
export function perpsMaintenanceBps(params:Params,entryNotional:bigint){const units=entryNotional/params.depthUnit;return BigInt(params.maintenanceBps)+(units<=5n?0n:units<=10n?100n:200n);}
export const perpsMaintenance=(params:Params,entryNotional:bigint,notional:bigint)=>ceil(notional*perpsMaintenanceBps(params,entryNotional),BPS);
/** A level suits a position only while its initial margin is at least twice the position's maintenance. */
export const perpsLevelFits=(params:Params,entryNotional:bigint,level:number)=>BPS*BPS>=2n*perpsMaintenanceBps(params,entryNotional)*levelBps(level);
/** The initial margin of a level: the larger of the entry notional and the notional at `price`, over the leverage. */
export const perpsRequiredMargin=(entryNotional:bigint,size:bigint,price:bigint,level:number)=>ceil(max(entryNotional,perpsNotional(size,price))*BPS,levelBps(level));
export function perpsPnl(p:Pick<PerpsPosition,'size'|'entryNotional'>,price:bigint){const value=perpsAbs(p.size)*price-p.entryNotional*SCALE;return clamp128(perpsFloor(p.size>0n?value:-value,SCALE));}
const reserveFloor=(entryNotional:bigint)=>ceil(entryNotional*PERPS_RULES.reserveFloorBps,BPS);
/** counterparty_should_liquidate: the vault's reserve no longer covers the claim plus its floor, or the entitlement is used up. */
export function perpsCounterpartyShouldLiquidate(c:Counterparty,fullPnl:bigint,minimumReserve:bigint){
 const liability=max(fullPnl,0n)+c.pendingFunding;return c.reserved<=liability+minimumReserve||min(c.reserved,c.remainingEntitlement)<=liability;
}
/** counterparty_plan_close. */
export function perpsCounterpartyClose(state:Counterparty,fullPnl:bigint,closeSize:bigint,totalSize:bigint,userCash:bigint,minimumReserve:bigint,fundingDebt:bigint){
 if(!(totalSize>0n&&closeSize>0n&&closeSize<=totalSize&&userCash>=0n&&fundingDebt>=0n))throw Error('Perps counterparty value');
 let forced=fundingDebt>0n||perpsCounterpartyShouldLiquidate(state,fullPnl,minimumReserve),closedSize=forced?totalSize:closeSize;
 const fundingClaim=min(state.pendingFunding,min(state.reserved,state.remainingEntitlement));
 let remainingReserve=0n,remainingEntitlement=0n,closedEntitlement=state.remainingEntitlement-fundingClaim;
 if(!forced&&closedSize<totalSize){
  remainingReserve=ceil((state.reserved-fundingClaim)*(totalSize-closedSize),totalSize);
  if(remainingReserve<=ceil(minimumReserve*(totalSize-closedSize),totalSize)){forced=true;closedSize=totalSize;remainingReserve=0n;}
  else{const available=state.remainingEntitlement-fundingClaim;closedEntitlement=available*closedSize/totalSize;remainingEntitlement=available-closedEntitlement;}
 }
 const realized=perpsFloor(fullPnl*closedSize,totalSize),priceProfit=max(realized,0n),priceLoss=max(-realized,0n);
 const fundedClaim=min(state.reserved-remainingReserve,min(fundingClaim+priceProfit,fundingClaim+closedEntitlement)),totalLoss=priceLoss+fundingDebt;
 const userProfit=max(fundedClaim-totalLoss,0n),grossDebit=max(totalLoss-fundedClaim,0n),userDebit=min(grossDebit,userCash),unpaidLoss=grossDebit-userDebit;
 if(!(state.reserved-remainingReserve-userProfit>=0n&&userProfit<=state.reserved&&fundedClaim<=state.remainingEntitlement))throw Error('Perps counterparty value');
 return{state:{reserved:remainingReserve,pendingFunding:0n,collectedLoss:state.collectedLoss+userDebit,remainingEntitlement},forced,closedSize,realized,userProfit,userDebit,unpaidLoss};
}
/** px_liquidatable: unpaid funding, equity below maintenance, or the counterparty's own limits. */
export function perpsLiquidatable(params:Params,p:PerpsPosition,price:bigint,debt:bigint){
 const pnl=perpsPnl(p,price);return debt>0n||p.margin+pnl<perpsMaintenance(params,p.entryNotional,perpsNotional(p.size,price))||perpsCounterpartyShouldLiquidate(p.counterparty,pnl,reserveFloor(p.entryNotional));
}
/** A launch pool's market can force a close only for funding left unpaid after applying the collateral. */
const forceEligible=(launchPool:boolean,params:Params,funded:PerpsPosition,price:bigint,debt:bigint)=>launchPool?debt>0n:perpsLiquidatable(params,funded,price,debt);
/** Every voluntary change must leave a position that no forced path closes on the same evidence and whose margin
 * covers its loss at the forced price. */
const survives=(launchPool:boolean,params:Params,next:PerpsPosition,forcedPrice:bigint,debt:bigint)=>next.size===0n||(!forceEligible(launchPool,params,next,forcedPrice,debt)&&next.margin+perpsPnl(next,forcedPrice)>=0n);

export type PerpsPlan={status:number;position:PerpsPosition;fee:bigint;payout:bigint;lpPayout:bigint;loss:bigint;unpaidLoss:bigint;notionalDelta:bigint;fillPrice:bigint;
 penalty:bigint;reward:bigint;overshootBps:number;funding:{amount:bigint;collected:bigint;unpaid:bigint;cancelled:bigint}};
const NO_FUNDING={amount:0n,collected:0n,unpaid:0n,cancelled:0n};
const refuse=(p:PerpsPosition,status:number):PerpsPlan=>({status,position:copy(p),fee:0n,payout:0n,lpPayout:0n,loss:0n,unpaidLoss:0n,notionalDelta:0n,fillPrice:0n,penalty:0n,reward:0n,overshootBps:0,funding:NO_FUNDING});
const accept=(position:PerpsPosition,funded:ReturnType<typeof currentPerpsFunding>,values:Partial<PerpsPlan>):PerpsPlan=>{
 const{position:_position,...funding}=funded;return{...refuse(position,PERPS_REASON.ok),funding,...values};
};
const R=PERPS_REASON;
/** px_plan_open, for an open (`original.size` 0) or an increase, at ladder level `level` and that level's fee. The
 * profit cap is fixed here: min(10 margins, notional). The vault reserves it above the 15% floor, and the added
 * notional's share of it extends the entitlement. `admit` plans the acceptance; without it the plan is an accepted
 * order's fill, which governance's ceiling and the market's cap, checked at the acceptance, no longer bind. */
export function perpsPlanOpen(params:Params,original:PerpsPosition,index:bigint,delta:bigint,deposit:bigint,price:bigint,forcedPrice:bigint,limit:bigint,level:number,feeBps:number,freshGen:bigint,launchPool:boolean,admit=true):PerpsPlan{
 if(feeBps>10000||price<=0n||delta===0n||delta===-SIZE_LIMIT||level<0||level>=PERPS_LADDER_BPS.length||(admit&&level>params.ceiling)||(original.size!==0n&&((original.size>0n)!==(delta>0n)||original.level!==level)))return refuse(original,R.badTerms);
 const sumSize=original.size+delta;if(perpsAbs(sumSize)>=SIZE_LIMIT)return refuse(original,R.badTerms);
 const funded=currentPerpsFunding(original,index);if(funded.unpaid!==0n)return refuse(original,R.funding);
 // New entitlement cannot fund a claim that already reached the old position's limit.
 if(original.size!==0n&&perpsCounterpartyShouldLiquidate(funded.position.counterparty,perpsPnl(funded.position,forcedPrice),reserveFloor(funded.position.entryNotional)))return refuse(original,R.liquidatable);
 const fill=currentPerpsFill({params},delta,price);if(fill<=0n||fill>=LIMIT)return refuse(original,R.badTerms);
 if(!withinLimit(delta,fill,limit))return refuse(original,R.limit);
 const added=perpsNotional(delta,fill),notional=original.entryNotional+added;
 if(added<=0n||notional<PERPS_RULES.minEntryNotional||(admit&&notional>params.oiCap)||notional>=LIMIT)return refuse(original,R.cap);
 const fee=added*BigInt(feeBps)/BPS,margin=funded.position.margin+deposit-fee,required=perpsRequiredMargin(notional,sumSize,price,level);
 if(margin<required||margin>=LIMIT||!perpsLevelFits(params,notional,level))return refuse(original,R.margin);
 const next=funded.position;next.gen=original.size===0n?freshGen:original.gen;next.level=level;next.size=sumSize;next.entryNotional=notional;next.margin=margin;
 const cap=min(PERPS_RULES.profitCapMargins*margin,notional),cp=next.counterparty;
 cp.reserved=max(cp.reserved,cap+reserveFloor(notional));cp.remainingEntitlement+=cap*added/notional;
 if(!survives(launchPool,params,next,forcedPrice,funded.unpaid))return refuse(original,R.liquidatable);
 return accept(next,funded,{fee,notionalDelta:added,fillPrice:fill});
}
/** px_plan_remove: the rest must hold the initial margin of the position's own level. */
export function perpsPlanRemove(params:Params,original:PerpsPosition,index:bigint,amount:bigint,price:bigint,forcedPrice:bigint,launchPool:boolean):PerpsPlan{
 if(original.size===0n||amount===0n||amount>original.margin||price<=0n)return refuse(original,R.badTerms);
 const funded=currentPerpsFunding(original,index);if(funded.unpaid!==0n||amount>funded.position.margin)return refuse(original,R.funding);
 const next=funded.position;next.margin-=amount;
 if(next.margin<perpsRequiredMargin(next.entryNotional,next.size,price,original.level))return refuse(original,R.margin);
 if(!survives(launchPool,params,next,forcedPrice,funded.unpaid))return refuse(original,R.liquidatable);
 return accept(next,funded,{payout:amount,fillPrice:price});
}
/** px_plan_close with kind 3: the funding-only claim. */
export function perpsPlanFundingClaim(params:Params,original:PerpsPosition,index:bigint,price:bigint,forcedPrice:bigint,launchPool:boolean):PerpsPlan{
 if(original.size===0n||price<=0n||forcedPrice<=0n)return refuse(original,R.badTerms);
 const funded=currentPerpsFunding(original,index),next=funded.position,cp=next.counterparty,paid=cp.pendingFunding;
 cp.reserved-=paid;cp.remainingEntitlement-=paid;cp.pendingFunding=0n;const loss=cp.collectedLoss;cp.collectedLoss=0n;
 if(!survives(launchPool,params,next,forcedPrice,funded.unpaid))return refuse(original,R.liquidatable);
 return accept(next,funded,{lpPayout:paid,loss,fillPrice:price});
}
/** px_plan_close with kind 1: a voluntary close of `requested` (0 for all), charged the fee of the position's level
 * from the closed part's own proceeds. */
export function perpsPlanClose(params:Params,original:PerpsPosition,index:bigint,requested:bigint,price:bigint,forcedPrice:bigint,limit:bigint,feeBps:number,launchPool:boolean):PerpsPlan{
 if(feeBps>10000||original.size===0n||price<=0n||forcedPrice<=0n)return refuse(original,R.badTerms);
 const funded=currentPerpsFunding(original,index);
 if(requested!==0n&&((requested>0n)!==(original.size>0n)||perpsAbs(requested)>perpsAbs(original.size)))return refuse(original,R.badTerms);
 const total=perpsAbs(original.size);let size=requested===0n?total:perpsAbs(requested);
 // A dust remainder is a complete exit and receives the complete-exit limit check.
 if(original.entryNotional-original.entryNotional*size/total<PERPS_RULES.minEntryNotional)size=total;
 const direction=original.size>0n?-size:size,fill=currentPerpsFill({params},direction,price);
 if(fill<=0n||fill>=LIMIT)return refuse(original,R.badTerms);
 if(!withinLimit(direction,fill,limit))return refuse(original,R.limit);
 const cp=perpsCounterpartyClose(funded.position.counterparty,perpsPnl(funded.position,fill),size,total,funded.position.margin,reserveFloor(original.entryNotional),funded.unpaid);
 // A voluntary partial order cannot silently turn into a forced liquidation at another price.
 if(cp.closedSize!==size)return refuse(original,R.liquidatable);
 const marginShare=funded.position.margin*size/total,proceeds=max(marginShare-cp.userDebit,0n),retained=funded.position.margin-marginShare-max(cp.userDebit-marginShare,0n);
 const fee=min(perpsNotional(direction,fill)*BigInt(feeBps)/BPS,proceeds),released=original.entryNotional*size/total;
 const next=funded.position;next.size=original.size>0n?total-size:size-total;next.entryNotional-=released;next.margin=retained;
 const loss=cp.state.collectedLoss;next.counterparty={...cp.state,collectedLoss:0n};
 if(!survives(launchPool,params,next,forcedPrice,funded.unpaid))return refuse(original,R.liquidatable);
 return accept(next,funded,{fee,payout:proceeds-fee,lpPayout:cp.userProfit,loss,notionalDelta:-released,fillPrice:fill,unpaidLoss:min(cp.unpaidLoss,LIMIT-1n)});
}
/** px_liquidation_size: the smallest slice that leaves the rest with equity at or above the initial margin of the
 * next lower level at the forced price once the slice has paid its penalty; the whole position at 1x or when no slice
 * reaches that. */
export function perpsLiquidationSize(level:number,total:bigint,equity:bigint,notional:bigint,penaltyBps:bigint){
 if(level===0)return total;
 const leverage=levelBps(level-1),need=notional*BPS*BPS-(equity-PERPS_RULES.liquidationSlack)*BPS*leverage,span=notional*(BPS*BPS-penaltyBps*leverage);
 if(span<=0n||need>=span)return total;
 return max(ceil(total*need,span),1n);
}
function liquidationSlice(params:Params,original:PerpsPosition,funded:ReturnType<typeof currentPerpsFunding>,pnl:bigint,size:bigint,total:bigint,price:bigint,penaltyBps:bigint):PerpsPlan{
 const start=funded.position,cp=perpsCounterpartyClose(start.counterparty,pnl,size,total,start.margin,reserveFloor(original.entryNotional),funded.unpaid);
 const closed=cp.closedSize,full=closed===total,released=original.entryNotional*closed/total,closedNotional=perpsNotional(closed,price);
 const due=ceil(closedNotional*penaltyBps,BPS),cash=start.margin-cp.userDebit,penalty=min(due,cash);
 const next=copy(start);next.size=original.size>0n?total-closed:closed-total;next.entryNotional-=released;next.margin=full?0n:cash-penalty;
 const loss=cp.state.collectedLoss;next.counterparty={...cp.state,collectedLoss:0n};
 if(!full){
  const restPnl=perpsPnl(next,price),rest=perpsNotional(next.size,price),equity=next.margin+restPnl;
  if(equity<=perpsMaintenance(params,next.entryNotional,rest)||equity<ceil(rest*BPS,levelBps(original.level-1))||perpsCounterpartyShouldLiquidate(next.counterparty,restPnl,reserveFloor(next.entryNotional)))return refuse(original,R.liquidatable);
 }
 return accept(next,funded,{payout:full?cash-penalty:0n,penalty,reward:min(closedNotional*PERPS_RULES.liquidationRewardBps/BPS,due),lpPayout:cp.userProfit,loss,notionalDelta:-released,fillPrice:price,unpaidLoss:min(cp.unpaidLoss,LIMIT-1n)});
}
/** px_plan_liquidate: a forced liquidation at the forced price (the short window), only while the position is
 * liquidatable there. At 1x it closes the position; above, the smallest slice that restores the next lower level's
 * initial margin, or everything when the counterparty forces it or no slice can. The penalty replaces the trading
 * fee; a partial close pays its owner nothing and a full close pays the owner the rest. */
export function perpsPlanLiquidate(params:Params,original:PerpsPosition,index:bigint,price:bigint,launchPool:boolean):PerpsPlan{
 if(original.size===0n||price<=0n)return refuse(original,R.badTerms);
 const funded=currentPerpsFunding(original,index),total=perpsAbs(original.size),notional=perpsNotional(total,price),pnl=perpsPnl(funded.position,price),equity=funded.position.margin+pnl,maintenance=perpsMaintenance(params,original.entryNotional,notional);
 if(!(launchPool?funded.unpaid>0n:funded.unpaid>0n||equity<maintenance||perpsCounterpartyShouldLiquidate(funded.position.counterparty,pnl,reserveFloor(original.entryNotional))))return refuse(original,R.liquidatable);
 const penaltyBps=ceil(perpsMaintenanceBps(params,original.entryNotional)*PERPS_RULES.liquidationPenaltyBps,BPS);
 let size=perpsLiquidationSize(original.level,total,equity,notional,penaltyBps);
 if(original.entryNotional-original.entryNotional*size/total<PERPS_RULES.minEntryNotional)size=total;
 let plan=liquidationSlice(params,original,funded,pnl,size,total,price,penaltyBps);
 if(plan.status!==R.ok)plan=liquidationSlice(params,original,funded,pnl,total,total,price,penaltyBps);
 const below=maintenance-equity;plan.overshootBps=below<=0n||notional===0n?0:Number(min(below*BPS/notional,0xffffn));
 return plan;
}
/** apply_plan's split of a trading fee between the insurance fund and the fee sink. */
export function perpsFeeSplit(fee:bigint){const fund=fee*PERPS_RULES.fundFeeShareBps/BPS;return{fund,accrued:fee-fund};}
/** px_void_charge: the fee an order would have paid at its level on the notional it was accepted for, at most its
 * deposit. A void keeps it for the insurance fund; every other refusal is free. */
export const perpsVoidCharge=(notional:bigint,fees:PerpsFeeTable,level:number,deposit:bigint)=>min(notional*BigInt(fees[level])/BPS,deposit);
/** The insurance fund's target over every market (the engine keeps it as PxMarkets.fundTarget), with `added` notional
 * at one market's level and side. It holds every accepted order's part. */
export function perpsFundTarget(markets:ReadonlyMap<number,PerpsMarket>,added?:{marketId:number;level:number;long:boolean;notional:bigint}){
 let target=0n;
 for(const[id,market]of markets){
  let totals=market.totals;
  if(added&&added.marketId===id){const side=[...(added.long?totals.long:totals.short)] as PerpsLevelOi;side[added.level]+=added.notional;totals={...totals,[added.long?'long':'short']:side};}
  target+=perpsMarketTarget(totals,market.params);
 }
 return target;
}
/** fund_admits, asked when an order is accepted: levels below 5x need no fund; 5x and 10x are admitted while the fund covers the target with them. */
export const perpsFundAdmits=(fund:bigint,markets:ReadonlyMap<number,PerpsMarket>,marketId:number,level:number,long:boolean,notional:bigint)=>level<PERPS_RULES.fundLevel||perpsFundTarget(markets,{marketId,level,long,notional})<=fund;
/** px_liquidation_commit's insurance-fund side. The penalty goes to the fund. A loss beyond the margin is paid from
 * the fund into lossPending, up to its balance and to the market's remaining draw (its perpsDrawLimit before this close less
 * what it drew since its last reset). Then the reward leaves the fund when it is paid to the liquidator. */
export function perpsLiquidationFund(fund:bigint,plan:Pick<PerpsPlan,'penalty'|'unpaidLoss'|'reward'>,limit:bigint,draw:bigint,toPayer:boolean){
 let balance=fund+plan.penalty;const covered=min(plan.unpaidLoss,balance),paid=min(covered,max(limit-draw,0n));balance-=paid;
 const reward=toPayer?min(plan.reward,balance):0n;balance-=reward;
 return{fund:balance,paid,reward,draw:draw+paid,cutShort:paid<covered};
}
/** px_accrue: the index accrued to `at` at the stored rate, which holds until `validUntil`. A fill accrues it to the
 * second the engine processes it, from which its position pays funding. */
export function perpsAccrueFunding(old:PerpsMarket['funding'],at:bigint):PerpsMarket['funding']{
 if(at<=old.accruedAt)return old;
 const next={...old},until=min(at,old.validUntil);
 if(until>old.accruedAt){const numerator=old.rate*(until-old.accruedAt)+old.remainder,change=perpsFloor(numerator,PERPS_RULES.fundingInterval);next.index+=change;next.remainder=numerator-change*PERPS_RULES.fundingInterval;}
 next.accruedAt=at;return next;
}
/** px_observe: one oracle observation of a market's funding. One served before a fill accrued the index sets the rate
 * from that second on. */
export function perpsObserveFunding(old:PerpsMarket['funding'],params:Params,e:OracleEvidence,now:bigint):PerpsMarket['funding']{
 if(e.historical||now-e.servedAt>30n||e.servedAt<=old.observedAt)return old;
 const next={...perpsAccrueFunding(old,e.servedAt),observedAt:e.servedAt};
 if(oracleVerdict.priced(e,now)&&oracleVerdict.aligned(e)){const median=oracleVerdict.median(e),raw=perpsFloor((e.short-median)*BPS,median),cap=BigInt(params.fundingCapBps);next.rate=max(-cap,min(cap,raw));next.validUntil=e.servedAt+PERPS_RULES.fundingValidity;}
 return next;
}

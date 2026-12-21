import assert from 'node:assert/strict';
import { perpsAccrueFunding, currentPerpsFill, currentPerpsFunding, emptyPerpsPosition, perpsFeeSplit, perpsFundAdmits, perpsFundTarget, perpsLevelFits, perpsLiquidationFund, perpsLiquidationSize, perpsMaintenanceBps, perpsPlanClose, perpsPlanLiquidate, perpsPlanOpen, perpsPlanRemove, perpsRequiredMargin, perpsVoidCharge, PERPS_RULES } from '../ledger/currentPerpsEconomics';
import { perpsDrawLimit, PERPS_REASON, type PerpsFeeTable, type PerpsLevelOi, type PerpsMarket, type PerpsPosition } from '../ledger/perpsEngine';
/* Stage-1 arithmetic by hand-computed vectors. The same functions are checked against what the engine itself stored
 * and emitted in ledger-current-perps-test.ts; these pin the rules a capture does not reach. */
const T=1000000000n,FEES:PerpsFeeTable=[30,30,30,20,10],R=PERPS_REASON,lanes=():PerpsLevelOi=>[0n,0n,0n,0n,0n];
const params:PerpsMarket['params']={depthUnit:1000n*T,oiCap:100n*T,impactAlpha:0n,impactBeta:0n,ceiling:4,maintenanceBps:250,fundingCapBps:100,stressGapBps:1000,horizon:10,sigmaMultiple:4,costBps:10};
const open=(size:bigint,deposit:bigint,level:number,price=T,limit=size>0n?2n*T:1n,old:PerpsPosition=emptyPerpsPosition(),p=params)=>perpsPlanOpen(p,old,0n,size,deposit,price,price,limit,level,FEES[level],7n,false);
// The ladder and its fees: 1x, 2x, 3x at 30 bps, 5x at 20, 10x at 10; a quarter of each fee is the fund's.
for(const[level,leverage,fee]of[[0,1n,30n],[1,2n,30n],[2,3n,30n],[3,5n,20n],[4,10n,10n]] as const){
 const notional=10n*T,charge=notional*fee/10000n,need=(notional+leverage-1n)/leverage,plan=open(10n*T,need+charge,level);
 assert.equal(plan.status,R.ok,`level ${level}`);assert.equal(plan.fee,charge);assert.equal(plan.position.level,level);assert.equal(plan.position.margin,need);assert.equal(plan.position.gen,7n);
 assert.deepEqual(perpsFeeSplit(plan.fee),{fund:charge/4n,accrued:charge-charge/4n});
 assert.equal(open(10n*T,need+charge-1n,level).status,R.margin,`level ${level}: one unit short of the initial margin`);
 // The profit cap is ten margins, at most the notional; the vault reserves it above 15% of the notional.
 const cap=10n*need<notional?10n*need:notional;assert.equal(plan.position.counterparty.remainingEntitlement,cap);assert.equal(plan.position.counterparty.reserved,cap+notional*1500n/10000n);
}
assert.equal(perpsRequiredMargin(10n*T,10n*T,T,4),T);assert.equal(perpsRequiredMargin(10n*T,10n*T,2n*T,4),2n*T,'the larger of entry and current notional');
// A level above the market's ceiling, a changed level on an increase and an opposite increase are bad terms.
assert.equal(open(T,2n*T,4,T,2n*T,emptyPerpsPosition(),{...params,ceiling:3}).status,R.badTerms);
const held=open(10n*T,6n*T,1).position;assert.equal(open(T,T,2,T,2n*T,held).status,R.badTerms);assert.equal(open(-T,T,1,T,1n,held).status,R.badTerms);
const more=open(T,T,1,T,2n*T,held);assert.equal(more.status,R.ok);assert.equal(more.position.gen,held.gen);assert.equal(more.notionalDelta,T);assert.equal(more.position.entryNotional,11n*T);
assert.equal(open(T,2n*T,0,T,T-1n).status,R.limit);assert.equal(open(T/2n,T,0).status,R.cap,'below the minimum entry notional');assert.equal(open(101n*T,200n*T,0).status,R.cap,'above the market cap');
// An accepted order is a commitment: its fill asks for neither the ceiling nor the cap again.
{const fill=(p:typeof params,size:bigint,deposit:bigint,level:number)=>perpsPlanOpen(p,emptyPerpsPosition(),0n,size,deposit,T,T,2n*T,level,FEES[level],7n,false,false);
 assert.equal(fill({...params,ceiling:3},T,2n*T,4).status,R.ok);assert.equal(fill(params,101n*T,200n*T,0).status,R.ok);assert.equal(fill(params,T/2n,T,0).status,R.cap,'the minimum still binds');}
// Maintenance rises with the entry notional in units of the market's depth, whatever the token's price, and a level fits only while its initial margin is twice the maintenance.
assert.deepEqual([1n,5999n,6000n,10999n,11000n].map(notional=>perpsMaintenanceBps(params,notional*T)),[250n,250n,350n,350n,450n]);
assert(perpsLevelFits(params,T,4));assert(!perpsLevelFits({...params,maintenanceBps:501},T,4));assert(perpsLevelFits({...params,maintenanceBps:501},T,3));
// Impact moves the price against the trade by its value in T3, and saturates at 350 bps.
const impact={params:{...params,impactAlpha:100n,impactBeta:0n}};assert.equal(currentPerpsFill(impact,1000n*T,T),T+T/100n);assert.equal(currentPerpsFill(impact,-1000n*T,T),T-T/100n);assert.equal(currentPerpsFill(impact,100000n*T,T),T+T*350n/10000n);
assert.equal(currentPerpsFill(impact,1000000n*T,T/1000n),T/1000n+T/100000n,'a million tokens worth 1,000 T3 cost what 1,000 tokens worth 1,000 T3 do');
// Funding: a long pays a rising index from its margin; what the margin cannot pay is unpaid.
const paid=currentPerpsFunding(held,10n);assert.equal(paid.amount,-10n*T/1000n*1n*10n/10n);assert.equal(paid.collected,-paid.amount);assert.equal(paid.position.margin,held.margin+paid.amount);assert.equal(paid.position.counterparty.collectedLoss,paid.collected);
assert.equal(currentPerpsFunding({...held,margin:1n},10n).unpaid,-paid.amount-1n);
// The index accrues at the stored rate until the rate expires; a second already accrued changes nothing.
{const f={index:5n,remainder:0n,rate:10n,accruedAt:100n,observedAt:100n,validUntil:700n,sweepFrom:0n} as PerpsMarket['funding'],step=PERPS_RULES.fundingInterval;
 const a=perpsAccrueFunding(f,400n);assert.deepEqual([a.index*step+a.remainder,a.accruedAt,a.observedAt],[5n*step+3000n,400n,100n]);
 const b=perpsAccrueFunding(a,900n);assert.deepEqual([b.index*step+b.remainder,b.accruedAt],[5n*step+6000n,900n]);assert.equal(perpsAccrueFunding(a,400n),a);}
// Margin removal keeps the initial margin of the position's own level.
assert.equal(perpsPlanRemove(params,held,0n,held.margin-5n*T,T,T,false).status,R.ok);assert.equal(perpsPlanRemove(params,held,0n,held.margin-5n*T+1n,T,T,false).status,R.margin);
// A close pays the margin share less the fee at the position's level; a dust remainder closes everything.
const closed=perpsPlanClose(params,held,0n,0n,T,T,1n,FEES[1],false);assert.equal(closed.status,R.ok);assert.equal(closed.position.size,0n);assert.equal(closed.fee,10n*T*30n/10000n);assert.equal(closed.payout,held.margin-closed.fee);assert.equal(closed.notionalDelta,-10n*T);
assert.equal(perpsPlanClose(params,held,0n,95n*T/10n,T,T,1n,FEES[1],false).position.size,0n,'a rest under the minimum notional is a complete exit');
assert.equal(perpsPlanClose(params,held,0n,5n*T,T,T,T+1n,FEES[1],false).status,R.limit);
// Liquidation: nothing while the position holds its maintenance; at 1x everything; above, the smallest slice that
// restores the next lower level's initial margin after the penalty, which is a quarter of the maintenance rate.
const ten=open(100n*T,10n*T+100n*T*10n/10000n,4).position;assert.equal(perpsPlanLiquidate(params,ten,0n,T,false).status,R.liquidatable);
const slice=perpsPlanLiquidate(params,ten,0n,T*92n/100n,false);assert.equal(slice.status,R.ok);assert(slice.position.size>0n&&slice.position.size<ten.size,'a partial close');assert.equal(slice.payout,0n,'a partial liquidation pays its owner nothing');
assert(slice.penalty>0n&&slice.reward>0n&&slice.reward<=slice.penalty&&slice.position.level===4);
{const price=T*92n/100n,rest=slice.position,equity=rest.margin+(rest.size*price-rest.entryNotional*T)/T,notional=rest.size*price/T;assert(equity*5n>=notional,'the rest holds the 5x initial margin');}
const deep=perpsPlanLiquidate(params,ten,0n,T*80n/100n,false);assert.equal(deep.status,R.ok);assert.equal(deep.position.size,0n);assert(deep.unpaidLoss>0n,'a loss beyond the margin');
assert.equal(perpsLiquidationSize(0,100n,1n,100n,63n),100n,'1x closes whole');
assert.equal(PERPS_RULES.liquidationPenaltyBps,2500n);
// The fund: the penalty comes in, a loss beyond the margin goes out up to the balance and the market's remaining
// draw, then the reward leaves only when it is paid to a liquidator.
assert.deepEqual(perpsLiquidationFund(100n,{penalty:10n,unpaidLoss:50n,reward:5n},1000n,0n,true),{fund:55n,paid:50n,reward:5n,draw:50n,cutShort:false});
assert.deepEqual(perpsLiquidationFund(100n,{penalty:10n,unpaidLoss:500n,reward:5n},1000n,0n,false),{fund:0n,paid:110n,reward:0n,draw:110n,cutShort:false});
assert.deepEqual(perpsLiquidationFund(100n,{penalty:10n,unpaidLoss:50n,reward:5n},40n,30n,true),{fund:95n,paid:10n,reward:5n,draw:40n,cutShort:true});
// The fund's target counts 5x and 10x notional only, open and accepted, on the larger side, at the stress gap less maintenance.
const market=(long:PerpsLevelOi,short:PerpsLevelOi):PerpsMarket=>({params,totals:{pending:0n,long,short,orders:0,activeAt:0,pendingHighLong:0n,pendingHighShort:0n}} as PerpsMarket);
const markets=new Map([[1,market([100n*T,0n,0n,10n*T,10n*T],[0n,0n,0n,0n,30n*T])],[1000,market(lanes(),lanes())]]);
assert.equal(perpsFundTarget(markets),30n*T*750n/10000n);assert.equal(perpsFundTarget(markets,{marketId:1000,level:4,long:true,notional:10n*T}),40n*T*750n/10000n);
assert(perpsFundAdmits(0n,markets,1,2,true,1000n*T),'levels below 5x need no fund');assert(!perpsFundAdmits(30n*T*750n/10000n,markets,1,3,false,T));assert(perpsFundAdmits(31n*T*750n/10000n,markets,1,3,false,T));
{const m=market([0n,0n,0n,0n,10n*T],lanes()),totals={...m.totals,pending:5n*T,pendingHighLong:5n*T};assert.equal(perpsFundTarget(new Map([[1,{...m,totals}]])),15n*T*750n/10000n,'accepted 5x and 10x orders are covered');
 assert.equal(perpsDrawLimit(totals,params),10n*T*750n/10000n,'a market draws for its open interest alone');}
// A void keeps the fee of the order's level, at most the deposit.
assert.equal(perpsVoidCharge(5n*T,FEES,1,6n*T),15000000n);assert.equal(perpsVoidCharge(10n*T,FEES,4,T),10000000n);assert.equal(perpsVoidCharge(10n*T,FEES,0,1n),1n);assert.equal(perpsVoidCharge(0n,FEES,0,T),0n);
console.log('Current Perps economics (stage 1): ladder, fee table and fund share, reserve and cap, entitlement, maintenance tiers, impact, funding, margin removal, close, partial and full liquidation, fund payout, fund target and void-charge vectors passed.');

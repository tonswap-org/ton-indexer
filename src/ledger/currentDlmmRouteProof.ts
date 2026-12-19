import { Address, beginCell, Cell } from '@ton/core';
import { decodeRouteCont, decodeSwap, decodeSwapResult, SwapStatus, type Swap, type SwapEvent } from './currentDlmmState';
import { currentDlmmPoolBinding, currentT3ActiveState, decodeSpotTokenTransfer, verifyCurrentT3Transaction, verifySpotMessageLink, verifySpotTokenDelivery, type CurrentDlmmProofBinding, type CurrentDlmmWallet, type CurrentT3Transaction, type CurrentT3TransactionEvidence, type SpotProofBinding } from './currentDlmmPhysical';
import { currentDlmmSwapExecution, currentDlmmSwapInput, currentDlmmSwapPayout, verifyCurrentDlmmSwapState, type CurrentDlmmSwapRequest } from './currentDlmmSwapProof';

/** One pool's part of a route, as its SWE3 log and committed state record it. */
export type CurrentDlmmRouteHop={pool:string;side:0|1;poolTransactionHash:string;status:'executed'|'refunded'|'owed';reason:number;amountInRaw:string;amountOutRaw:string;grossFeeT3Raw:string;protocolFeeT3Raw:string};
/** A two-pool route through the release SwapCoordinator: X→T3 in the first pool,
 * T3→Y in the second. The stage says where the owner's value ended: delivered (Y),
 * first-refunded (X returned), second-refunded (the first hop executed and the
 * second pool returned its T3, so the owner holds T3 instead of Y) or
 * coordinator-refunded (the first hop executed and SwapCoordinator refused the
 * second hop and returned the T3 itself; the second pool never ran). */
export type CurrentDlmmRoute={coordinator:string;pool2:string;outputRoot:string;minIntermediateRaw:string;minOutRaw:string;stage:'pending'|'delivered'|'first-refunded'|'second-refunded'|'coordinator-refunded';hops:CurrentDlmmRouteHop[];coordinatorRefusal?:CurrentDlmmCoordinatorRefusal};
/** SwapCoordinator refused the second hop and returned the first hop's T3 (RTE3 reason MALFORMED 1, DEADLINE 4,
 * ADDRESS 5, VALUE 6 or PAYLOAD_SIZE 11); plain: the refund carried no SwapResult receipt and no forward value (REFUND_PLAIN). */
export type CurrentDlmmCoordinatorRefusal={reason:CoordinatorRefusalReason;plain:boolean;amountRaw:string;coordinatorTransactionHash:string};
/** Every reason route_credit (contracts/dex/swap_coordinator.tolk) refunds with. MALFORMED: the continuation or its inner
 * SWP3 did not parse, so the RTE3 names no pool and a REFUND forwards nothing. The others name the second pool and a
 * REFUND forwards the inner request's refundFwdGram. Every other branch keeps the T3 at the coordinator (no RTE3). */
type CoordinatorRefusalReason=1|4|5|6|11;
const COORDINATOR_REFUSALS:ReadonlySet<number>=new Set<CoordinatorRefusalReason>([1,4,5,6,11]);
export type CurrentDlmmRouteProof={status:'delivered'|'refunded'|'pending'|'unavailable';route:CurrentDlmmRoute|null;poolTransactionHash?:string;outputCreditHash?:string;grossFeeT3Raw:string;protocolFeeT3Raw:string;pendingOutRaw:string;pendingOutRoot:string|null};
const maybe=<T>(f:()=>T)=>{try{return f();}catch{return null;}};
const one=<T>(a:T[])=>a.length===1?a[0]:null;
function need(v:unknown,why:string):asserts v{if(!v)throw Error(`Current DLMM route: ${why}`);}
function input(t:CurrentT3Transaction,from:string){const m=t.tx.inMessage;need(m?.info.type==='internal'&&!m.info.bounced&&m.info.src.toRawString()===from,'input');return m;}
function either(s:ReturnType<Cell['beginParse']>){if(s.loadBit()){const c=s.loadRef();s.endParse();return c;}return beginCell().storeSlice(s).endCell();}
const ROUTE_EVENT=0x52544533;

/** A swap request whose SWP3 recipient is the release SwapCoordinator is the
 * first hop of a coordinator route. Returns null for every other request. */
export function currentDlmmRouteRequest(body:Cell,b:CurrentDlmmProofBinding){
 const coordinator=b.release.contracts.SwapCoordinator?.address,outer=maybe(()=>decodeSwap(decodeSpotTokenTransfer(body).payload));
 return coordinator&&outer&&outer.recipient.toRawString()===coordinator?{coordinator}:null;
}
function hop(pool:CurrentT3Transaction,event:SwapEvent,side:0|1):CurrentDlmmRouteHop{
 return{pool:pool.account,side,poolTransactionHash:pool.hash,status:event.status===SwapStatus.EXECUTED?'executed':event.status===SwapStatus.INPUT_OWED?'owed':'refunded',reason:event.reason,amountInRaw:String(event.amountIn),amountOutRaw:String(event.amountOut),grossFeeT3Raw:String(event.grossFeeT3),protocolFeeT3Raw:String(event.protocolFeeT3)};
}
type CoordinatorCredit={credit:CurrentT3Transaction;transfer:ReturnType<typeof decodeSpotTokenTransfer>};
type RouteEvent={query:bigint;status:number;reason:number;amount:bigint;pool:string|null;beneficiary:string};
/** The coordinator's one transaction that accepted the first hop's T3 notification
 * (from its canonical wallet, for the first pool's payout and payload) under its
 * code pin, with the single RTE3 it logged. */
function coordinatorAcceptance(txs:CurrentT3Transaction[],paid:CoordinatorCredit,first:string,wallet:CurrentDlmmWallet,codeHash:string){
 const {transfer}=paid,coordinator=wallet.owner;
 return one(txs.filter(t=>t.account===coordinator&&t.succeeded&&verifySpotMessageLink(paid.credit,t)).flatMap(t=>{const event=maybe(()=>{
  const s=input(t,wallet.address).body.beginParse();need(s.loadUint(32)===0x7362d09c&&s.loadUintBig(64)===transfer.query&&s.loadCoins()===transfer.amount&&s.loadAddress().toRawString()===first&&either(s).equals(transfer.payload),'coordinator notification');
  for(const state of [t.before,t.after])currentT3ActiveState(state,codeHash);
  const logs=t.tx.outMessages.values().filter(m=>m.info.type==='external-out'&&m.body.bits.length>=32&&m.body.beginParse().preloadUint(32)===ROUTE_EVENT).map(m=>{const e=m.body.beginParse();e.loadUint(32);const v:RouteEvent={query:e.loadUintBig(64),status:e.loadUint(8),reason:e.loadUint(8),amount:e.loadCoins(),pool:e.loadMaybeAddress()?.toRawString()??null,beneficiary:e.loadAddress().toRawString()};e.endParse();return v;});
  need(logs.length===1&&logs[0].query===transfer.query&&logs[0].amount===transfer.amount,'one RTE3 for this credit');return logs[0];});return event?[{accepted:t,event}]:[];}));
}
/** The coordinator accepted the first hop's T3 and its RCT3 continuation, logged
 * one executed RTE3 for the second pool and the owner, and sent exactly that T3 to
 * the second pool with the inner SWP3, the owner as the excess recipient. */
function coordinatorForward(txs:CurrentT3Transaction[],paid:CoordinatorCredit,first:string,second:SpotProofBinding,owner:string,inner:Cell,wallet:CurrentDlmmWallet,codeHash:string){
 const {transfer}=paid,coordinator=wallet.owner,pool2=second.identity.pool,found=coordinatorAcceptance(txs,paid,first,wallet,codeHash);
 if(!found||found.event.status!==SwapStatus.EXECUTED||found.event.reason!==0||found.event.pool!==pool2||found.event.beneficiary!==owner)return null;
 const {accepted}=found;
 const sent=one(txs.filter(t=>t.account===wallet.address&&t.succeeded&&verifySpotMessageLink(accepted,t)).flatMap(debit=>{const r=maybe(()=>{const r=decodeSpotTokenTransfer(input(debit,coordinator).body);need(r.query===transfer.query&&r.amount===transfer.amount&&r.owner===pool2&&r.response===owner&&!r.custom&&r.forwardValue>0n&&r.payload.equals(inner),'coordinator transfer');return r;});return r?[{debit,transfer:r}]:[];}));
 if(!sent)return null;
 const credit=one(txs.filter(t=>maybe(()=>{verifySpotTokenDelivery(sent.debit,t,sent.transfer,wallet,second.wallets.poolPay,second);return true;})===true));
 return credit?{accepted,debit:sent.debit,credit,transfer:sent.transfer}:null;
}
/** SwapCoordinator refused the second hop: its one RTE3 for this credit says REFUND or
 * REFUND_PLAIN with a refusal reason, names the second pool (no pool for MALFORMED) and the
 * owner, and in the same transaction its canonical T3 wallet is told to send exactly
 * the first hop's T3 back to the owner (the owner also receiving the excess). REFUND
 * carries the request's refund forward value (none for MALFORMED) and a SwapResult receipt
 * (origin the owner, status REFUND, the reason, amountIn the T3, amountOut 0, no user
 * payload); REFUND_PLAIN carries neither. The owner's T3 wallet must credit that transfer. */
export function currentDlmmCoordinatorRefund(txs:CurrentT3Transaction[],paid:CoordinatorCredit,first:string,pool2:string,owner:string,refundFwdGram:bigint,wallet:CurrentDlmmWallet,codeHash:string,to:CurrentDlmmWallet,b:Pick<SpotProofBinding,'identity'>){
 const {transfer}=paid,coordinator=wallet.owner,found=coordinatorAcceptance(txs,paid,first,wallet,codeHash);
 if(!found)return null;const {accepted,event}=found,plain=event.status===SwapStatus.REFUND_PLAIN,malformed=event.reason===1;
 if(event.status!==SwapStatus.REFUND&&!plain||!COORDINATOR_REFUSALS.has(event.reason)||event.pool!==(malformed?null:pool2)||event.beneficiary!==owner)return null;
 const sent=one(txs.filter(t=>t.account===wallet.address&&t.succeeded&&verifySpotMessageLink(accepted,t)).flatMap(debit=>{const r=maybe(()=>{
  const r=decodeSpotTokenTransfer(input(debit,coordinator).body);need(r.query===transfer.query&&r.amount===transfer.amount&&r.owner===owner&&r.response===owner&&!r.custom,'coordinator refund transfer');
  if(plain)need(r.forwardValue===0n&&r.payload.bits.length===0&&r.payload.refs.length===0,'plain coordinator refund');
  else{const receipt=decodeSwapResult(r.payload);need(r.forwardValue===(malformed?0n:refundFwdGram)&&receipt&&receipt.queryId===transfer.query&&receipt.origin.toRawString()===owner&&receipt.status===SwapStatus.REFUND&&receipt.reason===event.reason&&receipt.amountIn===transfer.amount&&receipt.amountOut===0n&&!receipt.user,'coordinator SwapResult receipt');}
  return r;});return r?[{debit,transfer:r}]:[];}));
 if(!sent)return null;
 const credit=one(txs.filter(t=>maybe(()=>{verifySpotTokenDelivery(sent.debit,t,sent.transfer,wallet,to,b);return true;})===true));
 return credit?{accepted,debit:sent.debit,credit,transfer:sent.transfer,refusal:{reason:event.reason as CoordinatorRefusalReason,plain,amountRaw:String(transfer.amount),coordinatorTransactionHash:accepted.hash} satisfies CurrentDlmmCoordinatorRefusal}:null;
}
/** The web's coordinator route, proved hop by hop from the owner's original
 * dispatch: each pool's notification, SWE3 log and committed reserves, the
 * coordinator's continuation, and the physical credit of whatever the owner got
 * back. A coordinator-level refund (any refusal reason of the coordinator) is proved
 * from the coordinator's refusal to the owner's T3 credit. */
export function inspectCurrentDlmmRoute(p:CurrentDlmmSwapRequest,b:CurrentDlmmProofBinding,evidence:readonly CurrentT3TransactionEvidence[]):CurrentDlmmRouteProof{
 try{
  const txs=evidence.map(verifyCurrentT3Transaction),body=Cell.fromBase64(p.bodyBoc),request=decodeSpotTokenTransfer(body),outer=decodeSwap(request.payload),cont=outer?.fwdPayload?decodeRouteCont(outer.fwdPayload):null,inner=cont?decodeSwap(cont.swap):null;
  const pin=b.release.contracts.SwapCoordinator,wallet=b.routeWallet,owner=Address.parse(p.owner);need(outer&&cont&&inner&&pin&&wallet,'route request');
  const pool2=cont.pool.toRawString(),first=currentDlmmPoolBinding(b,p.pool,p.owner,1),second=currentDlmmPoolBinding(b,pool2,p.owner,0),t3=first.identity.t3.root;
  need(txs.length<=512&&new Set(txs.map(t=>t.hash)).size===txs.length&&p.side===1&&pool2!==p.pool&&p.sourceWallet===first.wallets.pay.address&&body.hash().toString('hex')===p.bodyHash&&outer.recipient.toRawString()===pin.address&&wallet.owner===pin.address&&wallet.root===t3&&wallet.codeHash===first.identity.t3.walletCodeHash,'binding');
  need(String(request.query)===p.queryId&&String(request.amount)===p.amountRaw&&request.owner===p.pool&&request.response===p.owner&&!request.custom&&request.forwardValue>0n&&outer.refundTo.equals(owner)&&!outer.notifyOrigin&&outer.fwdGram>0n&&outer.refundFwdGram===0n&&inner.recipient.equals(owner)&&inner.refundTo.equals(owner)&&!inner.notifyOrigin&&inner.fwdGram===0n&&inner.refundFwdGram===0n&&!inner.fwdPayload,'reviewed route terms');
  const route:CurrentDlmmRoute={coordinator:pin.address,pool2,outputRoot:second.identity.x.root,minIntermediateRaw:String(outer.minOut),minOutRaw:String(inner.minOut),stage:'pending',hops:[]};
  const fees=()=>({grossFeeT3Raw:String(route.hops.reduce((n,h)=>n+BigInt(h.grossFeeT3Raw),0n)),protocolFeeT3Raw:String(route.hops.reduce((n,h)=>n+BigInt(h.protocolFeeT3Raw),0n))});
  const result=(status:CurrentDlmmRouteProof['status'],root:string|null=null,amount=0n):CurrentDlmmRouteProof=>({status,route,...(route.hops[0]?{poolTransactionHash:route.hops[0].poolTransactionHash}:{}),...fees(),pendingOutRaw:String(amount),pendingOutRoot:root});
  const paid=currentDlmmSwapInput(p,first,txs,body,request);if(!paid?.credit)return result('pending');
  // Hop 1: X→T3 in the first pool, paid by the owner.
  const one1=currentDlmmSwapExecution(txs,paid.credit,request,p.owner,1,first);if(!one1)return result('pending');
  const refund1=verifyCurrentDlmmSwapState(one1.pool,one1.event,1,request.amount,outer.minOut,first);route.hops.push(hop(one1.pool,one1.event,1));
  if(one1.event.status===SwapStatus.INPUT_OWED)return result('pending',first.identity.x.root,request.amount);
  if(refund1){
   const back=currentDlmmSwapPayout(txs,one1.pool,one1.event,outer,p.owner,request.amount,first.wallets.poolPay,first.wallets.pay,first);
   if(!back)return result('pending',first.identity.x.root,request.amount);route.stage='first-refunded';return{...result('refunded'),outputCreditHash:back.credit.hash};
  }
  const intermediate=one1.event.amountOut;
  const toCoordinator=currentDlmmSwapPayout(txs,one1.pool,one1.event,outer,p.owner,request.amount,first.wallets.poolReceive,wallet,first);if(!toCoordinator)return result('pending',t3,intermediate);
  const forwarded=coordinatorForward(txs,toCoordinator,p.pool,second,p.owner,cont.swap,wallet,pin.codeHash);
  if(!forwarded){
   const refused=currentDlmmCoordinatorRefund(txs,toCoordinator,p.pool,pool2,p.owner,inner.refundFwdGram,wallet,pin.codeHash,first.wallets.receive,first);if(!refused)return result('pending',t3,intermediate);
   route.stage='coordinator-refunded';route.coordinatorRefusal=refused.refusal;return{...result('refunded'),outputCreditHash:refused.credit.hash};
  }
  // Hop 2: T3→Y in the second pool, paid by the coordinator.
  const two=currentDlmmSwapExecution(txs,forwarded.credit,forwarded.transfer,pin.address,0,second);if(!two)return result('pending',t3,intermediate);
  const refund2=verifyCurrentDlmmSwapState(two.pool,two.event,0,intermediate,inner.minOut,second);route.hops.push(hop(two.pool,two.event,0));
  if(two.event.status===SwapStatus.INPUT_OWED)return result('pending',t3,intermediate);
  const out=currentDlmmSwapPayout(txs,two.pool,two.event,inner,pin.address,intermediate,refund2?second.wallets.poolPay:second.wallets.poolReceive,refund2?second.wallets.pay:second.wallets.receive,second);
  if(!out)return refund2?result('pending',t3,intermediate):result('pending',second.identity.x.root,two.event.amountOut);
  route.stage=refund2?'second-refunded':'delivered';return{...result(refund2?'refunded':'delivered'),outputCreditHash:out.credit.hash};
 }catch{return{status:'unavailable',route:null,grossFeeT3Raw:'0',protocolFeeT3Raw:'0',pendingOutRaw:'0',pendingOutRoot:null};}
}

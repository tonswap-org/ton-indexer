import { Address, beginCell, Cell } from '@ton/core';
import { decodeSwap, decodeSwapEvent, decodeSwapResult, readCurrentDlmmPool, SwapStatus, type Swap, type SwapEvent } from './currentDlmmState';
import { currentT3ActiveState, decodeSpotTokenTransfer, verifyCurrentT3Transaction, verifySpotMessageLink, verifySpotPoolBoundary, verifySpotTokenDelivery, type CurrentDlmmWallet, type CurrentT3Transaction, type CurrentT3TransactionEvidence, type SpotProofBinding } from './currentDlmmPhysical';
export type CurrentDlmmSwapRequest={kind:'swap';owner:string;pool:string;side:0|1;queryId:string;amountRaw:string;sourceWallet:string;bodyBoc:string;bodyHash:string;valueNano:string;createdAt:number;dispatch:{lt:string;hash:string;valueNano:string}};
export type CurrentDlmmSwapProof={status:'delivered'|'refunded'|'pending'|'unavailable';poolTransactionHash?:string;inputDebitHash?:string;inputCreditHash?:string;outputDebitHash?:string;outputCreditHash?:string;amountOutRaw?:string;grossFeeT3Raw?:string;protocolFeeT3Raw?:string;pendingOutRaw?:string};
const maybe=<T>(f:()=>T)=>{try{return f();}catch{return null;}};
const one=<T>(a:T[])=>a.length===1?a[0]:null;
function need(v:unknown,why:string):asserts v{if(!v)throw Error(`Current DLMM swap: ${why}`);}
function input(t:CurrentT3Transaction,from:string){const m=t.tx.inMessage;need(m?.info.type==='internal'&&!m.info.bounced&&m.info.src.toRawString()===from,'input');return m;}
function either(s:ReturnType<Cell['beginParse']>){if(s.loadBit()){const c=s.loadRef();s.endParse();return c;}return beginCell().storeSlice(s).endCell();}
type Transfer=ReturnType<typeof decodeSpotTokenTransfer>;
/** The pool transaction that accepted one credited transfer: the notification
 * its wallet sent for exactly that transfer and the pool's single SWE3 log of it. */
export function currentDlmmSwapExecution(txs:CurrentT3Transaction[],credit:CurrentT3Transaction,transfer:Transfer,payer:string,side:0|1,b:SpotProofBinding){
 const pool=one(txs.filter(t=>t.account===b.identity.pool&&t.succeeded&&verifySpotMessageLink(credit,t)&&maybe(()=>{const s=input(t,credit.account).body.beginParse();need(s.loadUint(32)===0x7362d09c&&s.loadUintBig(64)===transfer.query&&s.loadCoins()===transfer.amount&&s.loadAddress().toRawString()===payer&&either(s).equals(transfer.payload),'notification');verifySpotPoolBoundary(t,b);return true;})===true));if(!pool)return null;
 const event=one(pool.tx.outMessages.values().flatMap(m=>{const e=m.info.type==='external-out'?decodeSwapEvent(m.body):null;return e&&e.queryId===transfer.query&&e.origin.toRawString()===payer&&e.inSide===side&&e.amountIn===transfer.amount?[e]:[];}));
 return event?{pool,event}:null;
}
/** Committed pool state agrees with the logged outcome: an execution moves the
 * reserves by exactly the input, the output and the protocol fee; a refund moves
 * nothing. Returns whether the pool refunded. */
export function verifyCurrentDlmmSwapState(pool:CurrentT3Transaction,event:SwapEvent,side:0|1,amount:bigint,minOut:bigint,b:SpotProofBinding){
 const before=readCurrentDlmmPool(currentT3ActiveState(pool.before,b.identity.release.templates.DlmmPool).data,b.identity.pool,!!b.identity.release.templates.JettonOwedAccount),after=readCurrentDlmmPool(currentT3ActiveState(pool.after,b.identity.release.templates.DlmmPool).data,b.identity.pool,!!b.identity.release.templates.JettonOwedAccount),refund=event.status!==SwapStatus.EXECUTED;
 if(!refund){need(event.reason===0&&event.amountOut>=minOut&&event.grossFeeT3>=event.protocolFeeT3&&after.protocolFeesT3-before.protocolFeesT3===event.protocolFeeT3,'fees');need(after.reserveT-before.reserveT===(side===0?amount-event.protocolFeeT3:-event.amountOut-event.protocolFeeT3)&&after.reserveX-before.reserveX===(side===0?-event.amountOut:amount),'reserve conservation');}
 else need(event.reason!==0&&event.amountOut===0n&&after.reserveT===before.reserveT&&after.reserveX===before.reserveX&&after.protocolFeesT3===before.protocolFeesT3,'atomic refund');
 return refund;
}
/** The pool's single payout of a logged outcome, from its own wallet to the
 * wallet the request named: the recipient for an execution, refundTo for a
 * refund, with refundTo as the TEP-74 response, the request's forward amount and
 * the exact SWR3 receipt (an execution carries the request's forward payload). */
export function currentDlmmSwapPayout(txs:CurrentT3Transaction[],pool:CurrentT3Transaction,event:SwapEvent,swap:Swap,payer:string,amountIn:bigint,from:CurrentDlmmWallet,to:CurrentDlmmWallet,b:SpotProofBinding){
 const refund=event.status!==SwapStatus.EXECUTED,amount=refund?amountIn:event.amountOut,recipient=(refund?swap.refundTo:swap.recipient).toRawString(),forward=refund?swap.refundFwdGram:swap.fwdGram,user=refund?null:swap.fwdPayload;
 const candidates=txs.filter(t=>t.account===from.address&&t.succeeded&&verifySpotMessageLink(pool,t)).flatMap(debit=>{const transfer=maybe(()=>{const r=decodeSpotTokenTransfer(input(debit,b.identity.pool).body);need(r.query===event.queryId&&r.amount===amount&&r.owner===recipient&&r.response===swap.refundTo.toRawString()&&!r.custom&&r.forwardValue===forward,'payout terms');if(event.status===SwapStatus.REFUND_PLAIN)need(r.payload.bits.length===0&&r.payload.refs.length===0,'plain refund');else{const outcome=decodeSwapResult(r.payload);need(outcome&&outcome.queryId===event.queryId&&outcome.origin.toRawString()===payer&&outcome.status===(refund?1:0)&&outcome.reason===event.reason&&outcome.amountIn===amountIn&&outcome.amountOut===event.amountOut&&(user?!!outcome.user&&outcome.user.equals(user):!outcome.user),'SWR3 receipt');}return r;});return transfer?[{debit,transfer}]:[];});
 return one(candidates.flatMap(({debit,transfer})=>txs.filter(t=>maybe(()=>{verifySpotTokenDelivery(debit,t,transfer,from,to,b);return true;})===true).map(credit=>({debit,credit,transfer}))));
}
/** The owner's original dispatch, its wallet's debit and the pool wallet's credit. */
export function currentDlmmSwapInput(p:CurrentDlmmSwapRequest,b:SpotProofBinding,txs:CurrentT3Transaction[],body:Cell,request:Transfer){
 const origin=one(txs.filter(t=>t.account===p.owner&&t.hash===p.dispatch.hash&&String(t.tx.lt)===p.dispatch.lt&&t.succeeded));if(!origin)return null;
 const source=one(txs.filter(t=>t.account===p.sourceWallet&&t.succeeded&&verifySpotMessageLink(origin,t)&&maybe(()=>{const m=input(t,p.owner);return m.body.equals(body)&&m.info.type==='internal'&&String(m.info.value.coins)===p.valueNano;})===true));if(!source)return null;
 return{origin,source,credit:one(txs.filter(t=>maybe(()=>{verifySpotTokenDelivery(source,t,request,b.wallets.pay,b.wallets.poolPay,b);return true;})===true))};
}
/** Fresh SWP3 execution with original owner dispatch, committed reserves and
 * independently linked physical wallets. Fee components are allocations of
 * the input/reserves; they never create another user cash payment. */
export function inspectCurrentDlmmSwap(p:CurrentDlmmSwapRequest,b:SpotProofBinding,evidence:readonly CurrentT3TransactionEvidence[]):CurrentDlmmSwapProof{try{
 const txs=evidence.map(verifyCurrentT3Transaction),w=b.wallets,body=Cell.fromBase64(p.bodyBoc);
 need(txs.length<=256&&new Set(txs.map(t=>t.hash)).size===txs.length&&p.pool===b.identity.pool&&p.side===b.identity.inSide&&p.sourceWallet===w.pay.address&&body.hash().toString('hex')===p.bodyHash,'binding');
 const request=decodeSpotTokenTransfer(body),swap=decodeSwap(request.payload);need(swap&&String(request.query)===p.queryId&&String(request.amount)===p.amountRaw&&request.owner===p.pool&&request.response===p.owner&&!request.custom&&request.forwardValue>0n&&swap.recipient.equals(Address.parse(p.owner))&&swap.refundTo.equals(Address.parse(p.owner))&&!swap.notifyOrigin&&swap.fwdGram===0n&&swap.refundFwdGram===0n&&!swap.fwdPayload,'reviewed direct terms');
 const paid=currentDlmmSwapInput(p,b,txs,body,request);if(!paid?.credit)return{status:'pending'};
 const base={inputDebitHash:paid.source.hash,inputCreditHash:paid.credit.hash};
 const executed=currentDlmmSwapExecution(txs,paid.credit,request,p.owner,p.side,b);if(!executed)return{status:'pending',...base};
 const {pool,event}=executed,refund=verifyCurrentDlmmSwapState(pool,event,p.side,request.amount,swap.minOut,b);
 const state={...base,poolTransactionHash:pool.hash,amountOutRaw:String(event.amountOut),grossFeeT3Raw:String(event.grossFeeT3),protocolFeeT3Raw:String(event.protocolFeeT3)},amount=refund?request.amount:event.amountOut;
 if(event.status===SwapStatus.INPUT_OWED)return{status:'pending',...state,pendingOutRaw:String(amount)};
 const payment=currentDlmmSwapPayout(txs,pool,event,swap,p.owner,request.amount,refund?w.poolPay:w.poolReceive,refund?w.pay:w.receive,b);
 return payment?{status:refund?'refunded':'delivered',...state,outputDebitHash:payment.debit.hash,outputCreditHash:payment.credit.hash,pendingOutRaw:'0'}:{status:'pending',...state,pendingOutRaw:String(amount)};
}catch{return{status:'unavailable'};}}

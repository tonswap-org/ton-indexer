import { orderCreationKey, readOrderInit } from '../orders/factoryQueue';
import { orderShard } from '../orders/evidence';
import { currentOrderWalletAbsent } from './currentDlmmOrderAbsence';
import { recoverCurrentOrderInput } from './currentDlmmOrderRecovery';
import { Address, beginCell, Cell, contractAddress } from '@ton/core';
import { decodeOrderFactoryData, decodeOrderState, orderInitialData, orderTermsToCell, parseOrderTerms, validateOrderTerms, type OrderTerms } from '../orders/state';
import { decodeSwap, decodeSwapEvent, decodeSwapOutcome, decodeSwapResult, readCurrentDlmmPool } from './currentDlmmState';
import { currentDlmmPoolBinding, currentT3ActiveState, decodeSpotTokenTransfer, readSpotWalletBalance, verifyCurrentT3Transaction, verifySpotMessageLink, verifySpotPoolBoundary, verifySpotTokenDelivery, type CurrentDlmmProofBinding, type CurrentDlmmWallet, type CurrentT3Transaction as Tx, type CurrentT3TransactionEvidence, type SpotProofBinding } from './currentDlmmPhysical';
import type { CurrentDlmmCashLeg, CurrentDlmmEconomics } from './currentDlmmEconomics';
export type CurrentDlmmOrderCreation={order:string;owner:string;pool:string;nonce:string;queryId:string;terms:OrderTerms;termsCell:Cell;bodyHash:string;dispatch:{lt:string;hash:string};factoryHash:string;childHash:string};
export type CurrentDlmmOrderOperation={request:{kind:'order';owner:string;pool:string;queryId:string;bodyHash:string;dispatch:{lt:string;hash:string}};economics:CurrentDlmmEconomics};
const raw=(a:Address|null)=>a?.toRawString()??null;
const one=<T>(items:T[])=>items.length===1?items[0]:null;
const maybe=<T>(f:()=>T)=>{try{return f();}catch{return null;}};
function need(v:unknown,why:string):asserts v{if(!v)throw Error(`Current DLMM order: ${why}`);}
function input(t:Tx,from?:string){const m=t.tx.inMessage;need(m?.info.type==='internal'&&!m.info.bounced&&(!from||raw(m.info.src)===from),'original incoming');return m;}
function either(s:ReturnType<Cell['beginParse']>){if(s.loadBit()){const c=s.loadRef();s.endParse();return c;}return beginCell().storeSlice(s).endCell();}
const empty=(c:Cell)=>!c.isExotic&&!c.bits.length&&!c.refs.length;
function orderState(t:Tx,c:CurrentDlmmOrderCreation,b:CurrentDlmmProofBinding,after=true){const a=currentT3ActiveState(after?t.after:t.before,b.release.templates.SpotOrder);need(a.splitDepth===null,'order layout');const s=decodeOrderState(a.data);need(raw(s.factory)===b.release.contracts.SpotOrderFactory!.address&&raw(s.owner)===c.owner&&String(s.nonce)===c.nonce,'order identity');return s;}
function rows(evidence:readonly CurrentT3TransactionEvidence[]){need(evidence.length<=10000,'original bound');const txs=evidence.map(verifyCurrentT3Transaction).sort((a,b)=>a.tx.lt<b.tx.lt?-1:a.tx.lt>b.tx.lt?1:a.hash.localeCompare(b.hash));need(new Set(txs.map(t=>t.hash)).size===txs.length,'duplicate originals');return txs;}
/** Original owner dispatch, immutable factory and exact canonical child genesis.
 * The returned terms authorize discovery only, never cash or filled status. */
export function readCurrentDlmmOrderCreations(owner:string,b:CurrentDlmmProofBinding,evidence:readonly CurrentT3TransactionEvidence[]):CurrentDlmmOrderCreation[]{
 const txs=rows(evidence),pin=b.release.contracts.SpotOrderFactory;if(!pin)return[];const result:CurrentDlmmOrderCreation[]=[];
 for(const origin of txs.filter(t=>t.account===owner&&t.succeeded))for(const out of origin.tx.outMessages.values()){
  const found=maybe(()=>{need(out.info.type==='internal'&&raw(out.info.dest)===pin.address&&!out.info.bounced,'factory request');const q=out.body.beginParse();need(q.loadUint(32)===0x4f435254,'OCRT');const query=q.loadUintBig(64),nonce=q.loadUintBig(64),reviewed=q.loadRef();q.endParse();const original=parseOrderTerms(reviewed);
   const factory=one(txs.filter(t=>t.account===pin.address&&t.succeeded&&verifySpotMessageLink(origin,t)));need(factory,'original factory');validateOrderTerms(original,Address.parse(owner),factory.tx.now);
   const a=currentT3ActiveState(factory.before,pin.codeHash),z=currentT3ActiveState(factory.after,pin.codeHash);need(a.splitDepth===null&&z.splitDepth===null,'factory layout');const {code,relay}=decodeOrderFactoryData(a.data);need(raw(relay)===b.release.contracts.FeeRouter?.address,'factory relay');need(!code.isExotic&&code.hash().toString('hex')===b.release.templates.SpotOrder,'order template');
   const initial=orderInitialData(Address.parse(pin.address),Address.parse(owner),nonce),order=contractAddress(0,{code,data:initial}).toRawString(),termsCell=orderTermsToCell({...original,startAt:Math.max(original.startAt,factory.tx.now)}),terms=parseOrderTerms(termsCell),pool=raw(terms.pool)!;
   const p=b.pools.find(p=>p.pool===pool),pay=p?.[terms.sellIndex===0?'t3':'x'];need(p&&pay&&pay.root===raw(terms.inputMaster)&&raw(terms.recipient)===owner,'installed terms');
   const child=one(txs.filter(t=>t.account===order&&t.succeeded&&verifySpotMessageLink(factory,t)));need(child,'original child');const m=input(child,pin.address),init=m.init;need(init?.code?.equals(code)&&init.data?.equals(initial)&&init.splitDepth==null&&init.special==null&&!init.libraries?.size,'canonical StateInit');const auto=raw(terms.executor)===pin.address,key=orderCreationKey(a.data,z.data,auto,terms.startAt,Address.parse(order));readOrderInit(m.body.beginParse(),query,key,termsCell);need(child.tx.prevTransactionLt===0n&&(!child.before.account||child.before.account.storage.state.type==='uninit'),'child genesis');
   const c:CurrentDlmmOrderCreation={order,owner,pool,nonce:String(nonce),queryId:String(query),terms,termsCell,bodyHash:out.body.hash().toString('hex'),dispatch:{lt:String(origin.tx.lt),hash:origin.hash},factoryHash:factory.hash,childHash:child.hash};const state=orderState(child,c,b);need(state.state===1&&state.closeReason===0&&state.execId===0&&state.executedSlices===0&&!state.inputWallet&&!state.keeper&&!state.prevKeeper&&state.queuedKey===key&&state.misses===0&&state.cancelRequested===(auto&&key===0n)&&!state.refundSeen&&state.refundKind===0&&state.refusal===0&&state.termsCell?.equals(termsCell),'initialized child');return c;
  });if(found)result.push(found);
 }
 return result;
}
function history(account:string,txs:Tx[]){const h=txs.filter(t=>t.account===account);need(h.length&&h[0].tx.prevTransactionLt===0n,'complete genesis history');for(let i=1;i<h.length;i++)need(h[i].tx.prevTransactionLt===h[i-1].tx.lt&&h[i].tx.prevTransactionHash===BigInt('0x'+h[i-1].hash)&&h[i].tx.stateUpdate.oldHash.equals(h[i-1].tx.stateUpdate.newHash),'complete history boundary');return h;}
/** Custody funding, executed input, physical outputs/refunds and fee allocation
 * are separate amounts. A CLOSED state or pool receipt alone never pays cash. */
export function decodeCurrentDlmmOrders(owner:string,b:CurrentDlmmProofBinding,evidence:readonly CurrentT3TransactionEvidence[]):CurrentDlmmOrderOperation[]{
 const txs=rows(evidence);
 return readCurrentDlmmOrderCreations(owner,b,evidence).map(c=>{
  const p=b.pools.find(p=>p.pool===c.pool)!;
  const e:CurrentDlmmEconomics={kind:'order',outcome:'unresolved',pool:c.pool,t3Root:p.t3.root,owner,queryId:c.queryId,requestBodyHash:c.bodyHash,dispatch:c.dispatch,side:c.terms.sellIndex,paidInRaw:'0',paidOutT3Raw:'0',paidOutXRaw:'0',pendingOutT3Raw:'0',pendingOutXRaw:'0',grossFeeT3Raw:'0',protocolFeeT3Raw:'0',lpFeeT3Raw:'0',farmId:null,shares:[],cash:[],evidenceHashes:[c.dispatch.hash,c.factoryHash,c.childHash],aggregateOwed:false,order:{address:c.order,nonce:c.nonce,fundedInRaw:'0',consumedInRaw:'0',refundedInRaw:'0',receivedOutRaw:'0',executedSlices:0,closeReason:0}};
  try{
   const pb=currentDlmmPoolBinding(b,c.pool,owner,c.terms.sellIndex),pay=p[c.terms.sellIndex===0?'t3':'x'];
   const orderWallet=one(p.wallets.filter(w=>w.owner===c.order&&w.root===pay.root&&w.codeHash===pay.walletCodeHash));need(orderWallet,'canonical current order input wallet');
   const orderHistory=history(c.order,txs),last=orderState(orderHistory.at(-1)!,c,b);
   const absent=(b.orderWalletAbsences??[]).filter(a=>currentOrderWalletAbsent(a,orderWallet.address));
   const walletHistory=absent.length===1?txs.filter(t=>t.account===orderWallet.address):history(orderWallet.address,txs);
   for(const t of orderHistory){const state=orderState(t,c,b);need(state.termsCell?.equals(c.termsCell),'immutable terms');if(t.before.account?.storage.state.type==='active')need(orderState(t,c,b,false).termsCell?.equals(c.termsCell),'immutable prior terms');e.evidenceHashes.push(t.hash);}
   need(raw(last.inputWallet)===orderWallet.address,'TEP89 input wallet');e.order!.closeReason=last.closeReason;
   if(absent.length===1){
    need(last.state===3&&[2,3].includes(last.closeReason)&&last.executedSlices===0&&last.execId===0&&orderHistory.every(t=>t.tx.now<=absent[0].boundary.utime),'unfunded closed order');
    if(absent[0].state.shardAccountBoc){
     const complete=history(orderWallet.address,txs),current=orderShard(absent[0].state.shardAccountBoc,orderWallet.address).shard,latest=complete.at(-1)!;
     need(current.lastTransactionLt===latest.tx.lt&&current.lastTransactionHash===BigInt('0x'+latest.hash)&&!current.account,'complete empty current wallet boundary');
    }else need(walletHistory.length===0,'dictionary absence cannot erase wallet history');
    need(walletHistory.every(t=>!t.succeeded&&(!t.before.account||t.before.account.storage.state.type==='uninit')&&(!t.after.account||t.after.account.storage.state.type==='uninit')),'absence cannot erase funded wallet history');
    const closed=one(orderHistory.filter(t=>t.succeeded&&t.before.account?.storage.state.type==='active'&&orderState(t,c,b,false).state!==3&&orderState(t,c,b).state===3));need(closed,'unique unfunded close');
    const close=input(closed),q=close.body.beginParse(),op=q.loadUint(32);q.loadUintBig(64);
    need(close.info.type==='internal','internal close command');
    const factory=b.release.contracts.SpotOrderFactory!.address;
    if(op===0x4f504f4b){
     need(last.closeReason===3&&raw(c.terms.executor)===factory
      &&raw(close.info.src)===factory&&closed.tx.now>=c.terms.expiresAt,'automated expiry authority');
     const key=q.loadUintBig(64);q.loadCoins();q.loadAddress();
     const before=orderState(closed,c,b,false);
     need(before.queuedKey!==null&&before.queuedKey!==undefined&&before.queuedKey!==0n
      &&(before.queuedKey&0xffffffffn)===(key&0xffffffffn),'automated expiry row');
    }else{
     need(op===(last.closeReason===2?0x4f434e4c:0x4f434c53),'original close command');
     need(last.closeReason===2?raw(close.info.src)===owner:closed.tx.now>=c.terms.expiresAt,'close authority');
    }
    q.endParse();
    const closeSender=close.info.src.toRawString();
    const dispatch=one(txs.filter(t=>t.account===closeSender&&t.succeeded&&verifySpotMessageLink(t,closed)));need(dispatch,'original close dispatch');
    const withdrawal=one(closed.tx.outMessages.values().filter(m=>maybe(()=>{need(m.info.type==='internal'&&!m.info.bounced&&raw(m.info.dest)===orderWallet.address,'absent input withdrawal');const r=decodeSpotTokenTransfer(m.body);return r.query===0n&&r.amount===c.terms.amountIn&&r.owner===owner&&r.response===owner&&!r.custom&&r.forwardValue===0n&&empty(r.payload);})===true));need(withdrawal,'original unfunded withdrawal');
    const bouncedBody=beginCell().storeUint(0xffffffff,32).storeBits(withdrawal.body.bits.substring(0,Math.min(256,withdrawal.body.bits.length))).endCell();
    const bounce=one(orderHistory.filter(t=>t.tx.lt>closed.tx.lt&&t.succeeded&&t.tx.inMessage?.info.type==='internal'&&t.tx.inMessage.info.bounced&&raw(t.tx.inMessage.info.src)===orderWallet.address&&t.tx.inMessage.body.equals(bouncedBody)));need(bounce,'original unfunded withdrawal bounce');
    if(walletHistory.length)need(one(walletHistory.filter(t=>verifySpotMessageLink(closed,t)&&verifySpotMessageLink(t,bounce))),'original failed empty-wallet withdrawal');
    need(!txs.some(t=>t.account===pb.wallets.pay.address&&t.succeeded&&maybe(()=>decodeSpotTokenTransfer(input(t,owner).body).owner===c.order)===true),'absence cannot hide funding');
    e.evidenceHashes.push(dispatch.hash,bounce.hash,...walletHistory.map(t=>t.hash));need(new Set(e.evidenceHashes).size<=256,'bounded unfunded history');e.outcome='accepted';
    return{request:{kind:'order' as const,owner,pool:c.pool,queryId:c.queryId,bodyHash:c.bodyHash,dispatch:c.dispatch},economics:{...e,evidenceHashes:[...new Set(e.evidenceHashes)]}};
   }
   const expected=new Map<string,bigint>(),account=(t:Tx,delta:bigint)=>{need(!expected.has(t.hash),'reused financial boundary');expected.set(t.hash,delta);e.evidenceHashes.push(t.hash);};
   const deliver=(source:Tx,r:ReturnType<typeof decodeSpotTokenTransfer>,from:CurrentDlmmWallet,to:CurrentDlmmWallet)=>one(txs.filter(t=>t.account===to.address&&maybe(()=>{verifySpotTokenDelivery(source,t,r,from,to,pb);return true;})===true));
   const cash=(source:Tx,credit:Tx,from:CurrentDlmmWallet,to:CurrentDlmmWallet)=>{const direction=to.owner===owner?'in':'out',at=direction==='in'?credit:source,amount=direction==='in'?readSpotWalletBalance(credit.after,to,pb)-readSpotWalletBalance(credit.before,to,pb):readSpotWalletBalance(source.before,from,pb)-readSpotWalletBalance(source.after,from,pb);need(amount>0n,'physical cash amount');const leg:CurrentDlmmCashLeg={direction,root:from.root,amountRaw:String(amount),wallet:at.account,otherOwner:direction==='in'?from.owner:to.owner,ownerTransaction:at.hash,debitTransaction:source.hash,creditTransaction:credit.hash,originTransaction:source.hash};e.cash.push(leg);e.evidenceHashes.push(source.hash,credit.hash);if(direction==='out')e.paidInRaw=String(BigInt(e.paidInRaw)+amount);else {const key=from.root===e.t3Root?'paidOutT3Raw':'paidOutXRaw';e[key]=String(BigInt(e[key])+amount);}};
   // The canonical input wallet may receive the owner's funding before the
   // separate order contract initializes. Both original authorities are proved
   // independently; only each causal message edge requires increasing LT.
   const funding=one(txs.flatMap(t=>{const r=maybe(()=>{need(t.account===pb.wallets.pay.address&&t.succeeded,'funding source');const message=input(t,owner),r=decodeSpotTokenTransfer(message.body);
     const paidNotice=raw(c.terms.executor)===b.release.contracts.SpotOrderFactory?.address
       &&message.info.type==='internal'&&r.forwardValue<=message.info.value.coins;
     need(r.owner===c.order&&r.amount===c.terms.amountIn&&r.response===owner&&!r.custom&&(r.forwardValue===0n||paidNotice)&&empty(r.payload),'whole funding');const dispatch=one(txs.filter(a=>a.account===owner&&a.succeeded&&verifySpotMessageLink(a,t)));need(dispatch,'original funding owner dispatch');return{source:t,r,dispatch};});return r?[r]:[];}));need(funding,'funding');const funded=deliver(funding.source,funding.r,pb.wallets.pay,orderWallet);need(funded,'physical funding credit');account(funded,funding.r.amount);cash(funding.source,funded,pb.wallets.pay,orderWallet);e.evidenceHashes.push(funding.dispatch.hash);e.order!.fundedInRaw=String(funding.r.amount);
   let consumed=0n,received=0n,refunded=0n,filled=0,late=0,gross=0n,protocol=0n;
   const recovered=(source:Tx,r:ReturnType<typeof decodeSpotTokenTransfer>)=>{
    const found=recoverCurrentOrderInput(source,r,orderWallet,pb.wallets.pay,pb,txs,{order:c.order,owner,factory:b.release.contracts.SpotOrderFactory!.address,nonce:c.nonce,terms:c.termsCell});
    if(found)e.evidenceHashes.push(...found.evidenceHashes);return found?.credit??null;
   };
   const factory = b.release.contracts.SpotOrderFactory!.address;
   const executions = orderHistory.filter(t => t.succeeded && maybe(() => {
    const message = input(t), body = message.body.beginParse(), op = body.loadUint(32);
    if (op === 0x4f455845) return true;
    if (op !== 0x4f504f4b || message.info.type !== 'internal' || raw(message.info.src) !== factory || raw(c.terms.executor) !== factory) return false;
    body.loadUintBig(64); body.loadUintBig(64); body.loadCoins(); body.loadAddress(); body.endParse();
    const before = orderState(t,c,b,false), after = orderState(t,c,b);
    return before.state === 1 && after.state === 2 && !before.cancelRequested && after.execId === before.execId + 1
      && after.executedSlices === before.executedSlices && raw(after.keeper) === c.order;
   }) === true);
   for(const exec of executions){
    const before=orderState(exec,c,b,false),after=orderState(exec,c,b);need(before.state===1&&after.state===2&&after.execId===before.execId+1,'execution transition');
    const amount=before.executedSlices===c.terms.slices-1?c.terms.amountIn-BigInt(c.terms.slices-1)*(c.terms.amountIn/BigInt(c.terms.slices)):c.terms.amountIn/BigInt(c.terms.slices),query=(1n<<63n)|BigInt(after.execId),minimum=(amount*c.terms.minOutTotal+c.terms.amountIn-1n)/c.terms.amountIn;
    const source=one(walletHistory.filter(t=>verifySpotMessageLink(exec,t)&&maybe(()=>input(t,c.order).body.beginParse().preloadUint(32)===0x0f8a7ea5)===true));need(source,'slice original dispatch');const r=decodeSpotTokenTransfer(input(source,c.order).body),swap=decodeSwap(r.payload),keeper=input(exec);
    need(keeper.info.type==='internal'&&r.response===(keeper.body.beginParse().preloadUint(32)===0x4f504f4b?c.order:raw(keeper.info.src))&&r.query===query&&r.amount===amount&&r.owner===c.pool&&!r.custom&&r.forwardValue>0n&&swap&&swap.minOut===minimum&&swap.deadline===c.terms.expiresAt&&raw(swap.recipient)===owner&&raw(swap.refundTo)===c.order&&swap.notifyOrigin&&swap.fwdGram===0n&&swap.refundFwdGram>0n&&!swap.fwdPayload,'exact slice transfer');
    // The order's own wallet refused the slice: its failed transaction moved nothing (the input-wallet balance check below), so
    // the slice is still in that wallet and is accounted where it goes next: a later attempt, the closed order's return of it
    // to the owner when it hears the bounce, or the owner's own withdrawal from the closed order (below). Until it leaves, the
    // wallet is not empty and the order stays unresolved; whether the order has heard the bounce changes no amount.
    if(!source.succeeded)continue;
    const credit=deliver(source,r,orderWallet,pb.wallets.poolPay);account(source,-amount);
    if(!credit){const ownerCredit=recovered(source,r);need(ownerCredit,'physical failed-slice recovery');cash(source,ownerCredit,orderWallet,pb.wallets.pay);refunded+=amount;continue;}e.evidenceHashes.push(credit.hash);
    const pool=one(txs.filter(t=>t.account===c.pool&&t.succeeded&&verifySpotMessageLink(credit,t)&&maybe(()=>{const n=input(t,credit.account).body.beginParse();need(n.loadUint(32)===0x7362d09c&&n.loadUintBig(64)===query&&n.loadCoins()===amount&&raw(n.loadAddress())===c.order&&either(n).equals(r.payload),'notification');verifySpotPoolBoundary(t,pb);return true;})===true));need(pool,'pool original boundary');e.evidenceHashes.push(pool.hash);
    const outcome=one(pool.tx.outMessages.values().flatMap(m=>m.info.type==='external-out'?[decodeSwapEvent(m.body)].filter(x=>x!==null):[]));need(outcome&&outcome.queryId===query&&raw(outcome.origin)===c.order&&outcome.inSide===c.terms.sellIndex&&outcome.amountIn===amount,'pool receipt');
    const a=readCurrentDlmmPool(currentT3ActiveState(pool.before,b.release.templates.DlmmPool).data,c.pool),z=readCurrentDlmmPool(currentT3ActiveState(pool.after,b.release.templates.DlmmPool).data,c.pool),refund=outcome.status!==0;
    if(!refund){need(outcome.reason===0&&outcome.amountOut>=minimum&&outcome.grossFeeT3>=outcome.protocolFeeT3&&z.protocolFeesT3-a.protocolFeesT3===outcome.protocolFeeT3,'fees');need(z.reserveT-a.reserveT===(c.terms.sellIndex===0?amount-outcome.protocolFeeT3:-outcome.amountOut-outcome.protocolFeeT3)&&z.reserveX-a.reserveX===(c.terms.sellIndex===0?-outcome.amountOut:amount),'pool reserve conservation');}
    else need(outcome.reason>0&&outcome.amountOut===0n&&z.reserveT===a.reserveT&&z.reserveX===a.reserveX&&z.protocolFeesT3===a.protocolFeesT3,'refused reserves');
    const payout=refund?amount:outcome.amountOut,from=refund?pb.wallets.poolPay:pb.wallets.poolReceive,to=refund?orderWallet:pb.wallets.receive,key=from.root===p.t3.root?'pendingOutT3Raw':'pendingOutXRaw';e[key]=String(BigInt(e[key])+payout);
    need(outcome.status<=1,'input owed is pending');const sent=one(txs.flatMap(t=>{const r=maybe(()=>{need(t.account===from.address&&t.succeeded&&verifySpotMessageLink(pool,t),'payout link');const r=decodeSpotTokenTransfer(input(t,c.pool).body),notice=decodeSwapResult(r.payload);need(r.query===query&&r.amount===payout&&r.owner===to.owner&&r.response===c.order&&!r.custom&&r.forwardValue===(refund?swap.refundFwdGram:0n)&&notice&&notice.queryId===query&&raw(notice.origin)===c.order&&notice.status===(refund?1:0)&&notice.reason===outcome.reason&&notice.amountIn===amount&&notice.amountOut===outcome.amountOut&&!notice.user,'payout terms');return r;});return r?[{t,r}]:[];}));need(sent,'original pool payout');const paid=deliver(sent.t,sent.r,from,to);need(paid,'physical payout credit');e[key]=String(BigInt(e[key])-payout);e.evidenceHashes.push(sent.t.hash,paid.hash);if(refund)account(paid,amount);else{cash(sent.t,paid,from,to);consumed+=amount;received+=payout;filled++;gross+=outcome.grossFeeT3;protocol+=outcome.protocolFeeT3;}
    const observed=one(orderHistory.filter(t=>t.succeeded&&verifySpotMessageLink(pool,t)&&maybe(()=>{const o=decodeSwapOutcome(input(t,c.pool).body);return o&&o.queryId===query&&o.status===outcome.status&&o.reason===outcome.reason&&o.inSide===outcome.inSide&&o.amountIn===amount&&o.amountOut===outcome.amountOut;})===true));need(observed,'original order outcome');if(!refund){
     // An answer that reaches the order after it closed (a stuck attempt cancelled or expired) moves no counter: the slice
     // was physically executed and paid all the same.
     const prior=orderState(observed,c,b,false),now=orderState(observed,c,b);
     if(prior.state===3){need(now.state===3&&now.executedSlices===prior.executedSlices,'late answer to a closed order');late++;}
     else need(now.executedSlices===before.executedSlices+1,'slice count');
    }
   }
   for(const source of walletHistory){const r=maybe(()=>{need(source.succeeded,'successful refund');return decodeSpotTokenTransfer(input(source,c.order).body);});if(!r||r.query>=1n<<63n)continue;need(r.owner===owner&&r.response===owner&&!r.custom&&r.forwardValue===0n&&empty(r.payload),'owner refund terms');need(one(orderHistory.filter(t=>t.succeeded&&orderState(t,c,b).state===3&&verifySpotMessageLink(t,source))),'closed refund authority');const key=pay.root===p.t3.root?'pendingOutT3Raw':'pendingOutXRaw';e[key]=String(BigInt(e[key])+r.amount);const credit=deliver(source,r,orderWallet,pb.wallets.pay)??recovered(source,r);need(credit,'physical owner refund');e[key]=String(BigInt(e[key])-r.amount);account(source,-r.amount);cash(source,credit,orderWallet,pb.wallets.pay);refunded+=r.amount;}
   for(const t of walletHistory){need(readSpotWalletBalance(t.after,orderWallet,pb)-readSpotWalletBalance(t.before,orderWallet,pb)===(expected.get(t.hash)??0n),'unexplained input-wallet balance');e.evidenceHashes.push(t.hash);}
   e.order={...e.order!,consumedInRaw:String(consumed),receivedOutRaw:String(received),refundedInRaw:String(refunded),executedSlices:filled};e.grossFeeT3Raw=String(gross);e.protocolFeeT3Raw=String(protocol);e.lpFeeT3Raw=String(gross-protocol);
   need(last.state===3&&last.closeReason>=1&&last.closeReason<=3&&readSpotWalletBalance(walletHistory.at(-1)!.after,orderWallet,pb)===0n&&consumed+refunded===funding.r.amount&&filled===last.executedSlices+late,'complete closed conservation');if(last.closeReason===1)need(filled===c.terms.slices&&consumed===c.terms.amountIn&&refunded===0n&&received>=c.terms.minOutTotal,'filled accounting');
   e.outcome=last.closeReason===1?'delivered':'refunded';
  }catch{/* Original history, physical transfer and receipt gaps remain unresolved. */}
  e.evidenceHashes=[...new Set(e.evidenceHashes)];if(e.evidenceHashes.length>256)e.outcome='unresolved';return{request:{kind:'order',owner,pool:c.pool,queryId:c.queryId,bodyHash:c.bodyHash,dispatch:c.dispatch},economics:e};
 });
}

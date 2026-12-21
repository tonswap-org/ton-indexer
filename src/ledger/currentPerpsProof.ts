import { decodeSpotTokenTransfer, findIssuedPayment, findRecordPayment, verifyCurrentT3MessageLink } from './currentRecoveryPayments';
import { readDebtJournal } from '../runtime/currentOwedState';
import { Address, beginCell, Cell, Dictionary, contractAddress } from '@ton/core';
import { decodeOracleResult, decodePerpsEcho, decodePerpsPending, decodePerpsPosition, decodePerpsTrade, perpsEngineBound, perpsLevelOf, perpsPositionKey, perpsSlotCodec, readPerpsEngineState, readPerpsEvents, PERPS_EVENT, PERPS_OP, PERPS_REASON, type PerpsBinding, type PerpsEvent, type PerpsLiquidationEvent, type PerpsTradeEvent } from './perpsEngine';
import { perpsFeeSplit, perpsVoidCharge } from './currentPerpsEconomics';
import { activeOrderAccount, orderCell as currentT3Cell, verifyOrderTransaction, type OrderTransactionEvidence as CurrentT3TransactionEvidence } from '../orders/evidence';
import { currentT3WalletAddress, readCurrentT3Wallet } from './currentT3State';
import { t3Attempt } from './currentT3Wire';
import { decodeLaunchOwedCredited, verifyLaunchOwedCreditedTx } from './currentLaunchpadRecovery';
const T3_OP = { T3_WALLET_DELIVERY: 0x5433444c };
export type PerpsEvidenceRequest = import('../runtime/perpsOperationEvidence').CurrentPerpsEvidenceRequest;
/** `debt`: the deposit of an admission a liquidation sweep removed is owed in this debt account of the engine (with the
 * position's remainder, if any) until its owner claims it; the operation stays `accepted`.
 * `feeRaw`: what a refused order's refund is short of its deposit by: the fee at the order's level, which the insurance
 * fund keeps when an accepted order is voided or refused for the market's level or capacity at its fill.
 * `superseded`: the engine used the owner's message to complete the key's due order instead and did not carry the
 * message's own command out; it logs nothing for the command, so its state is the only evidence. */
export type PerpsEffect = { status:'confirmed'|'refunded'|'rejected'|'accepted'; requestBodyHash:string; transactionHash:string; amountRaw:string; gen:string|null; reason:number|null;
  debt?: { holder:string; id:string; amountRaw:string }; feeRaw?: string; superseded?: true };
/** `issue` names evidence that exists and cannot be read, such as an engine event that does not decode. */
export type PerpsEvidence = PerpsEffect | {status:'pending'|'unavailable'; issue?: string};
const verifiedTransactions = new WeakMap<CurrentT3TransactionEvidence, {
    original: CurrentT3TransactionEvidence;
    value: ReturnType<typeof verifyOrderTransaction> & {
        account: string;
    };
}>();
export function verifyCurrentPerpsTransaction(e: CurrentT3TransactionEvidence) {
    const cached = verifiedTransactions.get(e);
    if (cached && cached.original.account === e.account && cached.original.transactionBoc === e.transactionBoc && cached.original.beforeShardAccountBoc === e.beforeShardAccountBoc && cached.original.afterShardAccountBoc === e.afterShardAccountBoc)
        return cached.value;
    const value = { account: e.account, ...verifyOrderTransaction(e) };
    verifiedTransactions.set(e, { original: { ...e }, value });
    return value;
}
const verifyCurrentT3Transaction = verifyCurrentPerpsTransaction;
type CurrentT3Transaction = ReturnType<typeof verifyCurrentT3Transaction>;
function currentT3ActiveState(s: CurrentT3Transaction['after'], pin: string) { return { ...activeOrderAccount(s, pin), splitDepth: null }; }
const walletStorageCache=new WeakMap<Cell,ReturnType<typeof readCurrentT3Wallet>>();
function readT3WalletStorage(c: Cell) { let s = walletStorageCache.get(c);if(!s){s=readCurrentT3Wallet(c);walletStorageCache.set(c,s);} return { ...s, owner: Address.parse(s.owner), master: Address.parse(s.master), proofCodeHash: BigInt('0x' + s.proofCodeHash), count: s.nextId }; }
function t3WalletAttemptFromCell(c: Cell) { const a = t3Attempt(c); return { ...a, owner: Address.parse(a.owner), recipient: Address.parse(a.recipient), details: { queryId: a.queryId, response: a.response ? Address.parse(a.response) : null, forwardValue: a.forwardValue, forwardPayload: a.forwardPayload, customPayload: a.customPayload } }; }
function t3WalletAttemptToCell(a: ReturnType<typeof t3WalletAttemptFromCell>) { return a.cell; }

export type NativePerpsProofBinding={perps:PerpsBinding;network:PerpsEvidenceRequest['network'];releaseId:string;manifestHash:string;riskVaultHash:string;proofCodeHash:string};
const raw=(a:Address|null|undefined)=>a?.toRawString()??null;
const exact=(v:unknown,keys:string[]):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join()===keys.sort().join();
const digest=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
function check(v:unknown,why:string):asserts v{if(!v)throw Error('Current Perps evidence: '+why);}
const maybe=<T>(f:()=>T)=>{try{return f();}catch{return null;}};
const one=<T>(v:T[])=>v.length===1?v[0]:null;
function input(t:CurrentT3Transaction,from?:string){const m=t.tx.inMessage;check(m?.info.type==='internal'&&!m.info.bounced&&(!from||raw(m.info.src)===from),'input');return m;}
function either(s:ReturnType<Cell['beginParse']>){if(s.loadBit()){const c=s.loadRef();s.endParse();return c;}return beginCell().storeSlice(s).endCell();}
export function currentPerpsEngineBoundary(t:CurrentT3Transaction,b:NativePerpsProofBinding,after=true){
 check(t.account===raw(b.perps.engine),'engine account');return readBoundCurrentPerpsEngine(currentT3ActiveState(after?t.after:t.before,b.perps.engineHash).data,b);
}
export function readBoundCurrentPerpsEngine(data:Cell,b:NativePerpsProofBinding){
 const s=readPerpsEngineState(data);check(perpsEngineBound(s,b.perps),'engine peers and markets');return s;
}
/** An engine event that exists and does not decode. It is reported by its body hash, never read as no event. */
export class PerpsUndecodedEventError extends Error{constructor(readonly bodyHash:string,reason:string){super('Current Perps evidence: undecoded engine event '+bodyHash+': '+reason);}}
/** Every PXEV event of one engine transaction. */
export function currentPerpsEvents(t:CurrentT3Transaction,b:NativePerpsProofBinding):PerpsEvent[]{
 check(t.account===raw(b.perps.engine),'engine account');const logged=readPerpsEvents(t.tx.outMessages.values(),b.perps.engine);
 if(logged.undecoded.length)throw new PerpsUndecodedEventError(logged.undecoded[0].bodyHash,logged.undecoded[0].error);return logged.events;
}
const cellCodec={serialize(){throw Error('read only');},parse(s:any){return s.loadRef() as Cell;}};
export function currentPerpsRiskBoundary(t:CurrentT3Transaction,b:NativePerpsProofBinding,after=true){
 check(t.account===raw(b.perps.riskVault),'risk account');const a=currentT3ActiveState(after?t.after:t.before,b.riskVaultHash);check(a.splitDepth===null,'risk split depth');return decodeNativePerpsRiskState(a.data,b);
}
/** RiskVault's storage, whose layout stage 1 does not change. `requireBucket`: bucket 1 exists and is the engine's;
 * a boundary older than the bucket's registration has none. */
export function decodeNativePerpsRiskState(data:Cell,b:NativePerpsProofBinding,requireBucket=true){
 const s=data.beginParse();check(s.loadAddress().equals(b.perps.governance),'risk governance');s.loadBit();check(s.loadAddress().equals(b.perps.treasury),'risk treasury');
 check(!data.isExotic,'ordinary risk state');
 const managed=s.loadRef().beginParse(),slots=managed.loadDict(Dictionary.Keys.Uint(8),perpsSlotCodec),owedRoot=managed.loadMaybeRef();
 const debtJournal = readDebtJournal(managed, owedRoot, slots);
 managed.loadDict(Dictionary.Keys.Uint(8),cellCodec);managed.endParse();check(!s.loadRef().isExotic,'ordinary risk sweeps');
 const buckets=s.loadDict(Dictionary.Keys.Uint(16),{serialize(){throw Error('read only');},parse(q){const controller=q.loadAddress(),payoutHook=q.loadAddress(),floor=q.loadCoins(),c=q.loadRef();check(!c.isExotic&&controller.workChain===0&&payoutHook.workChain===0,'bucket identities');q.endParse();const v=c.beginParse(),value={controller,payoutHook,floor,locked:v.loadCoins(),reserved:v.loadCoins(),notional:v.loadCoins()};v.endParse();return value;}});
 const liabilities=s.loadDict(Dictionary.Keys.BigUint(256),{serialize(){throw Error('read only');},parse(q){const value={notional:q.loadCoins(),reserved:q.loadCoins(),actionId:q.loadUintBig(64),outcome:q.loadUint(8),reason:q.loadUint(16),paid:q.loadCoins(),applied:q.loadBit(),at:q.loadUint(32),deposit:q.loadCoins()};q.endParse();return value;}}),count=s.loadUint(16);
 const relay=s.loadAddress();s.endParse();
 check(relay.equals(b.perps.activityRelay),'risk activity relay');
 const bucket=buckets.get(1);check((bucket?bucket.controller.equals(b.perps.engine)&&bucket.payoutHook.equals(b.perps.engine):!requireBucket)&&slots.size===1&&slots.get(0)?.master.equals(b.perps.t3Root)&&!slots.get(0)?.optional&&count===liabilities.size&&count<=16384,'risk bucket or ledger');return{slots,debtJournal,buckets,liabilities};
}
function balance(t:CurrentT3Transaction,b:NativePerpsProofBinding,owner:string,after:boolean){
 const shard=after?t.after:t.before;if(!shard.account||shard.account.storage.state.type==='uninit')return 0n;
 const a=currentT3ActiveState(shard,b.perps.t3WalletHash);
 const s=readCurrentT3Wallet(a.data);
 check(a.splitDepth===null && s.owner===owner && s.master===raw(b.perps.t3Root) && s.proofCodeHash===b.proofCodeHash, 'T3 wallet identity');
 check(currentT3WalletAddress(Address.parse(owner), b.perps.t3Root, s.proofCodeHash, a.code)===t.account, 'canonical wallet');
 return s.balance;
}
function delta(t:CurrentT3Transaction,b:NativePerpsProofBinding,owner:string,n:bigint){check(t.succeeded&&t.after.account?.storage.state.type==='active'&&balance(t,b,owner,true)-balance(t,b,owner,false)===n,'physical T3 delta');}
function delivery(source:CurrentT3Transaction,target:CurrentT3Transaction,request:ReturnType<typeof decodeSpotTokenTransfer>,b:NativePerpsProofBinding,from:string,to:string){
 check(verifyCurrentT3MessageLink(source,target),'delivery link');const s=input(target,source.account).body.beginParse();check(s.loadUint(32)===T3_OP.T3_WALLET_DELIVERY,'T3 delivery');const a=t3WalletAttemptFromCell(s.loadRef());s.endParse();
 check(a.sentAt===source.tx.now,'original T3 send time');
 check(!a.burn&&a.originLt===source.tx.lt&&a.attempt===0n&&raw(a.owner)===from&&raw(a.recipient)===to&&a.amount===request.amount&&a.details.queryId===request.query&&raw(a.details.response)===request.response&&a.details.forwardValue===request.forwardValue&&a.details.customPayload===null&&either(a.details.forwardPayload.beginParse()).equals(request.payload),'exact delivery terms');delta(source,b,from,-request.amount);delta(target,b,to,request.amount);return target;
}
function reached(first:CurrentT3Transaction,txs:CurrentT3Transaction[]){const seen=new Set([first.hash]);for(const t of [...txs].sort((a,b)=>a.tx.lt<b.tx.lt?-1:1))if(!seen.has(t.hash)&&txs.some(a=>seen.has(a.hash)&&a.tx.lt<t.tx.lt&&verifyCurrentT3MessageLink(a,t)))seen.add(t.hash);return seen;}
function effect(p:PerpsEvidenceRequest,t:CurrentT3Transaction,status:PerpsEffect['status'],amount:bigint,gen:bigint|null,reason:number|null):PerpsEffect{return{status,requestBodyHash:p.bodyHash,transactionHash:t.hash,amountRaw:amount.toString(),gen:gen&&gen>0n?gen.toString():null,reason};}
const position=(s:ReturnType<typeof currentPerpsEngineBoundary>,key:bigint)=>{const c=s.book.positions.get(key);return c?decodePerpsPosition(c,key):null;};
const equalCell=(a:Cell|undefined,b:Cell|undefined)=>a&&b?a.equals(b):!a&&!b;
function payoutTarget(source:CurrentT3Transaction,request:ReturnType<typeof decodeSpotTokenTransfer>,b:NativePerpsProofBinding,from:string,to:string,txs:CurrentT3Transaction[],used?:Set<string>):CurrentT3Transaction|null{
 used?.add(source.hash);if(!source.succeeded)return null;
 const direct=one(txs.filter(t=>maybe(()=>!!delivery(source,t,request,b,from,to))===true));if(direct){used?.add(direct.hash);return direct;}
 delta(source,b,from,-request.amount);
 const message=one(source.tx.outMessages.values().filter(m=>m.info.type==='internal'&&m.body.bits.length>=32&&m.body.beginParse().preloadUint(32)===T3_OP.T3_WALLET_DELIVERY));if(!message)return null;
 const first = message.body.refs[0], terms = first.refs[0];
 const original = t3WalletAttemptFromCell(first);
 check(original.originLt===source.tx.lt&&original.attempt===0n&&!original.burn&&raw(original.owner)===from&&raw(original.recipient)===to&&original.amount===request.amount&&original.details.queryId===request.query&&raw(original.details.response)===request.response&&original.details.customPayload===null&&original.details.forwardValue===request.forwardValue&&either(original.details.forwardPayload.beginParse()).equals(request.payload),'original payout attempt');
 return findRecordPayment(source,first,b.perps.walletRecordHash,txs,(t,owner,amount)=>delta(t,b,owner,amount),used);
}
function payout(...args:Parameters<typeof payoutTarget>){return !!payoutTarget(...args);}
/** Follow one bounced transfer into its individual debt, then require the physical owner credit. */
function individualDebtPayment(
 source:CurrentT3Transaction, request:ReturnType<typeof decodeSpotTokenTransfer>, b:NativePerpsProofBinding,
 holder:string, owner:string, txs:CurrentT3Transaction[],used?:Set<string>
) {
 const journal = (t:CurrentT3Transaction, after:boolean) =>
  (holder===raw(b.perps.engine) ? currentPerpsEngineBoundary(t,b,after).ledger : currentPerpsRiskBoundary(t,b,after)).debtJournal;
 const holderHash=holder===raw(b.perps.engine)?b.perps.engineHash:b.riskVaultHash;
 return findIssuedPayment(source,request,holder,owner,txs,holderHash,b.perps.debtAccountHash,journal,
  (debit,transfer)=>payoutTarget(debit,transfer,b,holder,owner,txs,used),used);
}
function recoveredOwed(source:CurrentT3Transaction,request:ReturnType<typeof decodeSpotTokenTransfer>,b:NativePerpsProofBinding,holder:string,owner:string,txs:CurrentT3Transaction[],used?:Set<string>):{delivered:boolean;cash:CurrentPerpsCashLeg[]}{
 const result=individualDebtPayment(source,request,b,holder,owner,txs,used);
 return {delivered:!!result,cash:result?[currentPerpsCash(result.debit,result.credited,holder,owner,request.amount,owner)]:[]};
}
function transfers(t:CurrentT3Transaction,wallet:string,from:string,to:string,query:bigint,marker:Cell,response=to){
 return t.tx.outMessages.values().flatMap(m=>{if(m.info.type!=='internal'||m.info.bounced||raw(m.info.dest)!==wallet||raw(m.info.src)!==from)return[];const q=maybe(()=>decodeSpotTokenTransfer(m.body));return q&&q.owner===to&&q.response===response&&q.query===query&&q.custom===null&&q.forwardValue===0n&&q.payload.equals(marker)?[{m,q}]:[];});
}
export type CurrentPerpsCashLeg={direction:'in'|'out';amountRaw:string;ownerTransaction:string;debitTransaction:string;creditTransaction:string;wallet:string;otherOwner:string;aggregateOwed:boolean};
export function currentPerpsCash(source:CurrentT3Transaction,target:CurrentT3Transaction,from:string,to:string,amount:bigint,owner:string):CurrentPerpsCashLeg {
 const direction=from===owner?'out':'in',wallet=direction==='out'?source:target;
 return{direction,amountRaw:amount.toString(),ownerTransaction:wallet.hash,debitTransaction:source.hash,creditTransaction:target.hash,wallet:wallet.account,otherOwner:direction==='out'?to:from,aggregateOwed:false};
}
/** The keeper reward a targeted liquidation in `t` pays to `to`, or zero. The engine sends the owner's transfer first
 * (px_close_commit) and the reward to the liquidation's payer after it (px_pay), both under the liquidation's query
 * id. When the owner liquidated their own position both go to one wallet; the payer is the one the oracle answer's
 * echo names, and the amount is the event's. */
export function perpsLiquidationRewardTo(t:CurrentT3Transaction,liquidation:PerpsLiquidationEvent,to:string):bigint{
 if(liquidation.reward===0n||!t.tx.inMessage)return 0n;
 const echo=maybe(()=>decodePerpsEcho(decodeOracleResult(t.tx.inMessage!.body).echo));
 return echo&&echo.kind==='liquidate'&&raw(echo.payer)===to?liquidation.reward:0n;
}
/** `reward`: a liquidation reward to the same wallet under the same query id (perpsLiquidationRewardTo). It is the
 * later of the transaction's transfers, and is not the payment asked for. */
function paid(t:CurrentT3Transaction,wallet:string,from:string,to:string,query:bigint,marker:Cell,b:NativePerpsProofBinding,txs:CurrentT3Transaction[],used?:Set<string>,response=to,reward=0n):{amount:bigint;delivered:boolean;cash:CurrentPerpsCashLeg[]}{
 used?.add(t.hash);let commands=transfers(t,wallet,from,to,query,marker,response);
 if(reward>0n){check(commands.length>=1&&commands.at(-1)!.q.amount===reward,'liquidation reward transfer');commands=commands.slice(0,-1);}
 check(commands.length<=1,'unique payment');if(!commands.length)return{amount:0n,delivered:true,cash:[]};const{m,q}=commands[0];
 const source=one(txs.filter(s=>s.account===wallet&&verifyCurrentT3MessageLink(t,s)&&maybe(()=>input(s,from).body.equals(m.body))===true));
 if(!source)return{amount:q.amount,delivered:false,cash:[]};
 used?.add(source.hash);if(!source.succeeded)return{amount:q.amount,...recoveredOwed(source,q,b,from,to,txs,used)};
 const target=payoutTarget(source,q,b,from,to,txs,used);
 return{amount:q.amount,delivered:!!target,cash:target?[currentPerpsCash(source,target,from,to,q.amount,to)]:[]};
}
function settlement(c:Cell){const s=c.beginParse(),marketId=s.loadUint(32),queryId=s.loadUintBig(64),gen=s.loadUintBig(64),body=s.loadRef();s.endParse();return{marketId,queryId,gen,body};}
/** The engine journals only economic terms. A current delivery appends its native gas payer. */
export function matchesPerpsSettlementDelivery(body: Cell, terms: Cell, sponsored: boolean) {
 if (!sponsored) return body.equals(terms);
 if (body.isExotic || body.refs.length !== 1 || terms.refs.length !== 0 || !body.bits.equals(terms.bits)) return false;
 const payerCell = body.refs[0];
 if (payerCell.isExotic || payerCell.bits.length !== 267 || payerCell.refs.length !== 0) return false;
 const payer = payerCell.beginParse();
 if (payer.preloadUint(3) !== 4) return false;
 payer.loadAddress();
 payer.endParse();
 return true;
}

/** A current RiskVault execution carries the refund recipient in its authenticated input. */
export function provePerpsRiskPayment(
 execution: CurrentT3Transaction, wallet: string, vault: string, owner: string,
 binding: NativePerpsProofBinding, transactions: CurrentT3Transaction[], used?: Set<string>
) {
 const marker = beginCell().storeUint(0x4a434c52, 32);
 let response = owner;
 if (binding.perps.walletRecordHash) {
  marker.storeRef(Cell.EMPTY);
  const delivery = input(execution, raw(binding.perps.engine)!).body;
  const payerCell = delivery.refs[0];
  const payer = payerCell.beginParse().loadAddress();
  if (payer.workChain === 0) {
   response = payer.toRawString();
  } else {
   const box = one(execution.tx.outMessages.values().filter(message => {
    const init = message.init;
    return message.info.type === 'internal' && !message.info.bounced && raw(message.info.src) === vault
     && init?.code && init.data?.equals(payerCell) && !init.libraries?.size
     && init.special == null && init.splitDepth == null && message.info.dest.equals(contractAddress(0, init));
   }));
   // A zero-transfer settlement emits no change box. No outgoing Jetton transfer can match this sentinel.
   response = box?.info.type === 'internal' ? box.info.dest.toRawString() : '';
  }
 }
 return paid(execution, wallet, vault, owner, 0n, marker.endCell(), binding, transactions, used, response);
}
function rvSettle(c:Cell){const s=c.beginParse();check(s.loadUint(32)===0x52565354,'RVST');const v={actionId:s.loadUintBig(64),bucket:s.loadUint(16),key:s.loadUintBig(256),payout:s.loadCoins(),notional:s.loadCoins(),reserved:s.loadCoins(),recipient:s.loadAddress()};s.endParse();return v;}
/** The engine transaction that took the owner's admission `nonce` out of its pending book: before it the key held that
 * admission, after it the key holds none or another. Admission nonces are unique per engine, so the transition names
 * one admission whichever account sent the message (a keeper's liquidation, an activity notice's expiry). */
export function consumesNativePerpsAdmission(t:CurrentT3Transaction,b:NativePerpsProofBinding,key:bigint,nonce:bigint){
 const held=(after:boolean)=>{const c=currentPerpsEngineBoundary(t,b,after).book.pendings.get(key);return c?decodePerpsPending(c).nonce:null;};
 return t.account===raw(b.perps.engine)&&t.succeeded&&maybe(()=>held(false)===nonce&&held(true)!==nonce)===true;
}
/** The owner's admission as the engine recorded it when the request's T3 or command arrived: the original intake
 * transaction and the pending record it created. Null while the request has not reached the engine. */
function nativePerpsIntake(p:PerpsEvidenceRequest,b:NativePerpsProofBinding,evidence:readonly CurrentT3TransactionEvidence[]){
  check(exact(p,['network','releaseId','manifestHash','owner','engine','riskVault','kind','marketId','queryId','gen','depositRaw','sourceWallet','bodyBoc','bodyHash','valueNano','createdAt','dispatch'])&&exact(p.dispatch,['lt','hash','valueNano']),'request shape');
  const trade=perpsRequestTrade({...p,validUntil:1}),{dispatch,...saved}=p;check(validPerpsRequest({...saved,validUntil:trade.deadline})&&p.network===b.network&&p.releaseId===b.releaseId&&p.manifestHash===b.manifestHash&&p.engine===raw(b.perps.engine)&&p.riskVault===raw(b.perps.riskVault)&&digest(b.riskVaultHash)&&digest(b.proofCodeHash),'request release');
  check(digest(dispatch.hash)&&/^[1-9]\d*$/.test(dispatch.lt)&&dispatch.valueNano===p.valueNano&&evidence.length<=256,'dispatch bounds');
  const txs=evidence.map(verifyCurrentT3Transaction);check(new Set(txs.map(t=>t.hash)).size===txs.length,'duplicate originals');
  const owner=one(txs.filter(t=>t.account===p.owner&&t.hash===dispatch.hash&&t.tx.lt.toString()===dispatch.lt));if(!owner)return{status:'pending' as const};check(owner.succeeded,'owner execution');
  const body=currentT3Cell(p.bodyBoc),first=one(txs.filter(t=>t.account===(p.sourceWallet??p.engine)&&verifyCurrentT3MessageLink(owner,t)&&maybe(()=>{const m=input(t,p.owner);return m.body.equals(body)&&m.info.type==='internal'&&m.info.value.coins===BigInt(p.valueNano);})===true));if(!first)return{status:'pending' as const};
  if(!first.succeeded)return{status:'pending' as const};const graph=reached(first,txs);let intake=first;
  if(p.sourceWallet){const q=decodeSpotTokenTransfer(body),recipient=payoutTarget(first,q,b,p.owner,p.engine,txs);if(!recipient)return{status:'pending' as const};for(const hash of reached(recipient,txs))graph.add(hash);
   const rows=txs.filter(t=>t.account===p.engine&&verifyCurrentT3MessageLink(recipient,t)&&maybe(()=>{const s=input(t,recipient.account).body.beginParse();check(s.loadUint(32)===0x7362d09c&&s.loadUintBig(64)===q.query&&s.loadCoins()===q.amount&&raw(s.loadAddress())===p.owner,'funding notification');return either(s).equals(q.payload);})===true);const chosen=one(rows);if(!chosen)return{status:'pending' as const};intake=chosen;
  }
  if(!intake.succeeded)return{status:'pending' as const};const initial=currentPerpsEngineBoundary(intake,b,false),started=currentPerpsEngineBoundary(intake,b),key=perpsPositionKey(Address.parse(p.owner),p.marketId),query=BigInt(p.queryId),deposit=BigInt(p.depositRaw);
  return{txs,graph,intake,initial,started,key,query,deposit,trade};
}
type NativePerpsAdmission=Exclude<ReturnType<typeof nativePerpsIntake>,{status:'pending'}>;
/** The order the request's intake created: the key held no order before it and holds the request's terms after it,
 * not yet accepted. Null when the intake created none. */
function originalPending(p:PerpsEvidenceRequest,a:NativePerpsAdmission){
 const cell=a.started.book.pendings.get(a.key);if(!cell||a.initial.book.pendings.has(a.key)||(p.kind!=='open'&&p.kind!=='increase'))return null;
 const prior=decodePerpsPending(cell),{query,deposit,trade}=a;
 check(raw(prior.owner)===p.owner&&prior.queryId===query&&prior.marketId===p.marketId&&prior.kind===(p.kind==='open'?1:2)&&prior.deposit===deposit&&prior.terms.size===trade.size&&prior.terms.limit===trade.limit&&prior.terms.deadline===trade.deadline
  &&prior.terms.gen===(p.gen===null?prior.nonce:BigInt(p.gen))&&(p.kind!=='open'||prior.terms.level===perpsLevelOf(trade.leverage!))&&prior.fillAt===0&&prior.sentAt===0&&!prior.retried&&!prior.reservation,'original pending');
 return prior;
}
/** The order of an open or increase that has not ended yet: its intake transaction, position key and nonce, and its
 * fill second once the engine accepted it (0 before). The evidence collector uses it to look for the engine
 * transaction that ended the order, which is rarely in the owner's own message graph: anyone completes an order. */
export function nativePerpsPendingAdmission(p:PerpsEvidenceRequest,b:NativePerpsProofBinding,evidence:readonly CurrentT3TransactionEvidence[]){
 try{
  const a=nativePerpsIntake(p,b,evidence);if(a.status)return null;const prior=originalPending(p,a);if(!prior)return null;
  let fillAt=0;
  for(const t of a.txs){if(t.account!==p.engine||!t.succeeded||t.tx.lt<=a.intake.tx.lt)continue;const c=currentPerpsEngineBoundary(t,b).book.pendings.get(a.key),held=c?decodePerpsPending(c):null;if(held?.nonce===prior.nonce&&held.fillAt>fillAt)fillAt=held.fillAt;}
  return{intakeHash:a.intake.hash,intakeLt:a.intake.tx.lt,key:a.key,nonce:prior.nonce,requestedAt:prior.requestedAt,fillAt};
 }catch{return null;}
}
const OWED_CREDITED=0x4a4f5743;
/** Refusals that keep the fee of the order's level for the insurance fund once the order was accepted: the market's
 * state decided them after the fill second was fixed (px_fill_reply, px_target_answer, px_due_act). */
const CHARGED:readonly number[]=[PERPS_REASON.void,PERPS_REASON.level,PERPS_REASON.capacity];
const mine=(e:PerpsEvent,p:PerpsEvidenceRequest,query:bigint):e is PerpsTradeEvent=>e.type==='trade'&&raw(e.owner)===p.owner&&e.marketId===p.marketId&&e.queryId===query;
/** How a two-step entry ended. The engine transaction that took the order out of the pending book names it by its
 * nonce, whoever sent the message: a third party's PXFI, the activity sweep, PEXO, the owner's next message, the
 * reply to any of them, RiskVault's answer, or a liquidation of the position. That transaction logs exactly one event
 * for the order: the open or increase it committed, or its refusal.
 *  - Committed: RiskVault answered the reservation the fill made and the position holds the order's size and level.
 *  - Refused: the deposit returns in full, except that a void, a LEVEL refusal and a CAPACITY refusal of an accepted
 *    order keep the fee at the order's level (`feeRaw`), which the fund receives in the same transaction.
 *  - Overtaken by a liquidation: the deposit returns in the liquidation's own transfer to the owner, with the owner's
 *    remainder when the position closed in full, or joins the owner's liquidation debt in a sweep. */
function entryOutcome(p:PerpsEvidenceRequest,b:NativePerpsProofBinding,a:NativePerpsAdmission,prior:NonNullable<ReturnType<typeof originalPending>>):PerpsEvidence{
 const{txs,intake,key,query,deposit,trade}=a;
 const t=one(txs.filter(t=>t.tx.lt>intake.tx.lt&&consumesNativePerpsAdmission(t,b,key,prior.nonce)));if(!t)return{status:'pending'};
 const before=currentPerpsEngineBoundary(t,b,false),after=currentPerpsEngineBoundary(t,b),old=position(before,key),next=position(after,key),last=decodePerpsPending(before.book.pendings.get(key)!);
 const logged=currentPerpsEvents(t,b),e=one(logged.filter((e):e is PerpsTradeEvent=>mine(e,p,query)&&([PERPS_EVENT.open,PERPS_EVENT.increase,PERPS_EVENT.refusal] as number[]).includes(e.kind)));check(e,'one event for the order');
 check(last.deposit===deposit&&before.book.pendingDeposits-after.book.pendingDeposits===deposit,'order deposit released');
 if(e.kind!==PERPS_EVENT.refusal){
  check(e.kind===(p.kind==='open'?PERPS_EVENT.open:PERPS_EVENT.increase)&&last.reservation&&last.fillAt>0&&next&&next.gen===prior.terms.gen&&next.level===prior.terms.level&&next.size===(old?.size??0n)+trade.size!&&e.size===next.size&&e.marginDelta===next.margin-(old?.margin??0n),'committed position');
  const split=perpsFeeSplit(e.fee);check(after.book.feesAccrued-before.book.feesAccrued===split.accrued&&after.book.fund-before.book.fund===split.fund,'fee accounting');
  const rv=one(txs.filter(r=>r.account===p.riskVault&&r.succeeded&&verifyCurrentT3MessageLink(r,t)));check(rv,'risk target execution');
  const s=input(t,p.riskVault).body.beginParse();check(s.loadUint(32)===PERPS_OP.riskTargetAnswer&&s.loadUintBig(64)===prior.nonce&&s.loadUint(16)===1&&s.loadUintBig(256)===key&&s.loadUint(8)===1&&s.loadUint(16)===0&&s.loadCoins()===next.entryNotional&&s.loadCoins()===next.counterparty.reserved,'risk answer');
  if (b.perps.walletRecordHash) check(raw(s.loadAddress())===p.owner,'risk answer payer');
  s.endParse();
  currentPerpsRiskBoundary(rv,b,false);const rb=currentPerpsRiskBoundary(rv,b),lk=BigInt('0x'+beginCell().storeUint(1,16).storeUint(key,256).endCell().hash().toString('hex')),liability=rb.liabilities.get(lk);check(liability&&liability.actionId===prior.nonce&&liability.outcome===1&&liability.applied&&liability.notional===next.entryNotional&&liability.reserved===next.counterparty.reserved,'risk reservation');
  return effect(p,t,'confirmed',deposit,next.gen,null);
 }
 check(e.reason>=1&&e.size===(old?.size??0n)&&e.fill===0n&&e.marginDelta===0n&&e.lpPayout===0n&&e.unpaidLoss===0n,'admission refusal');
 const generation=old?.gen??prior.terms.gen,wallet=raw(after.ledger.slots.get(0)?.wallet);
 const liquidation=one(logged.filter((l):l is PerpsLiquidationEvent=>l.type==='liquidation'&&raw(l.owner)===p.owner&&l.marketId===p.marketId));
 if(e.reason===PERPS_REASON.liquidatable&&liquidation){
  check(e.fee===0n,'a liquidation keeps no charge');if(deposit===0n)return effect(p,t,'rejected',0n,generation,e.reason);
  check(wallet,'refund wallet');const refund=paid(t,wallet,p.engine,p.owner,liquidation.queryId,Cell.EMPTY,b,txs,undefined,p.owner,perpsLiquidationRewardTo(t,liquidation,p.owner));
  // A targeted liquidation returns the deposit in its one transfer to the owner: alone while the position stays open,
  // with the owner's remainder when it closed.
  if(refund.amount>0n){check(liquidation.size===0n?refund.amount>=deposit:refund.amount===deposit,'deposit in the liquidation transfer');return effect(p,t,refund.delivered?'refunded':'accepted',deposit,generation,e.reason);}
  const logs=t.tx.outMessages.values().filter(m=>m.info.type==='external-out'&&raw(m.info.src)===p.engine&&!m.body.isExotic&&m.body.bits.length>=32&&m.body.beginParse().preloadUint(32)===OWED_CREDITED);
  check(logs.length===1,'one liquidation debt');const log=decodeLaunchOwedCredited(logs[0].body);
  // Reason 6: the liquidation remainder, which carries the dropped admission's deposit.
  check(log.owner===p.owner&&log.slot===0&&log.reason===6&&log.amount>=deposit,'deposit in the owner debt');
  verifyLaunchOwedCreditedTx(t,before.ledger,after.ledger,0,p.owner,log.amount,6);
  return{...effect(p,t,'accepted',deposit,generation,e.reason),debt:{holder:p.engine,id:log.id.toString(),amountRaw:log.amount.toString()}};
 }
 check(equalCell(before.book.positions.get(key),after.book.positions.get(key)),'refusal preserves position');
 // An order not yet accepted has no notional, so its charge is zero whatever refused it.
 const charge=CHARGED.includes(e.reason)?perpsVoidCharge(last.notional,before.book.fees,last.terms.level,last.deposit):0n,due=deposit-charge,kept=charge>0n?{feeRaw:charge.toString()}:{};
 check(e.fee===charge&&after.book.fund-before.book.fund===charge&&after.book.feesAccrued===before.book.feesAccrued,'refusal charge');
 if(due===0n)return{...effect(p,t,'rejected',0n,generation,e.reason),...kept};
 check(wallet,'refund wallet');const refund=paid(t,wallet,p.engine,p.owner,query,Cell.EMPTY,b,txs);check(refund.amount===due,'exact deposit refund');
 return{...effect(p,t,refund.delivered?'refunded':'accepted',due,generation,e.reason),...kept};
}
export function inspectNativePerpsEvidence(p:PerpsEvidenceRequest,b:NativePerpsProofBinding,evidence:readonly CurrentT3TransactionEvidence[]):PerpsEvidence{
 try{
  const a=nativePerpsIntake(p,b,evidence);if(a.status)return{status:a.status};const{txs,graph,intake,initial,started,key,query,deposit,trade}=a;
  const order=originalPending(p,a);if(order)return entryOutcome(p,b,a,order);
  const events=txs.filter(t=>t.account===p.engine&&t.succeeded&&graph.has(t.hash)).flatMap(t=>currentPerpsEvents(t,b).flatMap(e=>mine(e,p,query)&&e.kind<=PERPS_EVENT.refusal?[{t,e}]:[]));
  const terminal=one(events);if(!terminal){
   const unchanged=equalCell(initial.book.positions.get(key),started.book.positions.get(key));
   // The engine completed the key's due order with this message and dropped the message's own command.
   if(!p.sourceWallet&&events.length===0&&unchanged){const held=initial.book.pendings.get(key),due=held?decodePerpsPending(held):null,now=started.book.pendings.get(key),left=now?decodePerpsPending(now):null;
    if(due&&due.fillAt!==0&&due.sentAt===0&&!due.reservation&&intake.tx.now>=due.fillAt&&(left?left.nonce===due.nonce&&left.sentAt===intake.tx.now:true))return{...effect(p,intake,'rejected',0n,p.gen===null?null:BigInt(p.gen),null),superseded:true};}
   if(p.sourceWallet&&events.length===0&&unchanged&&equalCell(initial.book.pendings.get(key),started.book.pendings.get(key))){const wallet=raw(started.ledger.slots.get(0)?.wallet);check(wallet,'intake refund wallet');const refund=paid(intake,wallet,p.engine,p.owner,query,Cell.EMPTY,b,txs);if(refund.amount===deposit)return effect(p,intake,refund.delivered?'refunded':'accepted',deposit,p.gen===null?null:BigInt(p.gen),null);}
   return{status:'pending'};
  }
  const{t,e}=terminal,before=currentPerpsEngineBoundary(t,b,false),after=currentPerpsEngineBoundary(t,b),old=position(before,key),next=position(after,key),expected:Record<string,number>={addMargin:PERPS_EVENT.addMargin,removeMargin:PERPS_EVENT.removeMargin,close:PERPS_EVENT.close,funding:PERPS_EVENT.funding};
  check(e.kind===PERPS_EVENT.refusal||e.kind===expected[p.kind],'operation outcome');check(e.size===(next?.size??0n)&&e.marginDelta===(next?.margin??0n)-(old?.margin??0n),'event/state agreement');
  const split=perpsFeeSplit(e.fee);check(after.book.feesAccrued-before.book.feesAccrued===split.accrued&&after.book.fund-before.book.fund===split.fund,'fee accounting');
  const generation=next?.gen??old?.gen??(p.gen===null?null:BigInt(p.gen));
  if(e.kind===PERPS_EVENT.refusal){check(e.reason>=1&&e.fee===0n&&equalCell(before.book.positions.get(key),after.book.positions.get(key)),'refusal preserves position');if(deposit===0n)return effect(p,t,'rejected',0n,generation,e.reason);
   const wallet=raw(after.ledger.slots.get(0)?.wallet);check(wallet,'refund wallet');const refund=paid(t,wallet,p.engine,p.owner,query,Cell.EMPTY,b,txs);check(refund.amount===deposit,'exact deposit refund');return effect(p,t,refund.delivered?'refunded':'accepted',deposit,generation,e.reason);
  }
  check(e.reason===0,'successful reason');
  if(p.kind==='addMargin'){check(t.hash===intake.hash&&old&&next&&next.gen===BigInt(p.gen!)&&next.level===old.level&&next.size===old.size&&next.margin===old.margin+deposit&&next.entryNotional===old.entryNotional&&next.lastFundingIndex===old.lastFundingIndex,'margin addition');return effect(p,t,'confirmed',deposit,next.gen,null);}
  check(old&&old.gen===BigInt(p.gen!)&&(!next||next.gen===old.gen&&next.level===old.level),'exit generation');const wallet=raw(after.ledger.slots.get(0)?.wallet);check(wallet,'engine payout wallet');const local=paid(t,wallet,p.engine,p.owner,query,Cell.EMPTY,b,txs);
  if(p.kind==='removeMargin')check(next&&local.amount===trade.amount,'exact margin removal');
  const record=after.book.settlements.get(key);let lp=0n,lpDelivered=true;
  if(record){const r=settlement(record),command=rvSettle(r.body);check(r.marketId===p.marketId&&r.queryId===query&&r.gen===old.gen&&command.bucket===1&&command.key===key&&raw(command.recipient)===p.owner&&command.payout===e.lpPayout,'position settlement');lp=command.payout;
   const executions=txs.filter(v=>v.account===p.riskVault&&v.succeeded&&maybe(()=>matchesPerpsSettlementDelivery(input(v,p.engine).body,r.body,Boolean(b.perps.walletRecordHash)))===true).filter(v=>txs.some(sender=>sender.account===p.engine&&sender.succeeded&&verifyCurrentT3MessageLink(sender,v)&&(sender.hash===t.hash||maybe(()=>{const state=currentPerpsEngineBoundary(sender,b,false),saved=state.book.settlements.get(key);return !!saved&&saved.equals(record);})===true)));
   const rv=executions.sort((a,b)=>a.tx.lt<b.tx.lt?-1:1)[0];if(!rv)lpDelivered=false;else{currentPerpsRiskBoundary(rv,b,false);const rb=currentPerpsRiskBoundary(rv,b),lk=BigInt('0x'+beginCell().storeUint(1,16).storeUint(key,256).endCell().hash().toString('hex')),liability=rb.liabilities.get(lk),rvWallet=raw(rb.slots.get(0)?.wallet);check(liability&&liability.actionId===command.actionId&&liability.outcome===3&&rvWallet,'risk settlement accounting');
    const payment=provePerpsRiskPayment(rv,rvWallet,p.riskVault,p.owner,b,txs);check(payment.amount===liability.paid,'risk paid command');lpDelivered=liability.applied&&liability.paid===lp&&payment.delivered;
   }
  }else check(e.lpPayout===0n,'no unbacked LP payout');
  return effect(p,t,local.delivered&&lpDelivered?'confirmed':'accepted',local.amount+lp,generation,null);
 }catch(error){return error instanceof PerpsUndecodedEventError?{status:'unavailable',issue:'perps_event_undecoded:'+error.bodyHash}:{status:'unavailable'};}
}
export type PerpsTransferOrigin={role:'engine'|'risk-vault'|'owner';wallet:string;owner:string;recipient:string;transactionHash:string;lt:string;attemptBoc:string};
/** Exact original source debits causally downstream of the signed operation.
 * These authorize discovery only; a claim/mark never establishes delivery. */
export function inspectNativePerpsRecoveryOrigins(p:PerpsEvidenceRequest,b:NativePerpsProofBinding,evidence:readonly CurrentT3TransactionEvidence[]):PerpsTransferOrigin[]{
 try{
  const outcome=inspectNativePerpsEvidence(p,b,evidence);check(outcome.status!=='unavailable','operation authority');
  const txs=evidence.map(verifyCurrentT3Transaction),owner=one(txs.filter(t=>t.account===p.owner&&t.hash===p.dispatch.hash&&t.tx.lt.toString()===p.dispatch.lt));check(owner?.succeeded,'original dispatch');
  const body=currentT3Cell(p.bodyBoc),first=one(txs.filter(t=>t.account===(p.sourceWallet??p.engine)&&verifyCurrentT3MessageLink(owner,t)&&maybe(()=>{const m=input(t,p.owner);return m.body.equals(body)&&m.info.type==='internal'&&m.info.value.coins===BigInt(p.valueNano);})===true));check(first?.succeeded,'original first execution');const graph=reached(first,txs),origins:PerpsTransferOrigin[]=[];if(p.sourceWallet){const target=payoutTarget(first,decodeSpotTokenTransfer(body),b,p.owner,p.engine,txs);if(target)for(const hash of reached(target,txs))graph.add(hash);}
  if('transactionHash' in outcome){const terminal=txs.find(t=>t.hash===outcome.transactionHash),key=perpsPositionKey(Address.parse(p.owner),p.marketId),record=terminal?currentPerpsEngineBoundary(terminal,b).book.settlements.get(key):null;
   if(record){const saved=settlement(record);for(const v of txs)if(v.account===p.riskVault&&v.succeeded&&maybe(()=>matchesPerpsSettlementDelivery(input(v,p.engine).body,saved.body,Boolean(b.perps.walletRecordHash)))===true&&txs.some(t=>t.account===p.engine&&t.succeeded&&verifyCurrentT3MessageLink(t,v)&&maybe(()=>currentPerpsEngineBoundary(t,b,false).book.settlements.get(key)?.equals(record))===true))for(const hash of reached(v,txs))graph.add(hash);}
  }
  for(let round=0;round<16;round++){const beforeSize=graph.size;for(const t of txs){if(t.succeeded||!graph.has(t.hash))continue;const m=t.tx.inMessage;if(m?.info.type!=='internal'||m.info.bounced)continue;const holder=raw(m.info.src);if(holder!==p.engine&&holder!==p.riskVault)continue;const q=maybe(()=>decodeSpotTokenTransfer(m.body));if(!q||q.owner!==p.owner)continue;const next=individualDebtPayment(t,q,b,holder,p.owner,txs)?.debit;if(next)for(const hash of reached(next,txs))graph.add(hash);}if(graph.size===beforeSize)break;}
  for(const t of txs){if(!t.succeeded||!graph.has(t.hash))continue;
   const m=t.tx.inMessage;if(m?.info.type!=='internal'||m.info.bounced)continue;const from=raw(m.info.src),role=from===p.engine?'engine':from===p.riskVault?'risk-vault':from===p.owner&&t.hash===first.hash?'owner':null;if(!role)continue;
   const q=maybe(()=>decodeSpotTokenTransfer(m.body));if(!q||q.owner!==(role==='owner'?p.engine:p.owner)||q.amount<=0n)continue;
   if(role!=='owner'){const sender=one(txs.filter(v=>v.account===from&&v.succeeded&&graph.has(v.hash)&&verifyCurrentT3MessageLink(v,t)));check(sender,'holder source command');if(role==='engine'){currentPerpsEngineBoundary(sender,b,false);currentPerpsEngineBoundary(sender,b);}else{currentPerpsRiskBoundary(sender,b,false);currentPerpsRiskBoundary(sender,b);}}
   delta(t,b,from!, -q.amount);const message=one(t.tx.outMessages.values().filter(v=>v.info.type==='internal'&&v.body.bits.length>=32&&v.body.beginParse().preloadUint(32)===T3_OP.T3_WALLET_DELIVERY));check(message,'initial delivery');
   const originalAttempt=message.body.refs[0];
   const a=t3WalletAttemptFromCell(originalAttempt), nextId=readCurrentT3Wallet(currentT3ActiveState(t.before,b.perps.t3WalletHash).data).nextId;
   check(a.sentAt===t.tx.now,'original recovery send time');
   check(a.id===nextId&&a.originLt===t.tx.lt&&a.attempt===0n&&!a.burn&&raw(a.owner)===from&&raw(a.recipient)===q.owner&&a.amount===q.amount&&a.details.queryId===q.query&&raw(a.details.response)===q.response&&a.details.customPayload===null&&a.details.forwardValue===q.forwardValue&&either(a.details.forwardPayload.beginParse()).equals(q.payload),'initial claim authority');
   origins.push({role,wallet:t.account,owner:from!,recipient:q.owner,transactionHash:t.hash,lt:t.tx.lt.toString(),attemptBoc:originalAttempt.toBoc().toString('base64')});
  }
  check(origins.length<=32,'origin bound');return origins;
 }catch{return[];}
}


export function perpsRequestTrade(r: Pick<PerpsEvidenceRequest,'bodyBoc'|'sourceWallet'|'queryId'|'depositRaw'|'engine'|'owner'> & {validUntil?: number}) {
 const c = currentT3Cell(r.bodyBoc); const q = r.sourceWallet ? decodeSpotTokenTransfer(c) : null;
 if (q) check(q.query.toString() === r.queryId && q.amount.toString() === r.depositRaw && q.owner === r.engine && q.response === r.owner && q.custom === null && q.forwardValue > 0n, 'funding request');
 return decodePerpsTrade(q ? q.payload : c);
}
function validPerpsRequest(r: Omit<PerpsEvidenceRequest,'dispatch'> & {validUntil: number}) {
 try {
  for (const a of [r.owner,r.engine,r.riskVault,...(r.sourceWallet?[r.sourceWallet]:[])]) check(Address.parse(a).workChain===0 && Address.parse(a).toRawString()===a,'canonical request account');
  const t = perpsRequestTrade(r); const c = currentT3Cell(r.bodyBoc);
  check(c.hash().toString('hex') === r.bodyHash && digest(r.manifestHash) && Number.isSafeInteger(r.createdAt) && r.createdAt > 0, 'request identity');
  for (const n of [r.depositRaw,r.valueNano]) check(/^(0|[1-9]\d*)$/.test(n) && BigInt(n)<1n<<120n,'request amount');
  check(BigInt(r.valueNano)>0n && t.kind===r.kind && t.marketId===r.marketId && t.queryId.toString()===r.queryId && (t.gen?.toString()??null)===r.gen && r.validUntil<=t.deadline && r.validUntil>0,'request trade');
  return (r.sourceWallet!==null)===(BigInt(r.depositRaw)>0n) && (!r.sourceWallet||['open','increase','addMargin'].includes(r.kind)) && (!['open','addMargin'].includes(r.kind)||BigInt(r.depositRaw)>0n);
 } catch {return false;}
}
export function currentPerpsBindingFromManifest(m: import('../config/runtimeManifest').RuntimeReleaseManifest): NativePerpsProofBinding {
 const pin=(key:keyof typeof m.contracts)=>{const p=m.contracts[key];check(p,'manifest peer '+key);return{address:Address.parse(p.address),hash:p.codeHash};};
 const e=pin('PerpsEngine'),r=pin('RiskVault'),hub=pin('T3Hub'),t=m.tokens.find(t=>t.symbol==='T3');
 check(t && t.root===hub.address.toRawString() && t.masterCodeHash===hub.hash && t.walletCodeHash===m.templates.T3Wallet,'T3 manifest identity');
 return {network:m.network.slice(4),releaseId:m.releaseId,manifestHash:m.manifestHash,riskVaultHash:r.hash,proofCodeHash:m.templates.T3RecoveryProof,
  perps:{activityRelay:pin('FeeRouter').address,engine:e.address,engineHash:e.hash,governance:pin('Governance').address,feeSink:pin('FeeRouter').address,treasury:pin('Treasury').address,riskVault:r.address,
   t3Root:hub.address,t3MasterHash:hub.hash,t3WalletHash:t.walletCodeHash,walletRecordHash:m.templates.T3WalletRecord,debtAccountHash:m.templates.JettonOwedAccount,poolHash:m.templates.DlmmPool,markets:new Map(m.perpsMarkets.map(p=>[p.marketId,Address.parse(p.pool)])),launchPools:m.spotMarkets.map(s=>Address.parse(s.pool))}};
}

export { paid as proveCurrentPerpsPayment, payoutTarget as currentPerpsPayoutTarget, decodeSpotTokenTransfer as decodeCurrentPerpsTransfer, verifyCurrentT3MessageLink as currentPerpsMessageLink, reached as currentPerpsDescendants, settlement as currentPerpsSettlement, rvSettle as currentPerpsRiskSettlement };
export type { CurrentT3Transaction as CurrentPerpsTransaction };

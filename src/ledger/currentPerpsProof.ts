import { debtAccountAddress, debtAccountCode, readDebtAccount } from '../runtime/debtAccount';
import { readDebtJournal } from '../runtime/currentOwedState';
import { Address, beginCell, Cell, Dictionary, contractAddress, type Message } from '@ton/core';
import { currentPerpsSlotCodec, decodeNativePerpsState, decodeNativePerpsPosition, decodeNativePerpsPending, nativePerpsPositionKey, decodeNativePerpsTrade, perpsLaunchPoolsMatch, type PerpsBinding } from './currentPerpsState';
import { activeOrderAccount, orderCell as currentT3Cell, verifyOrderTransaction, type OrderTransactionEvidence as CurrentT3TransactionEvidence } from '../orders/evidence';
import { canonicalPhysicalMessage } from '../runtime/physicalEvidence';
import { currentT3WalletAddress, readCurrentRecordT3Wallet, readCurrentT3Wallet } from './currentT3State';
import { t3Attempt, t3PathRoot } from './currentT3Wire';
const T3_OP = { T3_WALLET_DELIVERY: 0x5433444c, T3_WALLET_RETRY: 0x54335759 };
export type PerpsEvidenceRequest = import('../runtime/perpsOperationEvidence').CurrentPerpsEvidenceRequest;
export type PerpsEffect = { status:'confirmed'|'refunded'|'rejected'|'accepted'; requestBodyHash:string; transactionHash:string; amountRaw:string; gen:string|null; reason:number|null };
export type PerpsEvidence = PerpsEffect | {status:'pending'|'unavailable'};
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
const messageHashes = new WeakMap<object, {
    incoming: string | null;
    outgoing: Set<string>;
}>();
function cachedMessages(t: CurrentT3Transaction) { let value = messageHashes.get(t); if (!value) {
    value = { incoming: t.incoming ? canonicalPhysicalMessage(t.incoming).hash().toString('hex') : null, outgoing: new Set(t.outgoing.values().map(c => canonicalPhysicalMessage(c).hash().toString('hex'))) };
    messageHashes.set(t, value);
} return value; }
function verifyCurrentT3MessageLink(a: CurrentT3Transaction, b: CurrentT3Transaction) { if (b.tx.lt <= a.tx.lt)
    return false; const incoming = cachedMessages(b).incoming; return incoming !== null && cachedMessages(a).outgoing.has(incoming); }
const walletStorageCache=new WeakMap<Cell,ReturnType<typeof readCurrentT3Wallet>>();
function readT3WalletStorage(c: Cell) { let s = walletStorageCache.get(c);if(!s){s=readCurrentT3Wallet(c);walletStorageCache.set(c,s);} return { ...s, owner: Address.parse(s.owner), master: Address.parse(s.master), proofCodeHash: BigInt('0x' + s.proofCodeHash), count: s.nextId }; }
function t3WalletAttemptFromCell(c: Cell, recordWallet = false) { const a = t3Attempt(c, recordWallet); return { ...a, owner: Address.parse(a.owner), recipient: Address.parse(a.recipient), details: { queryId: a.queryId, response: a.response ? Address.parse(a.response) : null, forwardValue: a.forwardValue, forwardPayload: a.forwardPayload, customPayload: a.customPayload } }; }
function t3WalletAttemptToCell(a: ReturnType<typeof t3WalletAttemptFromCell>) { return a.cell; }
function readT3WalletRecord(c: Cell) { const s = c.beginParse(); check(!c.isExotic, 'wallet record'); const failed = s.loadBit(), cancelled = s.loadBit(), attempt = t3WalletAttemptFromCell(s.loadRef()); s.endParse(); return { failed, cancelled, attempt }; }
function verifyT3Witness(c: Cell, id: bigint, p: Cell, root: bigint) { return t3PathRoot(id, c, p) === root; }
function decodeSpotTokenTransfer(c: Cell) { check(!c.isExotic, 'transfer body'); const s = c.beginParse(); check(s.loadUint(32) === 0x0f8a7ea5, 'TEP74 transfer'); const query = s.loadUintBig(64), amount = s.loadCoins(), owner = s.loadAddress().toRawString(), response = s.loadMaybeAddress()?.toRawString() ?? null, custom = s.loadMaybeRef(), forwardValue = s.loadCoins(), payload = either(s); return { query, amount, owner, response, custom, forwardValue, payload }; }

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
const engineStateCache=new WeakMap<Cell,ReturnType<typeof decodeNativePerpsState>>();
export function readBoundCurrentPerpsEngine(data:Cell,b:NativePerpsProofBinding){
 let s=engineStateCache.get(data);if(!s){s=decodeNativePerpsState(data);engineStateCache.set(data,s);}const p=b.perps;
 check(s.governance.equals(p.governance)&&s.peers.feeSink.equals(p.feeSink)&&s.peers.treasury.equals(p.treasury)&&s.peers.riskVault.equals(p.riskVault)&&s.peers.riskBucketId===1&&perpsLaunchPoolsMatch(s,p)&&s.ledger.slots.size===1&&s.ledger.slots.get(0)?.master.equals(p.t3Root),'engine peers');
 for(const [id,m]of s.book.markets)check(p.markets.get(id)?.equals(m.pool),'market pin');return s;
}
const cellCodec={serialize(){throw Error('read only');},parse(s:any){return s.loadRef() as Cell;}};
export function currentPerpsRiskBoundary(t:CurrentT3Transaction,b:NativePerpsProofBinding,after=true){
 check(t.account===raw(b.perps.riskVault),'risk account');const a=currentT3ActiveState(after?t.after:t.before,b.riskVaultHash);check(a.splitDepth===null,'risk split depth');return decodeNativePerpsRiskState(a.data,b);
}
export function decodeNativePerpsRiskState(data:Cell,b:NativePerpsProofBinding){
 const s=data.beginParse();check(s.loadAddress().equals(b.perps.governance),'risk governance');s.loadBit();check(s.loadAddress().equals(b.perps.treasury),'risk treasury');
 check(!data.isExotic,'ordinary risk state');
 const managed=s.loadRef().beginParse(),slots=managed.loadDict(Dictionary.Keys.Uint(8),currentPerpsSlotCodec),owedRoot=managed.loadMaybeRef();
 const debtJournal = managed.remainingBits === 321 ? readDebtJournal(managed, owedRoot, slots) : null;
 const owed = debtJournal ? null : owedRoot;
 managed.loadDict(Dictionary.Keys.Uint(8),cellCodec);managed.endParse();check(!s.loadRef().isExotic,'ordinary risk sweeps');
 const buckets=s.loadDict(Dictionary.Keys.Uint(16),{serialize(){throw Error('read only');},parse(q){const controller=q.loadAddress(),payoutHook=q.loadAddress(),floor=q.loadCoins(),c=q.loadRef();check(!c.isExotic&&controller.workChain===0&&payoutHook.workChain===0,'bucket identities');q.endParse();const v=c.beginParse(),value={controller,payoutHook,floor,locked:v.loadCoins(),reserved:v.loadCoins(),notional:v.loadCoins()};v.endParse();return value;}});
 const liabilities=s.loadDict(Dictionary.Keys.BigUint(256),{serialize(){throw Error('read only');},parse(q){const value={notional:q.loadCoins(),reserved:q.loadCoins(),actionId:q.loadUintBig(64),outcome:q.loadUint(8),reason:q.loadUint(16),paid:q.loadCoins(),applied:q.loadBit(),at:q.loadUint(32),deposit:q.loadCoins()};q.endParse();return value;}}),count=s.loadUint(16);
 const relay=s.loadAddress();s.endParse();
 check(relay.equals(b.perps.activityRelay),'risk activity relay');
 const bucket=buckets.get(1);check(bucket?.controller.equals(b.perps.engine)&&bucket.payoutHook.equals(b.perps.engine)&&slots.size===1&&slots.get(0)?.master.equals(b.perps.t3Root)&&!slots.get(0)?.optional&&count===liabilities.size&&count<=16384,'risk bucket or ledger');return{slots,owed,debtJournal,buckets,liabilities};
}
function balance(t:CurrentT3Transaction,b:NativePerpsProofBinding,owner:string,after:boolean){
 const shard=after?t.after:t.before;if(!shard.account||shard.account.storage.state.type==='uninit')return 0n;
 const a=currentT3ActiveState(shard,b.perps.t3WalletHash), recordWallet=Boolean(b.perps.walletRecordHash);
 const s=recordWallet ? readCurrentRecordT3Wallet(a.data) : readCurrentT3Wallet(a.data);
 check(a.splitDepth===null && s.owner===owner && s.master===raw(b.perps.t3Root) && s.proofCodeHash===b.proofCodeHash, 'T3 wallet identity');
 check(currentT3WalletAddress(Address.parse(owner), b.perps.t3Root, s.proofCodeHash, a.code, recordWallet)===t.account, 'canonical wallet');
 return s.balance;
}
function delta(t:CurrentT3Transaction,b:NativePerpsProofBinding,owner:string,n:bigint){check(t.succeeded&&t.after.account?.storage.state.type==='active'&&balance(t,b,owner,true)-balance(t,b,owner,false)===n,'physical T3 delta');}
function delivery(source:CurrentT3Transaction,target:CurrentT3Transaction,request:ReturnType<typeof decodeSpotTokenTransfer>,b:NativePerpsProofBinding,from:string,to:string){
 check(verifyCurrentT3MessageLink(source,target),'delivery link');const s=input(target,source.account).body.beginParse();check(s.loadUint(32)===T3_OP.T3_WALLET_DELIVERY,'T3 delivery');const a=t3WalletAttemptFromCell(s.loadRef(),Boolean(b.perps.walletRecordHash));s.endParse();
 check(!b.perps.walletRecordHash || a.sentAt===source.tx.now,'original T3 send time');
 check(!a.burn&&a.originLt===source.tx.lt&&a.attempt===0n&&raw(a.owner)===from&&raw(a.recipient)===to&&a.amount===request.amount&&a.details.queryId===request.query&&raw(a.details.response)===request.response&&a.details.forwardValue===request.forwardValue&&a.details.customPayload===null&&either(a.details.forwardPayload.beginParse()).equals(request.payload),'exact delivery terms');delta(source,b,from,-request.amount);delta(target,b,to,request.amount);return target;
}
/** Identify a release-pinned recovery child from its original deployment message. */
export function perpsRecoveryChild(message: Message | null | undefined, issuers: readonly string[],
 wallets: readonly string[], debtHash?: string, recordHash?: string, owner?: string) {
 if (message?.info.type !== 'internal' || message.info.bounced || !message.init?.code || !message.init.data ||
     message.body.isExotic || message.body.bits.length < 32) return null;
 const sender = message.info.src.toRawString(), opcode = message.body.beginParse().preloadUint(32);
 const codeHash = opcode === 0x4f574f50 && issuers.includes(sender) ? debtHash
   : opcode === 0x54335846 && wallets.includes(sender) ? recordHash : undefined;
 if (!codeHash || message.init.code.hash().toString('hex') !== codeHash ||
     !message.info.dest.equals(contractAddress(0, message.init))) return null;
 if (owner) {
  const body = message.body.beginParse();
  body.skip(32);
  if (opcode === 0x4f574f50) {
   body.skip(64);
   const debt = body.loadRef().beginParse();
   debt.skip(8);
   if (debt.loadAddress().toRawString() !== owner) return null;
  } else {
   const attempt = t3WalletAttemptFromCell(body.loadRef(), true);
   if (raw(attempt.owner) !== owner && raw(attempt.recipient) !== owner) return null;
  }
 }
 return {account: message.info.dest.toRawString(), codeHash};
}
function reached(first:CurrentT3Transaction,txs:CurrentT3Transaction[]){const seen=new Set([first.hash]);for(const t of [...txs].sort((a,b)=>a.tx.lt<b.tx.lt?-1:1))if(!seen.has(t.hash)&&txs.some(a=>seen.has(a.hash)&&a.tx.lt<t.tx.lt&&verifyCurrentT3MessageLink(a,t)))seen.add(t.hash);return seen;}
export function decodeNativePerpsEvent(c:Cell){check(!c.isExotic,'ordinary event');const s=c.beginParse();check(s.loadUint(32)===0x50584556,'PX_EVENT');const e={kind:s.loadUint(8),reason:s.loadUint(16),owner:s.loadAddress(),marketId:s.loadUint(32),queryId:s.loadUintBig(64)},d=s.loadRef().beginParse();s.endParse();const detail={size:d.loadIntBig(128),fill:d.loadCoins(),marginDelta:d.loadIntBig(128),fee:d.loadCoins(),lpPayout:d.loadCoins(),unpaidLoss:d.loadCoins()};d.endParse();check(e.kind>=1&&e.kind<=11&&e.reason<=10,'event bounds');return{...e,...detail};}
function effect(p:PerpsEvidenceRequest,t:CurrentT3Transaction,status:PerpsEffect['status'],amount:bigint,gen:bigint|null,reason:number|null):PerpsEffect{return{status,requestBodyHash:p.bodyHash,transactionHash:t.hash,amountRaw:amount.toString(),gen:gen&&gen>0n?gen.toString():null,reason};}
const position=(s:ReturnType<typeof currentPerpsEngineBoundary>,key:bigint)=>{const c=s.book.positions.get(key);return c?decodeNativePerpsPosition(c,key):null;};
const equalCell=(a:Cell|undefined,b:Cell|undefined)=>a&&b?a.equals(b):!a&&!b;
function payoutTarget(source:CurrentT3Transaction,request:ReturnType<typeof decodeSpotTokenTransfer>,b:NativePerpsProofBinding,from:string,to:string,txs:CurrentT3Transaction[],used?:Set<string>):CurrentT3Transaction|null{
 used?.add(source.hash);if(!source.succeeded)return null;
 const direct=one(txs.filter(t=>maybe(()=>!!delivery(source,t,request,b,from,to))===true));if(direct){used?.add(direct.hash);return direct;}
 delta(source,b,from,-request.amount);
 const message=one(source.tx.outMessages.values().filter(m=>m.info.type==='internal'&&m.body.bits.length>=32&&m.body.beginParse().preloadUint(32)===T3_OP.T3_WALLET_DELIVERY));if(!message)return null;
 const first = message.body.refs[0], terms = first.refs[0];
 const original = t3WalletAttemptFromCell(first, !!b.perps.walletRecordHash);
 check(original.originLt===source.tx.lt&&original.attempt===0n&&!original.burn&&raw(original.owner)===from&&raw(original.recipient)===to&&original.amount===request.amount&&original.details.queryId===request.query&&raw(original.details.response)===request.response&&original.details.customPayload===null&&original.details.forwardValue===request.forwardValue&&either(original.details.forwardPayload.beginParse()).equals(request.payload),'original payout attempt');
 if (b.perps.walletRecordHash) {
  check(original.sentAt === source.tx.now, 'original record send time');
  const results = txs.flatMap(retry => {
   const target = maybe(() => {
    const command = input(retry).body.beginParse();
    check(retry.succeeded && retry.tx.lt > source.tx.lt && command.loadUint(32) === 0x54335852, 'record retry');
    check(command.loadRef().equals(terms) && raw(command.loadAddress()) === to, 'original retry terms');
    command.endParse();
    const before = currentT3ActiveState(retry.before, b.perps.walletRecordHash!);
    const after = currentT3ActiveState(retry.after, b.perps.walletRecordHash!);
    const wallet = Address.parse(source.account);
    const initial = beginCell().storeAddress(wallet).storeUint(original.id,64).storeUint(0,2)
      .storeUint(0,64).storeUint(original.originLt,64).storeUint(0,256).storeUint(0,16).storeUint(0,32).endCell();
    check(raw(contractAddress(0,{code:before.code,data:initial})) === retry.account, 'original record address');
    const number = (data:Cell, phase:number) => {
     const state = data.beginParse();
     check(state.loadAddress().equals(wallet) && state.loadUintBig(64) === original.id && state.loadUint(2) === phase, 'record identity and phase');
     const n = state.loadUintBig(64);
     check(state.loadUintBig(64) === original.originLt && state.loadUintBig(256) === BigInt('0x'+terms.hash().toString('hex')), 'record terms commitment');
     state.loadUint(16); state.loadUint(32); state.endParse();
     return n;
    };
    const next = number(after.data,2);
    check(number(before.data,1) + 1n === next, 'retry sequence');
    const dispatch = one(txs.filter(t => t.account === source.account && t.succeeded && verifyCurrentT3MessageLink(retry,t)));
    check(dispatch, 'retry wallet execution');
    const body = input(dispatch,retry.account).body.beginParse();
    check(body.loadUint(32) === 0x54335750,'record wallet dispatch');
    const attempt = body.loadRef(); body.endParse();
    const a = t3WalletAttemptFromCell(attempt,true);
    check(a.id === original.id && a.originLt === original.originLt && a.attempt === next && a.sentAt === retry.tx.now && attempt.refs[0].equals(terms), 'dispatched successor');
    delta(dispatch,b,from,0n);
    const delivery = beginCell().storeUint(T3_OP.T3_WALLET_DELIVERY,32).storeRef(attempt).endCell();
    const credited = one(txs.filter(t => maybe(() => {
     check(verifyCurrentT3MessageLink(dispatch,t) && input(t,source.account).body.equals(delivery), 'retried wallet delivery');
     delta(t,b,to,request.amount); return true;
    }) === true));
    if (!credited) return null;
    used?.add(retry.hash); used?.add(dispatch.hash); used?.add(credited.hash);
    return credited;
   });
   return target ? [target] : [];
  });
  return one(results);
 }
 for(const t of txs){if(t.account!==source.account||t.tx.lt<=source.tx.lt)continue;const target=maybe(()=>{
  const s=input(t).body.beginParse();check(s.loadUint(32)===T3_OP.T3_WALLET_RETRY,'retry command');const record=s.loadRef(),proof=s.loadRef(),recipient=s.loadAddress();s.endParse();const r=readT3WalletRecord(record),a=r.attempt,w=readT3WalletStorage(currentT3ActiveState(t.before,b.perps.t3WalletHash).data);
  delta(t,b,from,0n);check(r.failed&&!r.cancelled&&a.id===original.id&&a.originLt===original.originLt&&t3WalletAttemptToCell(a).refs[0].equals(terms)&&raw(recipient)===to&&a.id<w.count&&verifyT3Witness(record,a.id,proof,w.root),'fixed retry witness');
  return one(txs.filter(target=>maybe(()=>{check(verifyCurrentT3MessageLink(t,target),'retry link');const s=input(target,source.account).body.beginParse();check(s.loadUint(32)===T3_OP.T3_WALLET_DELIVERY,'retry delivery');const n=t3WalletAttemptFromCell(s.loadRef());s.endParse();check(n.id===a.id&&n.originLt===a.originLt&&n.attempt===a.attempt+1n&&t3WalletAttemptToCell(n).refs[0].equals(terms),'retry terms');delta(target,b,to,request.amount);return true;})===true));
 });if(target){used?.add(t.hash);used?.add(target.hash);return target;}}
 return null;
}
function payout(...args:Parameters<typeof payoutTarget>){return !!payoutTarget(...args);}
function holderOwed(t:CurrentT3Transaction,b:NativePerpsProofBinding,holder:string,owner:string,after:boolean){
 const root=holder===raw(b.perps.engine)?currentPerpsEngineBoundary(t,b,after).ledger.owed:currentPerpsRiskBoundary(t,b,after).owed;return nativePerpsOwed(root,owner);
}
export function nativePerpsOwed(root:Cell|null,owner:string){
 if(!root)return 0n;
 const books=Dictionary.loadDirect(Dictionary.Keys.Uint(8),{serialize(){throw Error('read only');},parse(s){const total=s.loadCoins(),count=s.loadUint(16),entries=s.loadDict(Dictionary.Keys.Address(),Dictionary.Values.BigVarUint(4));s.loadMaybeRef();s.endParse();check(count===entries.size,'owed entry count');return{total,entries};}},root);
 return books.get(0)?.entries.get(Address.parse(owner))??0n;
}
function findOwedClaim(source:CurrentT3Transaction,request:ReturnType<typeof decodeSpotTokenTransfer>,b:NativePerpsProofBinding,holder:string,owner:string,txs:CurrentT3Transaction[],used?:Set<string>){
 used?.add(source.hash);
 if(source.succeeded)return null;
 const before=source.before.account?.storage.state,after=source.after.account?.storage.state;
 if(before?.type==='frozen')check(after?.type==='frozen'&&before.stateHash===after.stateHash,'frozen source preserved');else check(balance(source,b,holder,true)===balance(source,b,holder,false),'refused source did not debit');
 const bounce=one(txs.filter(t=>t.account===holder&&t.succeeded&&verifyCurrentT3MessageLink(source,t)&&t.tx.inMessage?.info.type==='internal'&&t.tx.inMessage.info.bounced&&maybe(()=>holderOwed(t,b,holder,owner,true)-holderOwed(t,b,holder,owner,false)===request.amount)===true));if(!bounce)return null;
 used?.add(bounce.hash);let previous=bounce;
 for(const t of txs.filter(t=>t.account===holder&&t.tx.lt>bounce.tx.lt).sort((a,b)=>a.tx.lt<b.tx.lt?-1:1)){
  used?.add(t.hash);check(t.tx.prevTransactionLt===previous.tx.lt&&t.tx.prevTransactionHash===BigInt('0x'+previous.hash),'continuous owed liability history');previous=t;
  const before=holderOwed(t,b,holder,owner,false),after=holderOwed(t,b,holder,owner,true);if(after>=before)continue;
  const s=input(t).body.beginParse();check(s.loadUint(32)===0x434c4d4a,'owed claim');const query=s.loadUintBig(64);check(s.loadUint(8)===0&&raw(s.loadAddress())===owner,'owed owner');s.endParse();check(t.succeeded&&after===0n&&before>=request.amount,'whole owed debit');
  const wallet=raw(holder===raw(b.perps.engine)?currentPerpsEngineBoundary(t,b).ledger.slots.get(0)?.wallet:currentPerpsRiskBoundary(t,b).slots.get(0)?.wallet);check(wallet,'owed wallet');return{t,wallet,before,query};
 }
 return null;
}
/** Follow one bounced transfer into its individual debt, then require the physical owner credit. */
function individualDebtPayment(
 source:CurrentT3Transaction, request:ReturnType<typeof decodeSpotTokenTransfer>, b:NativePerpsProofBinding,
 holder:string, owner:string, txs:CurrentT3Transaction[],used?:Set<string>
) {
 const who = Address.parse(holder);
 const journal = (t:CurrentT3Transaction, after:boolean) => {
  const state = holder===raw(b.perps.engine) ? currentPerpsEngineBoundary(t,b,after).ledger : currentPerpsRiskBoundary(t,b,after);
  check(state.debtJournal,'individual debt ledger');
  return state.debtJournal;
 };
 const commit = (id:bigint, head:bigint, entry:Cell|null) =>
  BigInt('0x'+beginCell().storeUint(id,64).storeUint(head,256).storeMaybeRef(entry).endCell().hash().toString('hex'));
 const bounce = one(txs.filter(t=>t.account===holder && t.succeeded && verifyCurrentT3MessageLink(source,t)
  && t.tx.inMessage?.info.type==='internal' && t.tx.inMessage.info.bounced));
 if (!bounce) return null;
 const before=journal(bounce,false), after=journal(bounce,true), id=before.nextId;
 const open = one(txs.filter(t=>t.succeeded && verifyCurrentT3MessageLink(bounce,t)
  && maybe(()=>input(t,holder).body.beginParse().loadUint(32)===0x4f574f50)===true));
 if(!open) return null;
 const opening=input(open,holder), code=opening.init?.code;
 if(!code) return null;
 const codeHash=code.hash().toString('hex'), holderHash=holder===raw(b.perps.engine)?b.perps.engineHash:b.riskVaultHash;
 if (b.perps.debtAccountHash) check(codeHash===b.perps.debtAccountHash,'release debt code');
 const pinned=debtAccountCode(currentT3ActiveState(bounce.after,holderHash).code,codeHash);
 check(raw(debtAccountAddress(who,id,pinned))===open.account,'issued debt address');
 const message=opening.body.beginParse();message.loadUint(32);check(message.loadUintBig(64)===id,'issued debt id');
 const entry=message.loadRef();message.endParse();
 const state=(t:CurrentT3Transaction,after:boolean)=>readDebtAccount(currentT3ActiveState(after?t.after:t.before,codeHash).data,who,id);
 const issued=state(open,true),debt=issued.debt;
 const payload=request.payload.bits.length===32&&request.payload.refs.length===1&&request.payload.beginParse().preloadUint(32)===0x4a434c52
  ? request.payload.refs[0] : request.payload;
 check(issued.phase===1&&debt&&debt.cell.equals(entry)&&debt.slot===0&&raw(debt.owner)===owner
  &&debt.amount===request.amount&&debt.queryId===request.query&&debt.forward>0n&&debt.forward>=request.forwardValue&&debt.payload.equals(payload),'original issued payout');
 check(after.nextId===id+1n&&(after.totals.get(0)??0n)-(before.totals.get(0)??0n)===debt.amount
  &&after.journal===commit(id,before.journal,entry),'issuance commitment');
 const marker=beginCell().storeUint(0x4a434c52,32).storeRef(debt.payload).endCell();
 for(const payment of txs) {
  const credit=maybe(()=>{
   check(payment.account===holder&&payment.succeeded,'debt holder payment');
   const cmd=input(payment,open.account).body.beginParse();
   check(cmd.loadUint(32)===0x4f575059&&cmd.loadUintBig(64)===id,'owed pay');
   const response=cmd.loadAddress().toRawString();check(cmd.loadRef().equals(entry),'original debt entry');cmd.endParse();
   const claim=one(txs.filter(t=>t.account===open.account&&t.succeeded&&t.tx.lt>open.tx.lt&&verifyCurrentT3MessageLink(t,payment)));
   check(claim,'individual claim');
   const openDebt=state(claim,false),claimedDebt=state(claim,true);
   check(openDebt.phase===1&&claimedDebt.phase===2&&openDebt.debt?.cell.equals(entry)&&claimedDebt.debt?.cell.equals(entry),'individual claim transition');
   const pre=journal(payment,false),post=journal(payment,true);
   check(pre.nextId>id&&pre.nextId===post.nextId&&(pre.totals.get(0)??0n)-(post.totals.get(0)??0n)===debt.amount&&post.journal===commit(id,pre.journal,null),'debt payment journal');
   const transfer=one(payment.tx.outMessages.values().filter(m=>m.info.type==='internal'&&!m.info.bounced&&raw(m.info.src)===holder&&raw(m.info.dest)===source.account&&maybe(()=>{
    const q=decodeSpotTokenTransfer(m.body);
    return q.owner===owner&&q.response===response&&q.query===debt.queryId&&q.amount===debt.amount&&q.custom===null&&q.forwardValue===debt.forward&&q.payload.equals(marker);
   })===true));
   check(transfer,'debt wallet transfer');
   const debit=one(txs.filter(t=>t.account===source.account&&t.succeeded&&verifyCurrentT3MessageLink(payment,t)&&maybe(()=>input(t,holder).body.equals(transfer.body))===true));
   check(debit,'debt wallet debit');
   const credited=payoutTarget(debit,decodeSpotTokenTransfer(transfer.body),b,holder,owner,txs,used);
   check(credited,'debt owner credit');
   for (const t of [bounce,open,claim,payment,debit,credited]) used?.add(t.hash);
   return {debit,credited};
  });
  if(credit)return credit;
 }
 return null;
}
function recoveredOwed(source:CurrentT3Transaction,request:ReturnType<typeof decodeSpotTokenTransfer>,b:NativePerpsProofBinding,holder:string,owner:string,txs:CurrentT3Transaction[],depth:number,used?:Set<string>):{delivered:boolean;cash:CurrentPerpsCashLeg[]}{
 if (b.perps.walletRecordHash) {
  const result=individualDebtPayment(source,request,b,holder,owner,txs,used);
  return {delivered:!!result,cash:result?[currentPerpsCash(result.debit,result.credited,holder,owner,request.amount,owner)]:[]};
 }
 if(depth>16)return {delivered:false,cash:[] as CurrentPerpsCashLeg[]};const claim=findOwedClaim(source,request,b,holder,owner,txs,used);if(!claim)return {delivered:false,cash:[] as CurrentPerpsCashLeg[]};const{t,wallet,before,query}=claim;const p=paid(t,wallet,holder,owner,query,beginCell().storeUint(0x4a434c52,32).endCell(),b,txs,depth+1,used);check(p.amount===before,'owed aggregate payout');return {delivered:p.delivered,cash:p.cash.map(leg=>({...leg,aggregateOwed:true}))};
}
function transfers(t:CurrentT3Transaction,wallet:string,from:string,to:string,query:bigint,marker:Cell,response=to){
 return t.tx.outMessages.values().flatMap(m=>{if(m.info.type!=='internal'||m.info.bounced||raw(m.info.dest)!==wallet||raw(m.info.src)!==from)return[];const q=maybe(()=>decodeSpotTokenTransfer(m.body));return q&&q.owner===to&&q.response===response&&q.query===query&&q.custom===null&&q.forwardValue===0n&&q.payload.equals(marker)?[{m,q}]:[];});
}
export type CurrentPerpsCashLeg={direction:'in'|'out';amountRaw:string;ownerTransaction:string;debitTransaction:string;creditTransaction:string;wallet:string;otherOwner:string;aggregateOwed:boolean};
export function currentPerpsCash(source:CurrentT3Transaction,target:CurrentT3Transaction,from:string,to:string,amount:bigint,owner:string):CurrentPerpsCashLeg {
 const direction=from===owner?'out':'in',wallet=direction==='out'?source:target;
 return{direction,amountRaw:amount.toString(),ownerTransaction:wallet.hash,debitTransaction:source.hash,creditTransaction:target.hash,wallet:wallet.account,otherOwner:direction==='out'?to:from,aggregateOwed:false};
}
function paid(t:CurrentT3Transaction,wallet:string,from:string,to:string,query:bigint,marker:Cell,b:NativePerpsProofBinding,txs:CurrentT3Transaction[],depth=0,used?:Set<string>,response=to):{amount:bigint;delivered:boolean;cash:CurrentPerpsCashLeg[]}{
 used?.add(t.hash);const commands=transfers(t,wallet,from,to,query,marker,response);check(commands.length<=1,'unique payment');if(!commands.length)return{amount:0n,delivered:true,cash:[]};const{m,q}=commands[0];
 const source=one(txs.filter(s=>s.account===wallet&&verifyCurrentT3MessageLink(t,s)&&maybe(()=>input(s,from).body.equals(m.body))===true));
 if(!source)return{amount:q.amount,delivered:false,cash:[]};
 used?.add(source.hash);if(!source.succeeded)return{amount:q.amount,...recoveredOwed(source,q,b,from,to,txs,depth,used)};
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
 return paid(execution, wallet, vault, owner, 0n, marker.endCell(), binding, transactions, 0, used, response);
}
function rvSettle(c:Cell){const s=c.beginParse();check(s.loadUint(32)===0x52565354,'RVST');const v={actionId:s.loadUintBig(64),bucket:s.loadUint(16),key:s.loadUintBig(256),payout:s.loadCoins(),notional:s.loadCoins(),reserved:s.loadCoins(),recipient:s.loadAddress()};s.endParse();return v;}
export function inspectNativePerpsEvidence(p:PerpsEvidenceRequest,b:NativePerpsProofBinding,evidence:readonly CurrentT3TransactionEvidence[]):PerpsEvidence{
 try{
  check(exact(p,['network','releaseId','manifestHash','owner','engine','riskVault','kind','marketId','queryId','gen','depositRaw','sourceWallet','bodyBoc','bodyHash','valueNano','createdAt','dispatch'])&&exact(p.dispatch,['lt','hash','valueNano']),'request shape');
  const trade=perpsRequestTrade({...p,validUntil:1}),{dispatch,...saved}=p;check(validPerpsRequest({...saved,validUntil:trade.deadline})&&p.network===b.network&&p.releaseId===b.releaseId&&p.manifestHash===b.manifestHash&&p.engine===raw(b.perps.engine)&&p.riskVault===raw(b.perps.riskVault)&&digest(b.riskVaultHash)&&digest(b.proofCodeHash),'request release');
  check(digest(dispatch.hash)&&/^[1-9]\d*$/.test(dispatch.lt)&&dispatch.valueNano===p.valueNano&&evidence.length<=256,'dispatch bounds');
  const txs=evidence.map(verifyCurrentT3Transaction);check(new Set(txs.map(t=>t.hash)).size===txs.length,'duplicate originals');
  const owner=one(txs.filter(t=>t.account===p.owner&&t.hash===dispatch.hash&&t.tx.lt.toString()===dispatch.lt));if(!owner)return{status:'pending'};check(owner.succeeded,'owner execution');
  const body=currentT3Cell(p.bodyBoc),first=one(txs.filter(t=>t.account===(p.sourceWallet??p.engine)&&verifyCurrentT3MessageLink(owner,t)&&maybe(()=>{const m=input(t,p.owner);return m.body.equals(body)&&m.info.type==='internal'&&m.info.value.coins===BigInt(p.valueNano);})===true));if(!first)return{status:'pending'};
  if(!first.succeeded)return{status:'pending'};const graph=reached(first,txs);let intake=first;
  if(p.sourceWallet){const q=decodeSpotTokenTransfer(body),recipient=payoutTarget(first,q,b,p.owner,p.engine,txs);if(!recipient)return{status:'pending'};for(const hash of reached(recipient,txs))graph.add(hash);
   const rows=txs.filter(t=>t.account===p.engine&&verifyCurrentT3MessageLink(recipient,t)&&maybe(()=>{const s=input(t,recipient.account).body.beginParse();check(s.loadUint(32)===0x7362d09c&&s.loadUintBig(64)===q.query&&s.loadCoins()===q.amount&&raw(s.loadAddress())===p.owner,'funding notification');return either(s).equals(q.payload);})===true);const chosen=one(rows);if(!chosen)return{status:'pending'};intake=chosen;
  }
  if(!intake.succeeded)return{status:'pending'};const initial=currentPerpsEngineBoundary(intake,b,false),started=currentPerpsEngineBoundary(intake,b),key=nativePerpsPositionKey(Address.parse(p.owner),p.marketId),query=BigInt(p.queryId),deposit=BigInt(p.depositRaw);
  const events=txs.filter(t=>t.account===p.engine&&t.succeeded&&graph.has(t.hash)).flatMap(t=>t.tx.outMessages.values().flatMap(m=>{if(m.info.type!=='external-out'||raw(m.info.src)!==p.engine)return[];const e=maybe(()=>decodeNativePerpsEvent(m.body));return e&&raw(e.owner)===p.owner&&e.marketId===p.marketId&&e.queryId===query&&e.kind<=8?[{t,e}]:[];}));
  const terminal=one(events);if(!terminal){
   if(p.sourceWallet&&events.length===0&&equalCell(initial.book.positions.get(key),started.book.positions.get(key))&&equalCell(initial.book.pendings.get(key),started.book.pendings.get(key))){const wallet=raw(started.ledger.slots.get(0)?.wallet);check(wallet,'intake refund wallet');const refund=paid(intake,wallet,p.engine,p.owner,query,Cell.EMPTY,b,txs);if(refund.amount===deposit)return effect(p,intake,refund.delivered?'refunded':'accepted',deposit,p.gen===null?null:BigInt(p.gen),null);}
   return{status:'pending'};
  }
  const{t,e}=terminal,before=currentPerpsEngineBoundary(t,b,false),after=currentPerpsEngineBoundary(t,b),old=position(before,key),next=position(after,key),expected={open:1,increase:2,addMargin:3,removeMargin:4,close:5,funding:7}[p.kind];
  check(e.kind===8||e.kind===expected,'operation outcome');check(e.size===(next?.size??0n)&&e.marginDelta===(next?.margin??0n)-(old?.margin??0n)&&e.fee===after.book.feesAccrued-before.book.feesAccrued,'event/state agreement');
  const pending=started.book.pendings.get(key),prior=pending?decodeNativePerpsPending(pending):null;
  if(p.kind==='open'||p.kind==='increase'){
   check(prior&&raw(prior.owner)===p.owner&&prior.queryId===query&&prior.marketId===p.marketId&&prior.deposit===deposit&&prior.terms.size===trade.size&&prior.terms.limit===trade.limit&&prior.terms.deadline===trade.deadline&&prior.terms.gen===(p.gen===null?prior.nonce:BigInt(p.gen)),'original pending');
   const current=before.book.pendings.get(key);check(current&&decodeNativePerpsPending(current).nonce===prior.nonce&&!after.book.pendings.has(key),'pending consumed');
  }
  const generation=next?.gen??old?.gen??(p.gen===null?prior?.terms.gen??null:BigInt(p.gen));
  if(e.kind===8){check(e.reason>=1&&equalCell(before.book.positions.get(key),after.book.positions.get(key)),'refusal preserves position');if(deposit===0n)return effect(p,t,'rejected',0n,generation,e.reason);
   const wallet=raw(after.ledger.slots.get(0)?.wallet);check(wallet,'refund wallet');const refund=paid(t,wallet,p.engine,p.owner,query,Cell.EMPTY,b,txs);check(refund.amount===deposit,'exact deposit refund');return effect(p,t,refund.delivered?'refunded':'accepted',deposit,generation,e.reason);
  }
  check(e.reason===0,'successful reason');
  if(p.kind==='open'||p.kind==='increase'){
   check(next&&next.gen===prior!.terms.gen&&next.size===(old?.size??0n)+trade.size!,'committed position');
   const rv=one(txs.filter(r=>r.account===p.riskVault&&r.succeeded&&graph.has(r.hash)&&verifyCurrentT3MessageLink(r,t)));check(rv,'risk target execution');
   const s=input(t,p.riskVault).body.beginParse();check(s.loadUint(32)===0x52565441&&s.loadUintBig(64)===prior!.nonce&&s.loadUint(16)===1&&s.loadUintBig(256)===key&&s.loadUint(8)===1&&s.loadUint(16)===0&&s.loadCoins()===next.entryNotional&&s.loadCoins()===next.counterparty.reserved,'risk answer');
   if (b.perps.walletRecordHash) check(raw(s.loadAddress())===p.owner,'risk answer payer');
   s.endParse();
   currentPerpsRiskBoundary(rv,b,false);const rb=currentPerpsRiskBoundary(rv,b),lk=BigInt('0x'+beginCell().storeUint(1,16).storeUint(key,256).endCell().hash().toString('hex')),liability=rb.liabilities.get(lk);check(liability&&liability.actionId===prior!.nonce&&liability.outcome===1&&liability.applied&&liability.notional===next.entryNotional&&liability.reserved===next.counterparty.reserved,'risk reservation');
   return effect(p,t,'confirmed',deposit,next.gen,null);
  }
  if(p.kind==='addMargin'){check(t.hash===intake.hash&&old&&next&&next.gen===BigInt(p.gen!)&&next.size===old.size&&next.margin===old.margin+deposit&&next.entryNotional===old.entryNotional&&next.lastFundingIndex===old.lastFundingIndex,'margin addition');return effect(p,t,'confirmed',deposit,next.gen,null);}
  check(old&&old.gen===BigInt(p.gen!)&&(!next||next.gen===old.gen),'exit generation');const wallet=raw(after.ledger.slots.get(0)?.wallet);check(wallet,'engine payout wallet');const local=paid(t,wallet,p.engine,p.owner,query,Cell.EMPTY,b,txs);
  if(p.kind==='removeMargin')check(next&&local.amount===trade.amount,'exact margin removal');
  const record=after.book.settlements.get(key);let lp=0n,lpDelivered=true;
  if(record){const r=settlement(record),command=rvSettle(r.body);check(r.marketId===p.marketId&&r.queryId===query&&r.gen===old.gen&&command.bucket===1&&command.key===key&&raw(command.recipient)===p.owner&&command.payout===e.lpPayout,'position settlement');lp=command.payout;
   const executions=txs.filter(v=>v.account===p.riskVault&&v.succeeded&&maybe(()=>matchesPerpsSettlementDelivery(input(v,p.engine).body,r.body,Boolean(b.perps.walletRecordHash)))===true).filter(v=>txs.some(sender=>sender.account===p.engine&&sender.succeeded&&verifyCurrentT3MessageLink(sender,v)&&(sender.hash===t.hash||maybe(()=>{const state=currentPerpsEngineBoundary(sender,b,false),saved=state.book.settlements.get(key);return !!saved&&saved.equals(record);})===true)));
   const rv=executions.sort((a,b)=>a.tx.lt<b.tx.lt?-1:1)[0];if(!rv)lpDelivered=false;else{currentPerpsRiskBoundary(rv,b,false);const rb=currentPerpsRiskBoundary(rv,b),lk=BigInt('0x'+beginCell().storeUint(1,16).storeUint(key,256).endCell().hash().toString('hex')),liability=rb.liabilities.get(lk),rvWallet=raw(rb.slots.get(0)?.wallet);check(liability&&liability.actionId===command.actionId&&liability.outcome===3&&rvWallet,'risk settlement accounting');
    const payment=provePerpsRiskPayment(rv,rvWallet,p.riskVault,p.owner,b,txs);check(payment.amount===liability.paid,'risk paid command');lpDelivered=liability.applied&&liability.paid===lp&&payment.delivered;
   }
  }else check(e.lpPayout===0n,'no unbacked LP payout');
  return effect(p,t,local.delivered&&lpDelivered?'confirmed':'accepted',local.amount+lp,generation,null);
 }catch{return{status:'unavailable'};}
}
export type PerpsTransferOrigin={role:'engine'|'risk-vault'|'owner';wallet:string;owner:string;recipient:string;transactionHash:string;lt:string;attemptBoc:string};
/** Exact original source debits causally downstream of the signed operation.
 * These authorize discovery only; a claim/mark never establishes delivery. */
export function inspectNativePerpsRecoveryOrigins(p:PerpsEvidenceRequest,b:NativePerpsProofBinding,evidence:readonly CurrentT3TransactionEvidence[]):PerpsTransferOrigin[]{
 try{
  const outcome=inspectNativePerpsEvidence(p,b,evidence);check(outcome.status!=='unavailable','operation authority');
  const txs=evidence.map(verifyCurrentT3Transaction),owner=one(txs.filter(t=>t.account===p.owner&&t.hash===p.dispatch.hash&&t.tx.lt.toString()===p.dispatch.lt));check(owner?.succeeded,'original dispatch');
  const body=currentT3Cell(p.bodyBoc),first=one(txs.filter(t=>t.account===(p.sourceWallet??p.engine)&&verifyCurrentT3MessageLink(owner,t)&&maybe(()=>{const m=input(t,p.owner);return m.body.equals(body)&&m.info.type==='internal'&&m.info.value.coins===BigInt(p.valueNano);})===true));check(first?.succeeded,'original first execution');const graph=reached(first,txs),origins:PerpsTransferOrigin[]=[];if(p.sourceWallet){const target=payoutTarget(first,decodeSpotTokenTransfer(body),b,p.owner,p.engine,txs);if(target)for(const hash of reached(target,txs))graph.add(hash);}
  if('transactionHash' in outcome){const terminal=txs.find(t=>t.hash===outcome.transactionHash),key=nativePerpsPositionKey(Address.parse(p.owner),p.marketId),record=terminal?currentPerpsEngineBoundary(terminal,b).book.settlements.get(key):null;
   if(record){const saved=settlement(record);for(const v of txs)if(v.account===p.riskVault&&v.succeeded&&maybe(()=>matchesPerpsSettlementDelivery(input(v,p.engine).body,saved.body,Boolean(b.perps.walletRecordHash)))===true&&txs.some(t=>t.account===p.engine&&t.succeeded&&verifyCurrentT3MessageLink(t,v)&&maybe(()=>currentPerpsEngineBoundary(t,b,false).book.settlements.get(key)?.equals(record))===true))for(const hash of reached(v,txs))graph.add(hash);}
  }
  for(let round=0;round<16;round++){const beforeSize=graph.size;for(const t of txs){if(t.succeeded||!graph.has(t.hash))continue;const m=t.tx.inMessage;if(m?.info.type!=='internal'||m.info.bounced)continue;const holder=raw(m.info.src);if(holder!==p.engine&&holder!==p.riskVault)continue;const q=maybe(()=>decodeSpotTokenTransfer(m.body));if(!q||q.owner!==p.owner)continue;const claim=findOwedClaim(t,q,b,holder,p.owner,txs);if(claim)for(const hash of reached(claim.t,txs))graph.add(hash);}if(graph.size===beforeSize)break;}
  for(const t of txs){if(!t.succeeded||!graph.has(t.hash))continue;
   const m=t.tx.inMessage;if(m?.info.type!=='internal'||m.info.bounced)continue;const from=raw(m.info.src),role=from===p.engine?'engine':from===p.riskVault?'risk-vault':from===p.owner&&t.hash===first.hash?'owner':null;if(!role)continue;
   const q=maybe(()=>decodeSpotTokenTransfer(m.body));if(!q||q.owner!==(role==='owner'?p.engine:p.owner)||q.amount<=0n)continue;
   if(role!=='owner'){const sender=one(txs.filter(v=>v.account===from&&v.succeeded&&graph.has(v.hash)&&verifyCurrentT3MessageLink(v,t)));check(sender,'holder source command');if(role==='engine'){currentPerpsEngineBoundary(sender,b,false);currentPerpsEngineBoundary(sender,b);}else{currentPerpsRiskBoundary(sender,b,false);currentPerpsRiskBoundary(sender,b);}}
   delta(t,b,from!, -q.amount);const message=one(t.tx.outMessages.values().filter(v=>v.info.type==='internal'&&v.body.bits.length>=32&&v.body.beginParse().preloadUint(32)===T3_OP.T3_WALLET_DELIVERY));check(message,'initial delivery');
   const originalAttempt=message.body.refs[0], recordWallet=Boolean(b.perps.walletRecordHash);
   const a=t3WalletAttemptFromCell(originalAttempt,recordWallet), data=currentT3ActiveState(t.before,b.perps.t3WalletHash).data;
   const nextId=recordWallet ? readCurrentRecordT3Wallet(data).nextId : readCurrentT3Wallet(data).nextId;
   check(!recordWallet || a.sentAt===t.tx.now,'original recovery send time');
   check(a.id===nextId&&a.originLt===t.tx.lt&&a.attempt===0n&&!a.burn&&raw(a.owner)===from&&raw(a.recipient)===q.owner&&a.amount===q.amount&&a.details.queryId===q.query&&raw(a.details.response)===q.response&&a.details.customPayload===null&&a.details.forwardValue===q.forwardValue&&either(a.details.forwardPayload.beginParse()).equals(q.payload),'initial claim authority');
   origins.push({role,wallet:t.account,owner:from!,recipient:q.owner,transactionHash:t.hash,lt:t.tx.lt.toString(),attemptBoc:originalAttempt.toBoc().toString('base64')});
  }
  check(origins.length<=32,'origin bound');return origins;
 }catch{return[];}
}


export function perpsRequestTrade(r: Pick<PerpsEvidenceRequest,'bodyBoc'|'sourceWallet'|'queryId'|'depositRaw'|'engine'|'owner'> & {validUntil?: number}) {
 const c = currentT3Cell(r.bodyBoc); const q = r.sourceWallet ? decodeSpotTokenTransfer(c) : null;
 if (q) check(q.query.toString() === r.queryId && q.amount.toString() === r.depositRaw && q.owner === r.engine && q.response === r.owner && q.custom === null && q.forwardValue > 0n, 'funding request');
 return decodeNativePerpsTrade(q ? q.payload : c);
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

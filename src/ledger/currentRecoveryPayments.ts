import { Address, beginCell, Cell, contractAddress, loadTransaction, type Message } from '@ton/core';
import { activeOrderAccount, type verifyOrderTransaction } from '../orders/evidence';
import { canonicalPhysicalMessage } from '../runtime/physicalEvidence';
import { debtAccountAddress, debtAccountCode, readDebtAccount } from '../runtime/debtAccount';
import type { readDebtJournal } from '../runtime/currentOwedState';
import { t3Attempt } from './currentT3Wire';

import type { RawTransaction } from '../data/dataSource';
import { canonicalLedgerHash } from './normalize';

type CurrentT3Transaction = ReturnType<typeof verifyOrderTransaction> & { account: string };
const T3_OP = { T3_WALLET_DELIVERY: 0x5433444c };
function check(value: unknown, detail: string): asserts value { if (!value) throw Error('Recovery payment: ' + detail); }
const raw = (a: Address | null | undefined) => a?.toRawString() ?? null;
const one = <T>(rows: T[]) => rows.length === 1 ? rows[0] : null;
const maybe = <T>(fn: () => T) => { try { return fn(); } catch { return null; } };
function input(t:CurrentT3Transaction,from?:string){const m=t.tx.inMessage;check(m?.info.type==='internal'&&!m.info.bounced&&(!from||raw(m.info.src)===from),'input');return m;}
function either(s:ReturnType<Cell['beginParse']>){if(s.loadBit()){const c=s.loadRef();s.endParse();return c;}return beginCell().storeSlice(s).endCell();}
export function decodeSpotTokenTransfer(c: Cell) { check(!c.isExotic, 'transfer body'); const s = c.beginParse(); check(s.loadUint(32) === 0x0f8a7ea5, 'TEP74 transfer'); const query = s.loadUintBig(64), amount = s.loadCoins(), owner = s.loadAddress().toRawString(), response = s.loadMaybeAddress()?.toRawString() ?? null, custom = s.loadMaybeRef(), forwardValue = s.loadCoins(), payload = either(s); return { query, amount, owner, response, custom, forwardValue, payload }; }
const messageHashes = new WeakMap<object, {
    incoming: string | null;
    outgoing: Set<string>;
}>();
function cachedMessages(t: CurrentT3Transaction) { let value = messageHashes.get(t); if (!value) {
    value = { incoming: t.incoming ? canonicalPhysicalMessage(t.incoming).hash().toString('hex') : null, outgoing: new Set(t.outgoing.values().map(c => canonicalPhysicalMessage(c).hash().toString('hex'))) };
    messageHashes.set(t, value);
} return value; }
export function verifyCurrentT3MessageLink(a: CurrentT3Transaction, b: CurrentT3Transaction) { if (b.tx.lt <= a.tx.lt)
    return false; const incoming = cachedMessages(b).incoming; return incoming !== null && cachedMessages(a).outgoing.has(incoming); }

/** Follow the previously authenticated original debit through its canonical record. A retry keeps the recorded
 * recipient, or is redirected to `redirect` by the transfer's own owner (the only party the record lets redirect). */
export function findRecordPayment(source: CurrentT3Transaction, first: Cell, recordHash: string, txs: CurrentT3Transaction[],
  checkDelta: (tx: CurrentT3Transaction,owner:string,amount:bigint)=>void, used?: Set<string>, redirect?: string) {
  const original=t3Attempt(first), terms=first.refs[0], from=original.owner;
  check(source.succeeded && original.originLt === source.tx.lt && original.attempt === 0n && !original.burn,'original debit');
  check(original.sentAt === source.tx.now, 'original record send time');
  const results = txs.flatMap(retry => {
   const target = maybe(() => {
    const command = input(retry).body.beginParse();
    check(retry.succeeded && retry.tx.lt > source.tx.lt && command.loadUint(32) === 0x54335852, 'record retry');
    check(command.loadRef().equals(terms), 'original retry terms');
    const recipient = command.loadAddress(), to = recipient.toRawString();
    command.endParse();
    const sender = input(retry).info;
    check(to === original.recipient || (to === redirect && sender.type === 'internal' && raw(sender.src) === from), 'retry recipient');
    const rest = terms.beginParse(); rest.loadAddress(); rest.loadAddress();
    const nextTerms = beginCell().storeAddress(Address.parse(from)).storeAddress(recipient).storeSlice(rest).endCell();
    const before = activeOrderAccount(retry.before, recordHash);
    const after = activeOrderAccount(retry.after, recordHash);
    const wallet = Address.parse(source.account);
    const initial = beginCell().storeAddress(wallet).storeUint(original.id,64).storeUint(0,2)
      .storeUint(0,64).storeUint(original.originLt,64).storeUint(0,256).storeUint(0,16).storeUint(0,32).endCell();
    check(raw(contractAddress(0,{code:before.code,data:initial})) === retry.account, 'original record address');
    const number = (data:Cell, phase:number, committed:Cell) => {
     const state = data.beginParse();
     check(state.loadAddress().equals(wallet) && state.loadUintBig(64) === original.id && state.loadUint(2) === phase, 'record identity and phase');
     const n = state.loadUintBig(64);
     check(state.loadUintBig(64) === original.originLt && state.loadUintBig(256) === BigInt('0x'+committed.hash().toString('hex')), 'record terms commitment');
     state.loadUint(16); state.loadUint(32); state.endParse();
     return n;
    };
    const next = number(after.data,2,nextTerms);
    check(number(before.data,1,terms) + 1n === next, 'retry sequence');
    const dispatch = one(txs.filter(t => t.account === source.account && t.succeeded && verifyCurrentT3MessageLink(retry,t)));
    check(dispatch, 'retry wallet execution');
    const body = input(dispatch,retry.account).body.beginParse();
    check(body.loadUint(32) === 0x54335750,'record wallet dispatch');
    const attempt = body.loadRef(); body.endParse();
    const a = t3Attempt(attempt);
    check(a.id === original.id && a.originLt === original.originLt && a.attempt === next && a.sentAt === retry.tx.now && attempt.refs[0].equals(nextTerms), 'dispatched successor');
    checkDelta(dispatch,from,0n);
    const delivery = beginCell().storeUint(T3_OP.T3_WALLET_DELIVERY,32).storeRef(attempt).endCell();
    const credited = one(txs.filter(t => maybe(() => {
     check(verifyCurrentT3MessageLink(dispatch,t) && input(t,source.account).body.equals(delivery), 'retried wallet delivery');
     checkDelta(t,to,original.amount); return true;
    }) === true));
    if (!credited) return null;
    used?.add(retry.hash); used?.add(dispatch.hash); used?.add(credited.hash);
    return credited;
   });
   return target ? [target] : [];
  });
  return one(results);
}
/** Link one refused original transfer to the holder journal, debt account and eventual payment. */
export function findIssuedPayment(source: CurrentT3Transaction, request: ReturnType<typeof decodeSpotTokenTransfer>,
 holder: string, owner: string, txs: CurrentT3Transaction[], holderHash: string, debtAccountHash: string | undefined,
 journal: (tx: CurrentT3Transaction, after: boolean) => ReturnType<typeof readDebtJournal>,
 physicalCredit: (debit: CurrentT3Transaction, transfer: ReturnType<typeof decodeSpotTokenTransfer>) => CurrentT3Transaction | null,
 used?: Set<string>) {
 check(!source.succeeded,'refused wallet command');
 const who=Address.parse(holder);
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
 const codeHash=code.hash().toString('hex');
 if (debtAccountHash) check(codeHash===debtAccountHash,'release debt code');
 const pinned=debtAccountCode(activeOrderAccount(bounce.after,holderHash).code,codeHash);
 check(raw(debtAccountAddress(who,id,pinned))===open.account,'issued debt address');
 const message=opening.body.beginParse();message.loadUint(32);check(message.loadUintBig(64)===id,'issued debt id');
 const entry=message.loadRef();message.endParse();
 const state=(t:CurrentT3Transaction,after:boolean)=>readDebtAccount(activeOrderAccount(after?t.after:t.before,codeHash).data,who,id);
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
   const credited=physicalCredit(debit,decodeSpotTokenTransfer(transfer.body));
   check(credited,'debt owner credit');
   for (const t of [bounce,open,claim,payment,debit,credited]) used?.add(t.hash);
   return {debit,credited};
  });
  if(credit)return credit;
 }
 return null;
}

/** Identify a release-pinned recovery child from its original deployment message. */
export function productRecoveryChild(message: Message | null | undefined, issuers: readonly string[],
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
   const attempt = t3Attempt(body.loadRef());
   if (attempt.owner !== owner && attempt.recipient !== owner) return null;
  }
 }
 return {account: message.info.dest.toRawString(), codeHash};
}

/** Only an output from the authenticated issuing account can add a child to owner history. */
export function recoveryChildrenInHistory(issuer: string, history: readonly RawTransaction[], issuers: readonly string[],
 wallets: readonly string[], owner: string, debtHash?: string, recordHash?: string) {
 const children = new Set<string>();
 if (!debtHash && !recordHash) return children;
 for (const row of history) {
  if (!row.rawBoc) throw Error('Recovery child discovery requires original transactions');
  const cell = Cell.fromBase64(row.rawBoc);
  if (cell.hash().toString('base64') !== canonicalLedgerHash(row.hash)) throw Error('Recovery child history hash mismatch');
  const tx = loadTransaction(cell.beginParse());
  if (tx.address !== BigInt('0x' + Address.parse(issuer).hash.toString('hex'))) throw Error('Recovery child history address mismatch');
  for (const message of tx.outMessages.values()) {
   if (message.info.type !== 'internal' || message.info.src.toRawString() !== issuer) continue;
   const child = productRecoveryChild(message, issuers, wallets, debtHash, recordHash, owner);
   if (child) children.add(child.account);
  }
 }
 return children;
}

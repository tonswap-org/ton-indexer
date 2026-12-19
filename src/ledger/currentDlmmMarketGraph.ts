import { isDeepStrictEqual } from 'node:util';
import { Address } from '@ton/core';
import { validateCurrentMarketHead, shardAnchor } from './currentDlmmMarketPrecision';
import type { ChainHead, ChainSource, RawTransaction } from '../data/dataSource';
import { createJettonWalletReader } from '../data/jettonWallet';
import type { LedgerService } from './service';
import type { CurrentDlmmMarketBinding, CurrentDlmmExecutionAnchor } from './currentDlmmMarketTypes';
import type { CurrentDlmmWallet, CurrentT3TransactionEvidence } from './currentDlmmPhysical';
import { currentT3ActiveState, verifyCurrentT3Transaction, verifySpotPoolData } from './currentDlmmPhysical';
import { currentMarketNotice, currentMarketSwap, validateCurrentDlmmMarketBinding, currentMarketEvidenceBytes, CURRENT_MARKET_GRAPH_BYTES } from './currentDlmmMarketProjection';
import { agreesWithAbsence, readLedgerTransactionState, type LedgerStateSnapshot } from './archive';
import { currentT3MarketBoundary } from './currentT3Proof';
import { canonicalLedgerHash } from './normalize';
import { archiveBindingKey } from './publication';
import { orderShard } from '../orders/evidence';
import { assertPoolIdentity } from '../runtime/spotOperationEvidence';
import type { HistoricalRootArchive } from './jettonPrecision';
import type { MarketDependency, MarketNode } from './marketTypes';
import type { LedgerEvidenceRef } from './types';
import { NOTIFY, tokenWire } from './wire';
/** A null database cursor alone says nothing about the chain. Only a
 * complete empty generation plus a fresh absence proof represents zero history. */
export async function provenEmptyMarketWallet(source: Pick<ChainSource, 'getAccountState'>, account: string,
  boundary: ChainHead, run: {head_lt: string | null; head_hash: string | null; complete: boolean; source_complete: boolean},
  atBoundary: boolean, rowCount: number) {
  if (run.head_lt !== null || run.head_hash !== null || run.complete !== true || run.source_complete !== true ||
      !atBoundary || rowCount !== 0) return false;
  try {
    const state = await source.getAccountState(account, { at: boundary });
    if (state.provenAbsent !== true || !agreesWithAbsence(state) || state.codeHash != null ||
        state.codeBoc !== null || state.dataBoc !== null || !state.anchor ||
        !isDeepStrictEqual(state.sourceMasterchain, boundary)) return false;
    validateCurrentMarketHead(boundary);
    shardAnchor(state.anchor, boundary, account);
    return true;
  } catch { return false; }
}

/** What a pass adds to the stored market: the candidates it examined, where it
 * stopped, and whether it reached the pool's head. */
export type MarketPass = { cursorLt: string; pending: readonly LedgerEvidenceRef[] };
/** The most chains one published pass may rest on. */
export const MARKET_PASS_ACCOUNTS = 256;
/** Candidates tried again in one pass, besides the new ones. */
export const MARKET_RETRIES_PER_PASS = 8;
// One trade names at most the payer, three trader wallets and their roots' getters.
const ACCOUNTS_PER_NOTICE = 8;
const address = (value?: string | null) => { try { return value ? Address.parse(value).toRawString() : null; } catch { return null; } };
const maybe = <T>(read: () => T) => { try { return read(); } catch { return null; } };

/** One bounded pass over a pool's history.
 *
 * The pool's stored chain is read forward from the persisted cursor, a limited
 * number of transactions at a time. Only a transfer notification from one of the
 * pool's own two token wallets that carries a swap request is a trade candidate;
 * every other pool transaction, whoever sent it, is passed over without a single
 * state read. For a candidate, only the transactions joined to it by messages
 * (three hops back to the payer, two forward to the payout) are fetched, by
 * lookup, from the chains of the accounts the trade itself names. So a pass
 * costs the same however long the pool, a trader's wallet, or the list of past
 * traders has become. `maxAccounts` and `maxTransactions` bound one pass; what
 * does not fit waits for the next pass, which resumes from the returned cursor. */
export class CurrentDlmmMarketGraphBuilder{
 private readonly maxAccounts:number;
 /** `maxAccounts` chains may be refreshed and `maxTransactions` pool transactions read in one pass. */
 constructor(private ledger:LedgerService,private source:ChainSource,maxAccounts=MARKET_PASS_ACCOUNTS,private maxTransactions=10000){this.maxAccounts=Math.min(maxAccounts,MARKET_PASS_ACCOUNTS);}
 async build(binding:CurrentDlmmMarketBinding,pass:MarketPass={cursorLt:'0',pending:[]}){
  validateCurrentDlmmMarketBinding(binding);if(binding.network!==this.ledger.network||this.source.network!==binding.network)throw Error('market_network_mismatch');
  const cycle={boundary:await this.source.head()},options={at:cycle.boundary},store=this.ledger.store,network=binding.network,issues=new Set<string>(),dependencies=new Map<string,MarketDependency>(),evidence:CurrentT3TransactionEvidence[]=[],wallets:CurrentDlmmWallet[]=[],executionSeqnos=new Map<string,number>(),archives=new Map<string,HistoricalRootArchive>(),anchors=new Map<string,CurrentDlmmExecutionAnchor>(),snapshots=new Map<string,Promise<LedgerStateSnapshot|null>>(),unavailable:LedgerEvidenceRef[]=[];
  let bytesSeen=0,identityReads=0,cursorLt=pass.cursorLt,caughtUp=false;
  const result=()=>({evidence,wallets,dependencies:[...dependencies.values()],executionSeqnos,archives,anchors,issues:[...issues].sort(),cursorLt,caughtUp,unavailable});
  const stateAt = (account: string, lt: string, hash: string, successor?: RawTransaction) => {
   const normalized = canonicalLedgerHash(hash), next = lt === '0' ? successor : undefined;
   const key = archiveBindingKey(account, lt, normalized, next);
   let result = snapshots.get(key);
   if (!result) {
    result = readLedgerTransactionState(store.pool, this.source, binding.network, account,
      { lt, hash: normalized }, cycle.boundary, { refreshMissingContext: true, successor: next });
    snapshots.set(key, result);
   }
   return result;
  };
  // One refresh per account and pass. A dependency is a stored chain that is
  // whole from genesis to its head; `contiguous` says the same of the run itself.
  const refreshed=new Map<string,Promise<{dependency:MarketDependency;atBoundary:boolean}|null>>();
  const depend=(account:string)=>{
   let known=refreshed.get(account);if(known)return known;
   if(refreshed.size>=this.maxAccounts){issues.add('market_related_account_limit');return Promise.resolve(null);}
   known=(async()=>{
    const fresh=await this.ledger.refreshDependency(account,cycle);if(!fresh.generation)return null;
    const run=(await store.pool.query('SELECT generation,network,account,head_lt::text,head_hash,complete,source_complete,head_observed_at,verified_through FROM ledger_runs WHERE generation=$1',[fresh.generation])).rows[0];
    if(!run||run.network!==network||run.account!==account||!run.head_observed_at||run.complete!==true||run.source_complete!==true)return null;
    const hasHead=!!(run.head_lt&&run.head_hash);
    if(!hasHead&&(account===binding.pool||!await provenEmptyMarketWallet(this.source,account,cycle.boundary,run,fresh.atBoundary,0)))return null;
    const dependency:MarketDependency={account,generation:fresh.generation,historyComplete:account===binding.pool?fresh.atBoundary:true,
     headLt:hasHead?run.head_lt:'0',headHash:hasHead?Buffer.from(canonicalLedgerHash(run.head_hash),'base64').toString('hex'):'0'.repeat(64),
     checkedThrough:new Date(fresh.atBoundary?cycle.boundary.utime*1000:run.verified_through??run.head_observed_at).toISOString()};
    dependencies.set(account,dependency);return{dependency,atBoundary:fresh.atBoundary};
   })();
   refreshed.set(account,known);return known;
  };
  const seen=new Map<string,boolean>();
  /** Add one stored transaction with its original boundaries; false when they are unavailable. */
  const add=async(node:MarketNode)=>{
   const key=`${node.account}:${node.raw.lt}`,known=seen.get(key);if(known!==undefined)return known;
   let added=false;
   try{
    if(!node.raw.rawBoc||!node.raw.prevTransactionLt||!node.raw.prevTransactionHash)throw Error('original node');
    node.before=await stateAt(node.account,node.raw.prevTransactionLt,node.raw.prevTransactionHash,node.raw);
    node.after=await stateAt(node.account,node.raw.lt,node.raw.hash);
    if(node.account===binding.pool&&!node.after)issues.add('market_execution_block_unavailable');
    if(!node.before||!node.after)throw Error('original boundary');
    const input={account:node.account,transactionBoc:node.raw.rawBoc,beforeShardAccountBoc:node.before.state.shardAccountBoc!,afterShardAccountBoc:node.after.state.shardAccountBoc!};
    bytesSeen+=currentMarketEvidenceBytes([input],CURRENT_MARKET_GRAPH_BYTES-bytesSeen);
    const {evidence:row,hash}=currentT3MarketBoundary(node as Parameters<typeof currentT3MarketBoundary>[0],node.before,node.after);
    if(row.account!==node.account||row.transactionBoc!==input.transactionBoc||row.beforeShardAccountBoc!==input.beforeShardAccountBoc||row.afterShardAccountBoc!==input.afterShardAccountBoc)throw Error('original boundary changed');
    evidence.push(row);added=true;
    if(node.account===binding.pool){
     executionSeqnos.set(hash,node.after.seqno);
     const state=node.after.state;
     if(state.sourceMasterchain&&state.anchor&&state.sourceMasterchain.seqno===node.after.seqno&&node.after.seqno<=cycle.boundary.seqno&&state.sourceMasterchain.utime<=cycle.boundary.utime)
      anchors.set(hash,{kind:'configured-source-execution',masterchain:state.sourceMasterchain,shard:state.anchor,afterShardAccountBoc:row.afterShardAccountBoc});
    }
   }catch(error){issues.add(error instanceof Error&&error.message.includes('byte bound')?'market_original_byte_limit':'market_original_boundary_unavailable');}
   seen.set(key,added);return added;
  };
  const reader=createJettonWalletReader({source:this.source,tokens:[binding.t3,binding.x].map(t=>({master:t.root,masterCodeHash:t.masterCodeHash,walletCodeHash:t.walletCodeHash}))});
  const wallet=async(owner:string,root:string)=>{let w=wallets.find(w=>w.owner===owner&&w.root===root);if(w)return w;if(identityReads>=this.maxAccounts){issues.add('market_related_account_limit');throw Error('market_identity_limit');}identityReads++;const token=[binding.t3,binding.x].find(t=>t.root===root)!;const identity=await reader.identity(root,owner,options);if(identity.walletCode.hash().toString('hex')!==token.walletCodeHash)throw Error('market_wallet_pin');w={address:identity.wallet,owner,root,codeHash:token.walletCodeHash};wallets.push(w);return w;};
  if(this.maxAccounts<ACCOUNTS_PER_NOTICE+3){issues.add('market_related_account_limit');return result();}
  const pool=await depend(binding.pool);if(!pool){issues.add('market_related_history_unavailable');return result();}
  if(!pool.atBoundary)issues.add('market_current_boundary_unavailable');
  let poolPay:CurrentDlmmWallet,poolReceive:CurrentDlmmWallet;
  try{await assertPoolIdentity(binding.release,this.source,cycle.boundary,binding.market);const account=await this.source.getAccountState(binding.pool,options);if(!account.shardAccountBoc||!account.anchor||account.anchor.genUtime>cycle.boundary.utime)throw Error('current pool original');const active=currentT3ActiveState(orderShard(account.shardAccountBoc,binding.pool).shard,binding.release.templates.DlmmPool);poolPay=await wallet(binding.pool,binding.t3.root);poolReceive=await wallet(binding.pool,binding.x.root);verifySpotPoolData(active.data,{identity:{...binding,inSide:0},wallets:{poolPay,poolReceive}});
  }catch{issues.add('market_current_identity_unavailable');return result();}
  /** A trade candidate, read from the stored transaction alone: a notification
   * from one of the pool's own wallets that carries a swap request. */
  const noticeOf=(raw:RawTransaction)=>{const message=raw.inMessage,wire=tokenWire(message),source=address(message?.source);
   if(!message||message.bounced||wire?.op!==NOTIFY||!wire.owner||(source!==poolPay.address&&source!==poolReceive.address))return null;
   const request=maybe(()=>currentMarketSwap(wire.forward));return request?{source,payer:wire.owner,swap:request.swap}:null;};
  const reference=(raw:RawTransaction):LedgerEvidenceRef=>({account:binding.pool,lt:raw.lt,hash:Buffer.from(canonicalLedgerHash(raw.hash),'base64').toString('hex'),utime:raw.utime});
  /** Prove one candidate's surroundings; false when this pass has no room left for it. */
  const examine=async(raw:RawTransaction)=>{
   const notice=noticeOf(raw);if(!notice)return true;
   if(refreshed.size+ACCOUNTS_PER_NOTICE>this.maxAccounts||identityReads+3>this.maxAccounts||bytesSeen>=CURRENT_MARKET_GRAPH_BYTES/2)return false;
   const node:MarketNode={account:binding.pool,raw};
   if(!await add(node)){unavailable.push(reference(raw));return true;}
   try{
    const side=notice.source===poolPay.address?0:1,pay=side===0?binding.t3:binding.x,receive=side===0?binding.x:binding.t3;
    const traders=[await wallet(notice.payer,pay.root),await wallet(notice.swap.refundTo.toRawString(),pay.root),await wallet(notice.swap.recipient.toRawString(),receive.root)];
    const accounts=new Set([binding.pool,notice.payer,poolPay.address,poolReceive.address,...traders.map(w=>w.address)]);
    for(const account of accounts)await depend(account);
    // A linked transaction counts only inside the chain its dependency certifies.
    const within=(account:string,row:RawTransaction|null)=>{const head=dependencies.get(account)?.headLt;return row&&head&&BigInt(row.lt)<=BigInt(head)?row:null;};
    let frontier=[node];
    for(let hop=0;hop<3;hop++){const previous:MarketNode[]=[];for(const next of frontier){const message=next.raw.inMessage,sender=address(message?.source);if(!message?.createdLt||!sender||!accounts.has(sender))continue;
      const row=within(sender,await store.messageSender(network,sender,message.createdLt));if(row?.outMessages.some(out=>address(out.destination)===next.account&&out.createdLt===message.createdLt))previous.push({account:sender,raw:row});}
     for(const linked of previous)await add(linked);frontier=previous;}
    frontier=[node];
    for(let hop=0;hop<2;hop++){const following:MarketNode[]=[];for(const prior of frontier)for(const message of prior.raw.outMessages){const receiver=address(message.destination);if(!message.createdLt||!receiver||!accounts.has(receiver))continue;
      const row=within(receiver,await store.messageReceiver(network,receiver,prior.account,message.createdLt));if(row&&address(row.inMessage?.source)===prior.account)following.push({account:receiver,raw:row});}
     for(const linked of following)await add(linked);frontier=following;}
   }catch{issues.add('market_wallet_identity_unavailable');}
   return true;
  };
  // Candidates still to be proved come first, so new trades cannot starve them.
  for(const retry of pass.pending){const raw=await store.transactionAt(network,binding.pool,retry.lt,retry.hash);if(raw&&BigInt(raw.lt)<=BigInt(pool.dependency.headLt))await examine(raw);}
  const fresh=await store.transactionsAfter(network,binding.pool,pass.cursorLt,pool.dependency.headLt,this.maxTransactions);
  let stopped=false;
  for(const raw of fresh){if(!await examine(raw)){stopped=true;break;}cursorLt=raw.lt;}
  caughtUp=!stopped&&fresh.length<this.maxTransactions;
  const rootCache=new Map<string,Promise<{state:HistoricalRootArchive['before']['state'];observedAt:string}>>();
  const rootAt=(root:string,seqno:number)=>{const key=`${root}:${seqno}`;let promise=rootCache.get(key);if(!promise){promise=(async()=>{const cached=(await store.pool.query('SELECT snapshot,observed_at FROM market_root_archive_states WHERE network=$1 AND root=$2 AND seqno=$3',[binding.network,root,seqno])).rows[0];if(cached?.snapshot?.sourceMasterchain)return{state:cached.snapshot,observedAt:new Date(cached.observed_at).toISOString()};const state=await this.source.getAccountStateAtSeqno(root,seqno),observedAt=new Date().toISOString();if(!state.shardAccountBoc||!state.anchor||!state.sourceMasterchain||state.sourceMasterchain.seqno!==seqno||state.accountState!=='active')throw Error('master original');const inserted=await this.ledger.store.pool.query('INSERT INTO market_root_archive_states(network,root,seqno,snapshot,observed_at) VALUES($1,$2,$3,$4::jsonb,$5) ON CONFLICT DO NOTHING RETURNING snapshot,observed_at',[binding.network,root,seqno,JSON.stringify(state),observedAt]),stored=inserted.rows[0]??(await store.pool.query('SELECT snapshot,observed_at FROM market_root_archive_states WHERE network=$1 AND root=$2 AND seqno=$3',[binding.network,root,seqno])).rows[0];if(!stored)throw Error('master archive store');return stored.snapshot.sourceMasterchain?{state:stored.snapshot,observedAt:new Date(stored.observed_at).toISOString()}:{state,observedAt};})();rootCache.set(key,promise);}return promise;};

  for(const t of evidence.filter(e=>e.account===binding.pool).map(verifyCurrentT3Transaction).filter(currentMarketNotice)){const seqno=executionSeqnos.get(t.hash);if(!seqno||seqno>cycle.boundary.seqno||!anchors.has(t.hash)){issues.add('market_execution_block_unavailable');continue;}for(const token of [binding.t3,binding.x])try{const before=await rootAt(token.root,seqno-1),after=await rootAt(token.root,seqno);archives.set(`${t.hash}:${token.root}`,{kind:'masterchain-execution-bracket',provider:'configured-ton-data-source',observedAt:before.observedAt>after.observedAt?before.observedAt:after.observedAt,executionSeqno:seqno,before:{seqno:seqno-1,state:before.state},after:{seqno,state:after.state}});}catch{issues.add('market_historical_precision_unavailable');}}
  return result();
 }
}

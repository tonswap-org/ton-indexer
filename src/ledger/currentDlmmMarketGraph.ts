import { isDeepStrictEqual } from 'node:util';
import { validateCurrentMarketHead, shardAnchor } from './currentDlmmMarketPrecision';
import type { ChainHead, ChainSource, RawTransaction } from '../data/dataSource';
import { createJettonWalletReader } from '../data/jettonWallet';
import type { LedgerService } from './service';
import type { CurrentDlmmMarketBinding, CurrentDlmmExecutionAnchor } from './currentDlmmMarketTypes';
import type { CurrentDlmmWallet, CurrentT3TransactionEvidence } from './currentDlmmPhysical';
import { currentT3ActiveState, verifyCurrentT3Transaction, verifySpotPoolData } from './currentDlmmPhysical';
import { currentMarketNotice, validateCurrentDlmmMarketBinding, currentMarketEvidenceBytes, CURRENT_MARKET_GRAPH_BYTES } from './currentDlmmMarketProjection';
import { agreesWithAbsence, readLedgerTransactionState, type LedgerStateSnapshot } from './archive';
import { currentT3MarketBoundary } from './currentT3Proof';
import { canonicalLedgerHash } from './normalize';
import { archiveBindingKey } from './publication';
import { orderShard } from '../orders/evidence';
import { assertPoolIdentity } from '../runtime/spotOperationEvidence';
import type { HistoricalRootArchive } from './jettonPrecision';
import type { MarketDependency, MarketNode } from './marketTypes';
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

/** Current-only pool-seeded graph. All identities/getters share one head and
 * every economic node retains the original transaction/account boundaries. */
export class CurrentDlmmMarketGraphBuilder{
 constructor(private ledger:LedgerService,private source:ChainSource,private maxAccounts=256,private maxTransactions=10000){}
 async build(binding:CurrentDlmmMarketBinding){
  validateCurrentDlmmMarketBinding(binding);if(binding.network!==this.ledger.network||this.source.network!==binding.network)throw Error('market_network_mismatch');
  const cycle={boundary:await this.source.head()},options={at:cycle.boundary},issues=new Set<string>(),dependencies:MarketDependency[]=[],evidence:CurrentT3TransactionEvidence[]=[],wallets:CurrentDlmmWallet[]=[],executionSeqnos=new Map<string,number>(),archives=new Map<string,HistoricalRootArchive>(),anchors=new Map<string,CurrentDlmmExecutionAnchor>(),loaded=new Map<string,MarketNode[]>(),snapshots=new Map<string,Promise<LedgerStateSnapshot|null>>();
  let rowsSeen=0,bytesSeen=0,identityReads=0,discoveryLimited=false;const reserved=new Set<string>();
  const reserve=(account:string)=>{if(reserved.has(account))return true;if(reserved.size>=this.maxAccounts){issues.add('market_related_account_limit');discoveryLimited=true;return false;}reserved.add(account);return true;};
  const stateAt = (account: string, lt: string, hash: string, successor?: RawTransaction) => {
   const normalized = canonicalLedgerHash(hash), next = lt === '0' ? successor : undefined;
   const key = archiveBindingKey(account, lt, normalized, next);
   let result = snapshots.get(key);
   if (!result) {
    result = readLedgerTransactionState(this.ledger.store.pool, this.source, binding.network, account,
      { lt, hash: normalized }, cycle.boundary, { refreshMissingContext: true, successor: next });
    snapshots.set(key, result);
   }
   return result;
  };
  const load=async(account:string)=>{
   const existing=loaded.get(account);if(existing)return existing;if(!reserve(account))return[];loaded.set(account,[]);
   const refreshed=await this.ledger.refreshDependency(account,cycle);if(!refreshed.atBoundary)issues.add('market_current_boundary_unavailable');if(!refreshed.generation){issues.add('market_related_history_unavailable');return[];}
   const run=(await this.ledger.store.pool.query('SELECT generation,network,account,head_lt::text,head_hash,complete,source_complete,head_observed_at,verified_through FROM ledger_runs WHERE generation=$1',[refreshed.generation])).rows[0];if(!run||run.network!==binding.network||run.account!==account||!run.head_observed_at){issues.add('market_related_history_unavailable');return[];}
   const rows:MarketNode[]=await this.ledger.store.rawHistory(refreshed.generation);
   const hasHead = !!(run.head_lt && run.head_hash);
   if (!hasHead && (account === binding.pool ||
       !await provenEmptyMarketWallet(this.source, account, cycle.boundary, run, refreshed.atBoundary, rows.length))) {
    issues.add('market_related_history_unavailable'); return [];
   }
   dependencies.push({ account, generation: refreshed.generation,
    historyComplete: !!(run.complete && run.source_complete && refreshed.atBoundary),
    headLt: hasHead ? run.head_lt : '0',
    headHash: hasHead ? Buffer.from(canonicalLedgerHash(run.head_hash),'base64').toString('hex') : '0'.repeat(64),
    checkedThrough: new Date(refreshed.atBoundary ? cycle.boundary.utime*1000 : run.verified_through ?? run.head_observed_at).toISOString() });
   if(rowsSeen+rows.length>this.maxTransactions){issues.add('market_original_history_limit');return[];}rowsSeen+=rows.length;loaded.set(account,rows);
   for (const node of rows) {
    try {
     if (node.account !== account || !node.raw.rawBoc || !node.raw.prevTransactionLt || !node.raw.prevTransactionHash) throw Error('original node');
     node.before = await stateAt(account,node.raw.prevTransactionLt,node.raw.prevTransactionHash,node.raw);
     node.after = await stateAt(account,node.raw.lt,node.raw.hash);
     if (account === binding.pool && !node.after) issues.add('market_execution_block_unavailable');
     if (!node.before || !node.after) throw Error('original boundary');
     // Check the graph budget before parsing. Retain the same verified objects
     // for discovery and projection, including all non-pool evidence.
     const input = {account, transactionBoc:node.raw.rawBoc, beforeShardAccountBoc:node.before.state.shardAccountBoc!,
      afterShardAccountBoc:node.after.state.shardAccountBoc!};
     bytesSeen += currentMarketEvidenceBytes([input],CURRENT_MARKET_GRAPH_BYTES-bytesSeen);
     const {evidence:row,hash} = currentT3MarketBoundary(node as Parameters<typeof currentT3MarketBoundary>[0],node.before,node.after);
     if (row.account !== account || row.transactionBoc !== input.transactionBoc ||
       row.beforeShardAccountBoc !== input.beforeShardAccountBoc || row.afterShardAccountBoc !== input.afterShardAccountBoc)
      throw Error('original boundary changed');
     evidence.push(row);
     if (account === binding.pool) {
      executionSeqnos.set(hash,node.after.seqno);
      const state = node.after.state;
      if (state.sourceMasterchain && state.anchor && state.sourceMasterchain.seqno === node.after.seqno &&
        node.after.seqno <= cycle.boundary.seqno && state.sourceMasterchain.utime <= cycle.boundary.utime)
       anchors.set(hash,{kind:'configured-source-execution',masterchain:state.sourceMasterchain,
        shard:state.anchor,afterShardAccountBoc:row.afterShardAccountBoc});
     }
    } catch(error) {
     const overLimit = error instanceof Error && error.message.includes('byte bound');
     issues.add(overLimit ? 'market_original_byte_limit' : 'market_original_boundary_unavailable');
     if (bytesSeen >= CURRENT_MARKET_GRAPH_BYTES || overLimit) break;
    }
   }
   return rows;
  };
  const reader=createJettonWalletReader({source:this.source,tokens:[binding.t3,binding.x].map(t=>({master:t.root,masterCodeHash:t.masterCodeHash,walletCodeHash:t.walletCodeHash}))});
  const wallet=async(owner:string,root:string)=>{let w=wallets.find(w=>w.owner===owner&&w.root===root);if(w)return w;if(discoveryLimited||!reserve(owner)||reserved.size>=this.maxAccounts||identityReads>=this.maxAccounts){issues.add('market_related_account_limit');discoveryLimited=true;throw Error('market_identity_limit');}identityReads++;const token=[binding.t3,binding.x].find(t=>t.root===root)!;const identity=await reader.identity(root,owner,options);if(identity.walletCode.hash().toString('hex')!==token.walletCodeHash)throw Error('market_wallet_pin');if(!reserve(identity.wallet))throw Error('market_identity_limit');w={address:identity.wallet,owner,root,codeHash:token.walletCodeHash};wallets.push(w);return w;};
  await load(binding.pool);
  try{await assertPoolIdentity(binding.release,this.source,cycle.boundary,binding.market);const account=await this.source.getAccountState(binding.pool,options);if(!account.shardAccountBoc||!account.anchor||account.anchor.genUtime>cycle.boundary.utime)throw Error('current pool original');const active=currentT3ActiveState(orderShard(account.shardAccountBoc,binding.pool).shard,binding.release.templates.DlmmPool),poolPay=await wallet(binding.pool,binding.t3.root),poolReceive=await wallet(binding.pool,binding.x.root);verifySpotPoolData(active.data,{identity:{...binding,inSide:0},wallets:{poolPay,poolReceive}});
   const originals=evidence.filter(e=>e.account===binding.pool).map(verifyCurrentT3Transaction);
   for(const t of originals){if(discoveryLimited)break;const n=currentMarketNotice(t);if(!n)continue;try{const side=n.source===poolPay.address?0:n.source===poolReceive.address?1:null;if(side===null)throw Error('pool notification source');const pay=side===0?binding.t3:binding.x,receive=side===0?binding.x:binding.t3;await wallet(n.payer,pay.root);await wallet(n.swap.refundTo.toRawString(),pay.root);await wallet(n.swap.recipient.toRawString(),receive.root);await load(n.payer);}catch{issues.add('market_wallet_identity_unavailable');}}
   for(const w of wallets)await load(w.address);
  }catch{issues.add('market_current_identity_unavailable');}
  const rootCache=new Map<string,Promise<{state:HistoricalRootArchive['before']['state'];observedAt:string}>>();
  const rootAt=(root:string,seqno:number)=>{const key=`${root}:${seqno}`;let promise=rootCache.get(key);if(!promise){promise=(async()=>{const cached=(await this.ledger.store.pool.query('SELECT snapshot,observed_at FROM market_root_archive_states WHERE network=$1 AND root=$2 AND seqno=$3',[binding.network,root,seqno])).rows[0];if(cached?.snapshot?.sourceMasterchain)return{state:cached.snapshot,observedAt:new Date(cached.observed_at).toISOString()};const state=await this.source.getAccountStateAtSeqno(root,seqno),observedAt=new Date().toISOString();if(!state.shardAccountBoc||!state.anchor||!state.sourceMasterchain||state.sourceMasterchain.seqno!==seqno||state.accountState!=='active')throw Error('master original');const inserted=await this.ledger.store.pool.query('INSERT INTO market_root_archive_states(network,root,seqno,snapshot,observed_at) VALUES($1,$2,$3,$4::jsonb,$5) ON CONFLICT DO NOTHING RETURNING snapshot,observed_at',[binding.network,root,seqno,JSON.stringify(state),observedAt]),stored=inserted.rows[0]??(await this.ledger.store.pool.query('SELECT snapshot,observed_at FROM market_root_archive_states WHERE network=$1 AND root=$2 AND seqno=$3',[binding.network,root,seqno])).rows[0];if(!stored)throw Error('master archive store');return stored.snapshot.sourceMasterchain?{state:stored.snapshot,observedAt:new Date(stored.observed_at).toISOString()}:{state,observedAt};})();rootCache.set(key,promise);}return promise;};
  for(const t of evidence.filter(e=>e.account===binding.pool).map(verifyCurrentT3Transaction).filter(currentMarketNotice)){const seqno=executionSeqnos.get(t.hash);if(!seqno||seqno>cycle.boundary.seqno||!anchors.has(t.hash)){issues.add('market_execution_block_unavailable');continue;}for(const token of [binding.t3,binding.x])try{const before=await rootAt(token.root,seqno-1),after=await rootAt(token.root,seqno);archives.set(`${t.hash}:${token.root}`,{kind:'masterchain-execution-bracket',provider:'configured-ton-data-source',observedAt:before.observedAt>after.observedAt?before.observedAt:after.observedAt,executionSeqno:seqno,before:{seqno:seqno-1,state:before.state},after:{seqno,state:after.state}});}catch{issues.add('market_historical_precision_unavailable');}}
  return{evidence,wallets,dependencies,executionSeqnos,archives,anchors,issues:[...issues].sort()};
 }
}

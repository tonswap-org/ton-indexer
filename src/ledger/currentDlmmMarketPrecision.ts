import { jettonFamily } from '../config/runtimeManifest';
import { isDeepStrictEqual } from 'node:util';
import type { AccountAnchor, ChainHead } from '../data/dataSource';
import { Address, Cell, CellType } from '@ton/core';
import { orderShard } from '../orders/evidence';
import { currentT3ActiveState, type CurrentT3Transaction } from './currentDlmmPhysical';
import { readT3Hub } from './currentT3State';
import { readHistoricalPrecisionContent, type HistoricalRootArchive } from './jettonPrecision';
import type { CurrentDlmmMarketBinding, CurrentDlmmMarketPrecision, CurrentDlmmExecutionAnchor } from './currentDlmmMarketTypes';
function need(v:unknown,why:string):asserts v{if(!v)throw Error(why);}
const hex=(s:string)=>/^[a-f0-9]{64}$/.test(s)?s:Buffer.from(s,'base64').toString('hex');
const keys=(v:object,expected:string)=>Object.keys(v).sort().join(',')===expected;
export function validateCurrentMarketHead(h:ChainHead){need(h&&keys(h,'fileHashHex,rootHashHex,seqno,shard,utime,workchain')&&h.workchain===-1&&h.shard==='-9223372036854775808'&&Number.isSafeInteger(h.seqno)&&h.seqno>0&&Number.isSafeInteger(h.utime)&&h.utime>=0&&/^[a-f0-9]{64}$/.test(h.rootHashHex)&&/^[a-f0-9]{64}$/.test(h.fileHashHex),'market_source_masterchain');}
export function shardAnchor(a:AccountAnchor,head:ChainHead,address:string){const s=a?.shardBlock;need(a&&keys(a,'genUtime,shardBlock')&&s&&keys(s,'fileHashHex,rootHashHex,seqno,shard,workchain')&&s.workchain===0&&/^-?(0|[1-9][0-9]{0,18})$/.test(s.shard)&&BigInt.asIntN(64,BigInt(s.shard)).toString()===s.shard&&BigInt(s.shard)!==0n&&Number.isSafeInteger(s.seqno)&&s.seqno>=0&&/^[a-f0-9]{64}$/.test(s.rootHashHex)&&/^[a-f0-9]{64}$/.test(s.fileHashHex)&&Number.isSafeInteger(a.genUtime)&&a.genUtime>=0&&a.genUtime<=head.utime,'market_source_shard_anchor');const tagged=BigInt.asUintN(64,BigInt(s.shard)),bit=tagged&-tagged,mask=BigInt.asUintN(64,-(bit<<1n));need(bit>=8n&&(Address.parse(address).hash.readBigUInt64BE()&mask)===(tagged&mask),'market_source_shard_account');}
/** This retains the configured source's authenticated containing context. It is
 * not a replacement for that source's consensus verification. */
export function validateCurrentMarketAnchor(a:CurrentDlmmExecutionAnchor,seqno:number,t:CurrentT3Transaction){
 need(a&&keys(a,'afterShardAccountBoc,kind,masterchain,shard')&&a.kind==='configured-source-execution'&&typeof a.afterShardAccountBoc==='string'&&a.afterShardAccountBoc.length<=8*1024*1024,'market_execution_anchor');validateCurrentMarketHead(a.masterchain);need(a.masterchain.seqno===seqno,'market_execution_masterchain');shardAnchor(a.shard,a.masterchain,t.account);need(t.tx.now<=a.shard.genUtime,'market_execution_time');const original=orderShard(a.afterShardAccountBoc,t.account);need(original.accountHash===t.tx.stateUpdate.newHash.toString('hex')&&original.shard.lastTransactionLt===t.tx.lt&&original.shard.lastTransactionHash===BigInt('0x'+t.hash),'market_execution_original');
}
/** Current master families only. The governed stablecoin's reviewed getter
 * supplies six decimals in code; its stored URI is not precision authority. */
export function currentDlmmMarketMaster(b:CurrentDlmmMarketBinding,root:string,boc:string){
 const token=[b.t3,b.x].find(t=>t.root===root);need(token,'market_precision_root');
 const shard=orderShard(boc,root).shard,active=currentT3ActiveState(shard,token.masterCodeHash);let content:Cell,decimals:number,method:'onchain-explicit'|'pinned-stablecoin-6';
 if(root===b.t3.root){const d=readT3Hub(active.data);need(d.walletCodeHash===token.walletCodeHash&&d.proofCodeHash===b.release.templates.T3RecoveryProof,'market_precision_t3_configuration');content=d.metadata;const parsed=readHistoricalPrecisionContent(content);need(parsed.method==='onchain-explicit'&&parsed.decimals!==null,'market_precision_explicit_decimals');decimals=parsed.decimals;method='onchain-explicit';}
 else{const s=active.data.beginParse(),family=jettonFamily(b.release,token),wrapped=token.masterCodeHash===b.release.contracts.WrappedGram?.codeHash;s.loadCoins();
  // WrappedGram's minter has no admin: its state is the supply and the metadata alone.
  if(!wrapped){s.loadMaybeAddress();s.loadMaybeAddress();}
  if(family==='jetton-v21'){content=s.loadRef();s.endParse();const parsed=readHistoricalPrecisionContent(content);need(parsed.method==='onchain-explicit'&&parsed.decimals!==null,'market_precision_explicit_decimals');decimals=parsed.decimals;method='onchain-explicit';}
  else{need(family==='stablecoin','market_precision_family');const code=s.loadRef();need([CellType.Ordinary,CellType.Library].includes(code.type)&&code.hash().toString('hex')===token.walletCodeHash,'market_precision_wallet_pin');content=s.loadRef();s.endParse();decimals=6;method='pinned-stablecoin-6';}
 }
 need(decimals>=0&&decimals<=18&&decimals===token.decimals,'market_precision_release_decimals');return{shard,active,decimals,method,contentHash:content.hash().toString('hex')};
}
export function resolveCurrentDlmmMarketPrecision(b:CurrentDlmmMarketBinding,root:string,executionSeqno:number,archive:HistoricalRootArchive|null,execution:CurrentDlmmExecutionAnchor|null=null):CurrentDlmmMarketPrecision{
 const token=[b.t3,b.x].find(t=>t.root===root);need(token,'market_precision_root');const base={root,rootCodeHash:token.masterCodeHash,walletCodeHash:token.walletCodeHash,archive:null as HistoricalRootArchive|null};
 try{if(archive){need(keys(archive,'after,before,executionSeqno,kind,observedAt,provider'),'market_precision_archive_shape');let bytes=0;for(const p of [archive.before,archive.after]){need(p?.state&&keys(p,'seqno,state')&&Object.keys(p.state).every(k=>['accountState','anchor','balance','codeBoc','codeHash','dataBoc','lastTxHash','lastTxLt','shardAccountBoc','sourceMasterchain'].includes(k)),'market_precision_archive_shape');if(p.state.sourceMasterchain)validateCurrentMarketHead(p.state.sourceMasterchain);if(p.state.anchor&&p.state.sourceMasterchain)shardAnchor(p.state.anchor,p.state.sourceMasterchain,root);for(const value of Object.values(p.state)){if(typeof value==='string')bytes+=value.length;}need(bytes<=8*1024*1024,'market_precision_byte_bound');}base.archive=structuredClone(archive);}need(execution,'market_execution_source_context_unavailable');validateCurrentMarketHead(execution.masterchain);need(execution.masterchain.seqno===executionSeqno,'market_execution_masterchain');need(archive,'market_precision_archive_unavailable');need(archive.kind==='masterchain-execution-bracket'&&archive.provider==='configured-ton-data-source'&&Number.isSafeInteger(executionSeqno)&&executionSeqno>0&&archive.executionSeqno===executionSeqno&&archive.before.seqno===executionSeqno-1&&archive.after.seqno===executionSeqno&&new Date(archive.observedAt).toISOString()===archive.observedAt,'market_precision_bracket');
  const parsed = [archive.before, archive.after].map(point => {
    const s = point.state;
    need(s.sourceMasterchain, 'market_precision_source_context_unavailable');
    validateCurrentMarketHead(s.sourceMasterchain);
    need(s.sourceMasterchain.seqno === point.seqno && s.sourceMasterchain.utime <= execution.masterchain.utime
      && (point === archive.before || isDeepStrictEqual(s.sourceMasterchain, execution.masterchain)), 'market_precision_source_context');
    need(s.anchor, 'market_precision_original_anchor');
    shardAnchor(s.anchor, s.sourceMasterchain, root);
    need(s.shardAccountBoc && Number.isSafeInteger(s.anchor.genUtime) && s.anchor.genUtime >= 0
      && s.accountState === 'active', 'market_precision_original_root');
    const p = currentDlmmMarketMaster(b, root, s.shardAccountBoc);
    // Historical captures may omit this redundant field. If present it must
    // describe the same code that master authenticated against the release.
    need((!Object.hasOwn(s, 'codeHash') || s.codeHash === p.active.code.hash().toString('hex'))
      && String(p.shard.lastTransactionLt) === s.lastTxLt
      && p.shard.lastTransactionHash.toString(16).padStart(64, '0') === hex(s.lastTxHash ?? '')
      && p.active.code.toBoc().toString('base64') === s.codeBoc
      && p.active.data.toBoc().toString('base64') === s.dataBoc, 'market_precision_root_identity');
    return p;
  });
  // The V21/governed master can upgrade or alter metadata. A bracket with root
  // activity cannot rule out a transient change inside that same block.
  need(parsed[0].shard.lastTransactionLt===parsed[1].shard.lastTransactionLt&&parsed[0].shard.lastTransactionHash===parsed[1].shard.lastTransactionHash,'market_precision_root_changed_in_block');
  need(parsed[0].contentHash===parsed[1].contentHash&&parsed[0].decimals===parsed[1].decimals,'market_precision_changed');return{...base,status:'resolved',decimals:parsed[0].decimals,method:parsed[0].method,contentHash:parsed[0].contentHash,issues:[]};
 }catch(error){return{...base,status:'unresolved',decimals:null,method:null,contentHash:null,issues:[error instanceof Error?error.message:'market_precision_unavailable']};}
}

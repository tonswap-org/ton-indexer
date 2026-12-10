import { Address, beginCell, Cell, Dictionary, type Slice } from '@ton/core';

/** Current native holders only. A caller must authenticate the code/address
 * before using this layout; getters cannot select or substitute a layout. */
export const OWED_ROLES = ['Governance','MerkleClaim','SwapCoordinator','PerpsEngine','RiskVault','OptionVault','FeeRouter','BuybackExecutor','EmissionsSplitter','CoverVault'] as const;
export type OwedRole = typeof OWED_ROLES[number] | 'DlmmPool' | 'LaunchpadSale';
export type OwedManifest = { contracts: Partial<Record<string,{address:string;codeHash:string}>>; templates: {DlmmPool:string};
  tokens: readonly {root:string;masterCodeHash:string;walletCodeHash:string;symbol:string;decimals:number}[];
  spotMarkets: readonly {pool:string;symbol:string;binSpacing:number;feePips:number;xDecimals:number}[] };
const fail=()=>Error('Unverified current owed holder');
export function owedCheck(value:unknown):asserts value {if(!value)throw fail();}
const s=(c:Cell)=>{owedCheck(!c.isExotic);return c.beginParse();};
const addr=(v:Slice)=>{const a=v.loadAddress().toRawString();owedCheck(/^0:[0-9a-f]{64}$/.test(a)&&!/^0:0+$/.test(a));return a;};
const onlyRead=()=>{throw fail();};
// Release-bound holders end with their activity relay (platform_activity.tolk platform_activity_peer,
// governance_activity.tolk governance_relay): a tonswap-release-v2 deployment binds it to its FeeRouter.
const activityRelay=(r:Slice,manifest:OwedManifest)=>owedCheck(addr(r)===manifest.contracts.FeeRouter?.address);
type VerifiedSale = { address:string; codeHash:string; identityHash:string; project:string };
const verifiedSales = new WeakMap<OwedManifest,VerifiedSale>();

/** Bind the factory-authenticated sale to one resolved copy of its release. */
export function withOwedSale<T extends OwedManifest>(manifest:T, sale:VerifiedSale):T {
  const resolved = {...manifest};
  verifiedSales.set(resolved, sale);
  return resolved;
}

export function owedHolderPin(manifest:OwedManifest,holder:string,allowPublicPoolCandidate=false):{role:OwedRole;codeHash:string} {
  owedCheck(/^0:[0-9a-f]{64}$/.test(holder)&&!/^0:0+$/.test(holder)&&Address.parse(holder).toRawString()===holder);
  const matches=OWED_ROLES.filter(role=>manifest.contracts[role]?.address===holder);
  if(matches.length===1)return{role:matches[0],codeHash:manifest.contracts[matches[0]]!.codeHash};
  const sale=verifiedSales.get(manifest);
  if(matches.length===0&&sale?.address===holder)return {role:'LaunchpadSale',codeHash:sale.codeHash};
  owedCheck(matches.length===0&&(allowPublicPoolCandidate||manifest.spotMarkets.some(m=>m.pool===holder)));return{role:'DlmmPool',codeHash:manifest.templates.DlmmPool};
}
export type OwedArchiveState={count:bigint;root:bigint;total:bigint;frontier:Map<number,bigint>};
export function emptyOwedArchive():OwedArchiveState {
  let h=beginCell().storeUint(0,8).endCell().hash();for(let i=0;i<64;i++)h=beginCell().storeUint(3,8).storeBuffer(h).storeBuffer(h).endCell().hash();
  return{count:0n,root:BigInt('0x'+h.toString('hex')),total:0n,frontier:new Map()};
}
export function readOwedArchive(cell:Cell|null):OwedArchiveState {
  if(!cell)return emptyOwedArchive();const q=s(cell),count=q.loadUintBig(65),root=q.loadUintBig(256),total=q.loadCoins(),frontier=new Map(q.loadDict(Dictionary.Keys.Uint(8),Dictionary.Values.BigUint(256)));q.endParse();
  owedCheck(count>0n&&count<=1n<<64n&&total<1n<<120n&&[...frontier.keys()].every(k=>k<64));return{count,root,total,frontier};
}
const slotCodec={serialize:onlyRead,parse(q:Slice){const out={master:addr(q),wallet:q.loadMaybeAddress()?.toRawString()??null,gas:q.loadUint(32),gram:q.loadCoins(),optional:q.loadBit(),budget:q.loadRef()};q.endParse();owedCheck(!out.budget.isExotic);return out;}};
const bookCodec={serialize:onlyRead,parse(q:Slice){const total=q.loadCoins(),count=q.loadUint(16),entries=q.loadDict(Dictionary.Keys.Address(),Dictionary.Values.BigVarUint(4)),archive=readOwedArchive(q.loadMaybeRef());q.endParse();let sum=archive.total;
  owedCheck(count===entries.size&&count<=1024);for(const[owner,amount]of entries){owedCheck(owner.workChain===0&&amount>0n&&amount<1n<<120n);sum+=amount;}
  owedCheck(sum===total&&total<1n<<120n);return{total,count,entries,archive};}};
export function readDebtJournal(s:Slice, owedRoot:Cell|null, slots:{has(key:number):boolean}) {
  const nextId = s.loadUintBig(64), journal = s.loadUintBig(256);
  const totals = Dictionary.loadDirect(Dictionary.Keys.Uint(8), {
    serialize: onlyRead,
    parse(value: Slice) {
      const amount = value.loadCoins();
      value.endParse();
      return amount;
    },
  }, owedRoot);
  for (const [slot] of totals) owedCheck(slots.has(slot));
  if (!nextId) owedCheck(journal === 0n && !totals.size);
  return { nextId, journal, totals };
}

export function readHolderLedger(data:Cell,role:OwedRole,manifest:OwedManifest,holder:string){
  const q=s(data),expected=(name:string)=>{const value=manifest.contracts[name]?.address;owedCheck(value);return value;},peer=(r:Slice,name:string)=>owedCheck(addr(r)===expected(name));
  let ledger:Cell,kind:'plain'|'managed'|'coordinator'|'pool'='managed';
  if(role==='Governance'){
    owedCheck(q.loadUint(8)<=1);q.loadMaybeAddress();q.loadUint(32);q.loadUintBig(64);q.loadUint(32);const a=s(q.loadRef());ledger=a.loadRef();a.loadRef();const treasury=a.loadMaybeAddress();owedCheck(!treasury||treasury.toRawString()===expected('Treasury'));activityRelay(a,manifest);a.endParse();
    if(q.loadBit()){peer(q,'MerkleClaim');q.loadUintBig(120);q.loadUintBig(120);}q.loadMaybeRef();q.loadUint(16);q.loadRef();q.loadRef();kind='plain';
  }else if(role==='MerkleClaim'){
    q.loadRef();peer(q,'Governance');const a=s(q.loadRef());ledger=a.loadRef();a.loadRef();peer(a,'Treasury');a.endParse();q.loadMaybeRef();q.loadMaybeRef();q.loadUintBig(120);q.loadUintBig(120);kind='plain';
  }else if(role==='LaunchpadSale'){
    const sale = verifiedSales.get(manifest);
    owedCheck(sale?.address===holder && q.loadRef().hash().toString('hex')===sale.identityHash && q.loadMaybeRef());
    ledger=q.loadRef();
    q.loadRef();
  }else if(role==='DlmmPool'){
    const market=manifest.spotMarkets.find(m=>m.pool===holder);owedCheck(market);q.loadUint(8);owedCheck(q.loadUint(16)===market.binSpacing&&q.loadUint(32)===market.feePips&&q.loadUint(8)===market.xDecimals);q.loadInt(32);q.loadCoins();q.loadUint(16);q.loadUint(16);q.loadUint(8);ledger=q.loadRef();q.loadRef();q.loadRef();const cold=s(q.loadRef());peer(cold,'DlmmPoolFactory');peer(cold,'FeeRouter');peer(cold,'Treasury');cold.loadMaybeRef();cold.loadRef();cold.endParse();kind='pool';
  }else if(role==='SwapCoordinator'||role==='CoverVault'){
    peer(q,'Governance');peer(q,'Treasury');ledger=q.loadRef();q.loadRef();kind=role==='SwapCoordinator'?'coordinator':'managed';
  }else if(role==='PerpsEngine'||role==='OptionVault'){
    // PxStorage ends with the engine's owedCursor (the next debt id its sweep pass visits).
    peer(q,'Governance');q.loadBit();q.loadRef();ledger=q.loadRef();q.loadRef();q.loadRef();if(role==='PerpsEngine')q.loadUintBig(64);
  }else if(role==='RiskVault'){
    peer(q,'Governance');q.loadBit();peer(q,'Treasury');ledger=q.loadRef();q.loadRef();q.loadMaybeRef();q.loadMaybeRef();q.loadUint(16);activityRelay(q,manifest);
  }else if(role==='FeeRouter'){
    peer(q,'Governance');q.loadRef();ledger=q.loadRef();q.loadRef();q.loadCoins();q.loadUint(16);q.loadCoins();
  }else if(role==='BuybackExecutor'){
    const peers=s(q.loadRef());peer(peers,'Governance');peer(peers,'Treasury');peer(peers,'GasVault');peers.endParse();q.loadMaybeRef();ledger=q.loadRef();q.loadRef();q.loadCoins();q.loadCoins();q.loadUint(32);
  }else{
    owedCheck(role==='EmissionsSplitter');const peers=s(q.loadRef());peer(peers,'Governance');peer(peers,'Treasury');peer(peers,'GasVault');peers.endParse();ledger=q.loadRef();q.loadRef();q.loadRef();const claim=q.loadMaybeAddress();owedCheck(!claim||claim.toRawString()===expected('MerkleClaim'));q.loadCoins();q.loadCoins();q.loadUint(32);q.loadUint(32);q.loadCoins();q.loadCoins();kind='plain';
  }
  q.endParse();
  const l = s(ledger);
  const slots = l.loadDict(Dictionary.Keys.Uint(8), slotCodec);
  const owedRoot = l.loadMaybeRef();
  owedCheck(slots.size <= 16);
  for (const [, slot] of slots) owedCheck(manifest.tokens.some(t => t.root === slot.master));
  if (role === 'LaunchpadSale') {
    owedCheck(slots.size===2 && slots.get(0)?.master===expected('T3Hub') && slots.get(1)?.master===verifiedSales.get(manifest)?.project);
  }
  if (role === 'SwapCoordinator' && slots.size) {
    owedCheck(slots.size === 1 && slots.get(0)?.master === expected('T3Hub'));
  }

  // A pool additionally stores its busy bitmap and two optional dictionaries. Managed
  // holders append one optional recovery dictionary. These suffixes also occur in V1.
  const suffixBits = kind === 'pool' ? 258 : kind === 'plain' ? 0 : 1;
  const accountLedger = l.remainingBits === suffixBits + 64 + 256;
  owedCheck(accountLedger || (role !== 'LaunchpadSale' && l.remainingBits === suffixBits));
  const debt = accountLedger ? readDebtJournal(l, owedRoot, slots) : null;
  if (kind === 'pool') {
    l.loadUintBig(256);
    l.loadMaybeRef();
    l.loadMaybeRef();
  } else if (kind !== 'plain') {
    l.loadMaybeRef();
  }
  l.endParse();

  if (debt) return { format: 'accounts' as const, slots, ...debt };
  const owed = Dictionary.loadDirect(Dictionary.Keys.Uint(8), bookCodec, owedRoot);
  for (const [slot] of owed) owedCheck(slots.has(slot));
  return { format: 'archive' as const, slots, owed };
}

export function readCurrentOwedState(data: Cell, role: OwedRole, manifest: OwedManifest, holder: string) {
  const state = readHolderLedger(data, role, manifest, holder);
  owedCheck(state.format === 'archive');
  return { slots: state.slots, owed: state.owed };
}
/** Verify one native append from the authenticated previous frontier. */
export function verifyOwedArchiveAppend(before:OwedArchiveState,after:OwedArchiveState,holder:string,slot:number,owner:string,amount:bigint){
  const hash=(c:Cell)=>BigInt('0x'+c.hash().toString('hex')),pair=(a:bigint,b:bigint)=>hash(beginCell().storeUint(3,8).storeUint(a,256).storeUint(b,256).endCell());
  owedCheck(before.count<1n<<64n&&after.count===before.count+1n&&amount>0n&&after.total===before.total+amount);
  let node=hash(beginCell().storeUint(1,8).storeAddress(Address.parse(holder)).storeUint(slot,8).storeUint(before.count,64).storeAddress(Address.parse(owner)).storeUint(amount,120).endCell()),zero=hash(beginCell().storeUint(0,8).endCell()),cursor=before.count,stored=false;const frontier=new Map(before.frontier);
  for(let level=0;level<64;level++,cursor>>=1n){if(cursor&1n){const left=frontier.get(level);owedCheck(left!==undefined);node=pair(left,node);}else{if(!stored){if(!cursor)frontier.clear();frontier.set(level,node);stored=true;}node=pair(node,zero);}zero=pair(zero,zero);}
  // A count that becomes a power of two keeps only the merged subtree (owed_archive.tolk append).
  if(!stored)frontier.clear();
  owedCheck(node===after.root&&frontier.size===after.frontier.size&&[...frontier].every(([level,value])=>after.frontier.get(level)===value));return true;
}

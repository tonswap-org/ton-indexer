import { recoveryChildrenInHistory } from './currentRecoveryPayments';
import { decodeOrderFactoryData } from '../orders/state';
import { currentOrderWalletAbsent } from './currentDlmmOrderAbsence';
import { currentDlmmOrderCandidate } from './currentDlmmOrderDiscovery';
import { ownerConnectedProtocolNodes, currentProtocolPins } from './currentProtocolEvents';
import { readCurrentDlmmOrderCreations } from './currentDlmmOrderProof';
import { discoverCurrentLaunchpad, currentLaunchpadChildren } from './currentLaunchpadDiscovery';
import { LAUNCH_OP } from './currentLaunchpadState';
import { readLaunchpadProjectToken } from '../runtime/launchpadEvidenceState';
import { createJettonWalletReader } from '../data/jettonWallet';
import { assertPoolIdentity } from '../runtime/spotOperationEvidence';
import { verifySpotPoolData } from './currentDlmmPhysical';
import { decodeRouteCont, decodeSwap } from './currentDlmmState';
import { verifyFrozenProductHistory } from '../runtime/productEvidence';
import { readBoundCurrentPerpsEngine, decodeNativePerpsRiskState } from './currentPerpsProof';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { decodeOptionFactory, decodeOptionVault, decodeOptionManager, optionChildAddress } from './currentOptionsState';
import { archiveBindingKey } from './publication';
import type { OwnerCycle, RefreshDependency } from './cycle';
import type { WalletIdentityStore } from './identities';
import { type LedgerT3Hub } from "./t3";
import { readT3Hub, readCurrentT3Wallet } from "./currentT3State";
import { t3Delivery } from "./currentT3Wire";
import { Address, Cell } from "@ton/core";
import type { ChainSource } from "../data/dataSource";
import type { Network } from "../models";
import type { LedgerAsset, LedgerRelatedAccount } from "./types";
import type { LedgerChain, ProjectionInput } from "./project";
import { PostgresLedgerStore } from "./store";
import { canonicalLedgerAddress, canonicalLedgerHash } from "./normalize";
import {
  INTERNAL,
  NOTIFY,
  TRANSFER,
  opcode,
  ordinaryOpcode,
  tokenWire,
} from "./wire";
import { readLedgerTransactionState } from "./archive";
const addr = (value?: string) => {
  try {
    return value ? canonicalLedgerAddress(value) : null;
  } catch {
    return null;
  }
};
export type LedgerGraphOptions = {
  jettonRoots?: string[];
  maxRelatedAccounts?: number;
  optionFactory?: string;
  optionVault?: string;
  t3Hub?: string;
  t3Root?: string;
  perpsEngine?: string;
  t3RedemptionBinding?: import('./bindings').LedgerT3RedemptionBinding;
  currentOptionsBinding?: import('./currentOptionsProof').NativeOptionProofBinding;
  currentPerpsBinding?: import('./currentPerpsProof').NativePerpsProofBinding;
  currentDlmmBinding?: import('./currentDlmmPhysical').CurrentDlmmConfigBinding;
  currentLaunchpadBinding?: import('./currentLaunchpadProof').CurrentLaunchpadBinding;
};

export class LedgerGraphBuilder {
  constructor(
    private network: Network,
    private source: ChainSource,
    private store: PostgresLedgerStore,
    private identities: WalletIdentityStore,
    private refresh: RefreshDependency,
    private options: LedgerGraphOptions = {},
  ) {}
  /** Message targets already proven unable to be a Launchpad child; see currentLaunchpadChildren. */
  private readonly neverLaunchpadChild = new Set<string>();
  async build(owner: string, generation: string, cycle: OwnerCycle) {
    const { jettonRoots = [], maxRelatedAccounts = 256 } = this.options;
    const chains = new Map<string, LedgerChain>(),
      wallets = new Map<string, LedgerAsset>(),
      t3Hubs = new Map<string, LedgerT3Hub>(),
      issues = new Set<string>();
    const options = { at: cycle.boundary, signal: cycle.signal };
    const source = {
      getAccountState: (account: string) => this.source.getAccountState(account, options),
      runGetMethod: (account: string, method: string, args: Parameters<ChainSource['runGetMethod']>[2] = []) =>
        this.source.runGetMethod(account, method, args, options),
    };
    const bindings: Record<string, boolean> = {}, pendingAccounts = new Set<string>(), unsolicited = new Set<string>();
    const loading = new Map<string, Promise<void>>();
    let buildFailure: unknown;
    let active = 0;
    const waiters: Array<() => void> = [];
    const limited = async <T>(work: () => Promise<T>): Promise<T> => {
      if (active >= 4) await new Promise<void>(resolve => waiters.push(resolve));
      else active++;
      try { return await work(); }
      finally { const next = waiters.shift(); if (next) next(); else active--; }
    };
    // `named` marks an account that only a message names (a counterparty of some
    // transfer). Anyone can make an owner's history name any number of those, so
    // they have their own allowance and can never use up the one that the
    // release's contracts and the owner's positions are loaded under.
    const load = async (account: string, role: LedgerRelatedAccount["role"], knownGeneration?: string, named = false) => {
      if (chains.has(account)) {
        if (role === "owned_jetton_wallet") chains.get(account)!.role = role;
        if (!named) unsolicited.delete(account);
        await loading.get(account); return;
      }
      if (named ? unsolicited.size >= maxRelatedAccounts : chains.size - unsolicited.size >= maxRelatedAccounts) {
        issues.add("related_account_limit_reached");
        // Reading the same history again cannot shrink what it names; only discovery work is retried.
        if (!named) pendingAccounts.add(account);
        return;
      }
      if (named) unsolicited.add(account);
      const chain: LedgerChain = { account, generation: null, historyComplete: false, atBoundary: false, role, transactions: [] };
      chains.set(account, chain);
      const work = limited(async () => {
        if (knownGeneration) {
          const run = (await this.store.pool.query(
            "SELECT source_complete,complete,head_lt::text,head_hash,head_observed_at FROM ledger_runs WHERE generation=$1",
            [knownGeneration])).rows[0];
          chain.generation = knownGeneration;
          chain.historyComplete = run?.source_complete === true || run?.complete === true;
          chain.atBoundary = chain.historyComplete;
          chain.headLt = run?.head_lt ?? null; chain.headHash = run?.head_hash ?? null;
          chain.checkedAt = run?.head_observed_at ? new Date(run.head_observed_at).toISOString() : null;
        } else {
          const refreshed = await this.refresh(account, cycle);
          chain.generation = refreshed.generation; chain.historyComplete = refreshed.complete;
          chain.atBoundary = refreshed.atBoundary; chain.headLt = refreshed.head?.lt ?? null; chain.headHash = refreshed.head?.hash ?? null;
          chain.checkedAt = refreshed.atBoundary ? new Date().toISOString() : null;
        }
        if (!chain.atBoundary) { pendingAccounts.add(account); issues.add("related_account_refresh_pending"); }
        if (!chain.historyComplete) issues.add("related_account_history_incomplete");
        // Refresh failure is separate from the durable chain. A storage failure
        // aborts this build; it can never masquerade as an empty physical chain.
        if (chain.generation) chain.transactions = (await this.store.rawHistory(chain.generation)).map(item => item.raw);
      });
      loading.set(account, work);
      try { await work; }
      catch (error) { buildFailure ??= error; throw error; }
    };
    const wallet = async (
      value: string,
      role: LedgerRelatedAccount["role"],
      named = false,
    ) => {
      const canonical = addr(value);
      if (!canonical) return null;
      const identity = await this.identities.resolve(canonical, cycle);
      if (!identity) return null;
      wallets.set(canonical, identity);
      await load(
        canonical,
        identity.owner === owner ? "owned_jetton_wallet" : role,
        undefined,
        named && identity.owner !== owner,
      );
      return identity;
    };
    const discoverWallet = async (root: string, party: string, role: LedgerRelatedAccount["role"], issue: string) => {
      const key = `wallet:${party}:${root}`;
      bindings[key] = false;
      const result = await this.identities.reader.wallet(root, party, options);
      if (result.status === 'not_deployed') { bindings[key] = true; await load(result.wallet, role); return result; }
      if (result.status === 'ok') {
        if (!await wallet(result.wallet, role)) issues.add(issue);
        else bindings[key] = true;
        return result;
      }
      issues.add(issue);
      // Stored qualification remains usable evidence through getter outages.
      const prior = await this.identities.known(party, root, cycle);
      if (prior?.wallet) { bindings[key] = true; wallets.set(prior.wallet, prior); await load(prior.wallet, role); }
      return result;
    };
    const ownerWallet = (root: string) => discoverWallet(root, owner, 'owned_jetton_wallet', 'configured_wallet_discovery_unresolved');
    await load(owner, "owner", generation);
    await Promise.all([...new Set([...jettonRoots, ...(this.options.t3Root ? [this.options.t3Root] : [])])].sort().map(ownerWallet));
    for (const tx of chains.get(owner)!.transactions) {
      for (const msg of [tx.inMessage, ...tx.outMessages]) {
        if (!msg) continue;
        const op = ordinaryOpcode(msg);
        if (
          op === TRANSFER &&
          addr(msg.source) === owner &&
          msg.destination
        )
          await wallet(msg.destination, "owned_jetton_wallet", true);
        if (op === NOTIFY && addr(msg.destination) === owner && msg.source)
          await wallet(msg.source, "owned_jetton_wallet", true);
      }
    }
    const inspected = new Set<string>();
    const inspectOwned = async () => {
      for (const chain of [...chains.values()])
        if (
          chain.role === "owned_jetton_wallet" &&
          !inspected.has(chain.account)
        ) {
          inspected.add(chain.account);
          for (const tx of chain.transactions) {
            for (const msg of [tx.inMessage, ...tx.outMessages]) {
              if (!msg) continue;
              const wire = tokenWire(msg), privateDelivery=t3Delivery(msg);
              if ((!wire || wire.op !== INTERNAL) && !(privateDelivery&&this.options.t3RedemptionBinding&&wallets.get(chain.account)?.master===this.options.t3RedemptionBinding.hub))
                continue;
              const counterpart =
                addr(msg.source) === chain.account
                  ? addr(msg.destination)
                  : addr(msg.source);
              if (
                counterpart &&
                counterpart !== wallets.get(chain.account)?.master
              )
                await wallet(counterpart, "counterparty", true);
            }
          }
        }
    };
    await inspectOwned();
    const references = (target: string | null) => Boolean(target && [...chains.values()].some(chain =>
      (chain.role === 'owner' || chain.role === 'owned_jetton_wallet') && chain.transactions.some(tx =>
        [tx.inMessage, ...tx.outMessages].some(message => addr(message?.source) === target || addr(message?.destination) === target ||
          tokenWire(message)?.owner === target))));
    const t3Address=addr(this.options.t3Hub), t3Binding=this.options.t3RedemptionBinding;
    if(t3Address){
      bindings[`t3:${t3Address}`]=false;
      try {
        if(!t3Binding||t3Binding.hub!==t3Address||t3Binding.root!==t3Address||t3Binding.network!==this.network)throw Error('T3 release binding unavailable');
        const state=await source.getAccountState(t3Address);
        if(state.accountState!=='active'||!state.codeBoc||!state.dataBoc||Cell.fromBase64(state.codeBoc).hash().toString('hex')!==t3Binding.hubCodeHash)throw Error('T3 hub code mismatch');
        const hubState=readT3Hub(state.dataBoc);
        if(hubState.configHash!==t3Binding.configHash||hubState.walletCodeHash!==t3Binding.walletCodeHash||hubState.proofCodeHash!==t3Binding.proofCodeHash||hubState.governance!==t3Binding.governance)throw Error('T3 immutable config mismatch');
        await load(t3Address,'counterparty');
        await ownerWallet(t3Address);
        for(const route of t3Binding.reserveRoutes){
          const slot=hubState.slots.get(route.slot),policy=hubState.policies.get(route.slot);
          if(!slot||!policy||slot.master!==route.root||(slot.wallet!==route.vault&&!(route.slot===2&&slot.wallet===null))||policy.scale!==route.scale||policy.codeHash!==route.walletCodeHash)throw Error('T3 reserve binding mismatch');
          if(route.slot===2&&slot.wallet===null)continue;
          const asset=await wallet(route.vault,'counterparty');
          if(asset?.owner!==t3Address||asset.master!==route.root)throw Error('T3 reserve wallet identity');
          await ownerWallet(route.root);
        }
        t3Hubs.set(t3Address,{address:t3Address,root:t3Address,codeHash:t3Binding.hubCodeHash,redemptionBinding:t3Binding,reserveRoots:t3Binding.reserveRoutes.map(r=>r.root),vaults:t3Binding.reserveRoutes.map(r=>r.vault)});
        bindings[`t3:${t3Address}`]=true;
        await inspectOwned();
      }catch{issues.add('t3_hub_identity_or_reserve_unresolved');}
    }
    const archiveFailures = new Set<string>();
    const stateAt: ProjectionInput["stateAt"] = async (account, lt, hash, successor) => {
      const canonicalHash = canonicalLedgerHash(hash);
      const next = lt === '0' ? successor : undefined;
      const key = archiveBindingKey(account, lt, canonicalHash, next);
      bindings[key] = false;
      try {
        const snapshot = await readLedgerTransactionState(this.store.pool, this.source, this.network, account,
          { lt, hash: canonicalHash }, cycle.boundary, { signal: cycle.signal, successor: next });
        if (!snapshot) archiveFailures.add(key);
        // A decoder may already have caught one failed lookup. A later success
        // in this cycle cannot erase that lost input and permit degradation.
        bindings[key] = Boolean(snapshot) && !archiveFailures.has(key);
        return snapshot;
      } catch (error) {
        archiveFailures.add(key); bindings[key] = false;
        throw error;
      }
    };
    let currentPerpsBinding: import('./currentPerpsProof').NativePerpsProofBinding | undefined;
    if (this.options.currentPerpsBinding && references(this.options.currentPerpsBinding.perps.engine.toRawString())) {
      const b=this.options.currentPerpsBinding,p=b.perps,engine=p.engine.toRawString(),risk=p.riskVault.toRawString(),root=p.t3Root.toRawString(),key=`current-perps:${engine}`;
      bindings[key]=false;
      try {
        const active=async(address:string,pin:string)=>{const state=await source.getAccountState(address);if(!state.shardAccountBoc)throw Error('Original current Perps account unavailable');return activeOrderAccount(orderShard(state.shardAccountBoc,address).shard,pin);};
        const state=readBoundCurrentPerpsEngine((await active(engine,p.engineHash)).data,b);
        await load(engine,'counterparty');await load(risk,'counterparty');
        const originalHistory=async(account:string)=>{
          const chain=chains.get(account);if(!chain?.historyComplete||!chain.atBoundary)throw Error('Complete frozen history unavailable');
          return Promise.all(chain.transactions.map(async raw=>{
            if(!raw.rawBoc||!raw.prevTransactionLt||!raw.prevTransactionHash)throw Error('Frozen original unavailable');
            const before=await stateAt(account,raw.prevTransactionLt,raw.prevTransactionHash,raw),after=await stateAt(account,raw.lt,raw.hash);
            if(!before?.state.shardAccountBoc||!after?.state.shardAccountBoc)throw Error('Frozen boundary unavailable');
            return {evidence:{account,transactionBoc:raw.rawBoc,beforeShardAccountBoc:before.state.shardAccountBoc,afterShardAccountBoc:after.state.shardAccountBoc}};
          }));
        };
        const pinnedData=async(account:string,pin:string)=>{
          const current=await source.getAccountState(account);if(!current.shardAccountBoc)throw Error('Original current state unavailable');
          const shard=orderShard(current.shardAccountBoc,account).shard;
          if(shard.account?.storage.state.type==='active')return activeOrderAccount(shard,pin).data;
          const rows=await originalHistory(account);verifyFrozenProductHistory(rows,shard,pin);
          // The complete original chain ties the frozen StateInit commitment to
          // this exact last active state. It is identity evidence, not a getter.
          const last=rows.map(r=>verifyOrderTransaction(r.evidence)).sort((a,b)=>a.tx.lt<b.tx.lt?-1:1).flatMap(r=>[r.before,r.after]).filter(a=>a.account?.storage.state.type==='active').at(-1);
          if(!last)throw Error('Frozen code identity unavailable');return activeOrderAccount(last,pin).data;
        };
        const riskWallet=decodeNativePerpsRiskState(await pinnedData(risk,b.riskVaultHash),b).slots.get(0)?.wallet?.toRawString()??null;
        for(const pool of state.book.markets.values()) {await active(pool.pool.toRawString(),p.poolHash);await load(pool.pool.toRawString(),'counterparty');}
        for(const [party,expected] of [[owner,null],[engine,state.ledger.slots.get(0)?.wallet?.toRawString()??null],[risk,riskWallet]] as const){
          const selected=await this.identities.reader.identity(root,party,options),walletKey=`wallet:${party}:${root}`;
          bindings[walletKey]=false;
          if(selected.walletCode.hash().toString('hex')!==p.t3WalletHash||expected&&selected.wallet!==expected)throw Error('Current Perps wallet identity');
          await load(selected.wallet,party===owner?'owned_jetton_wallet':'counterparty');
          const walletData=await pinnedData(selected.wallet,p.t3WalletHash);
          const storage=readCurrentT3Wallet(walletData);
          if(storage.owner!==party||storage.master!==root||storage.proofCodeHash!==b.proofCodeHash)throw Error('Current Perps wallet storage identity');
          wallets.set(selected.wallet,{kind:'jetton',id:`${this.network}:jetton:${root}`,master:root,owner:party,wallet:selected.wallet,decimals:9,symbol:'T3'});bindings[walletKey]=true;
        }
        currentPerpsBinding=b;bindings[key]=true;
      }catch{issues.add('perps_current_discovery_unavailable');}
    } else if(this.options.perpsEngine&&references(addr(this.options.perpsEngine))) {
      bindings[`current-perps:${this.options.perpsEngine}`]=false;issues.add('perps_current_release_binding_unconfigured');
    }
    let currentDlmmBinding: import('./currentDlmmPhysical').CurrentDlmmProofBinding|undefined;
    if(this.options.currentDlmmBinding){
      const configured=this.options.currentDlmmBinding,qualified:import('./currentDlmmPhysical').CurrentDlmmProofBinding['pools']=[];
      const orderCandidates=new Map<string,ReturnType<typeof currentDlmmOrderCandidate>>(),orderFactory=configured.release.contracts.SpotOrderFactory;
      const requests=(chains.get(owner)?.transactions??[]).flatMap(t=>t.outMessages).filter(m=>!m.bounced&&addr(m.destination)===orderFactory?.address&&opcode(m)===0x4f435254);
      const orderKey=orderFactory?`current-dlmm-orders:${orderFactory.address}`:null;
      if(orderFactory&&requests.length){
        bindings[orderKey!]=false;
        try{
          const current=await source.getAccountState(orderFactory.address);if(!current.shardAccountBoc)throw Error('Original current order factory unavailable');
          const state=activeOrderAccount(orderShard(current.shardAccountBoc,orderFactory.address).shard,orderFactory.codeHash),{code,relay}=decodeOrderFactoryData(state.data);
          if(relay.toRawString()!==configured.release.contracts.FeeRouter?.address)throw Error('Order factory relay differs from the release FeeRouter. 注文ファクトリーのリレーがリリース指定の FeeRouter と一致しません。');
          for(const message of requests){if(!message.body)continue;try{const candidate=currentDlmmOrderCandidate(Cell.fromBase64(message.body),owner,configured,code);orderCandidates.set(candidate.order,candidate);}catch{/* A rejected malformed request supplies no child authority. */}}
          if(orderCandidates.size>maxRelatedAccounts)throw Error('Current order discovery bound');
          if(orderCandidates.size){await load(orderFactory.address,'counterparty');for(const candidate of orderCandidates.values())await load(candidate.order,'counterparty');}
          else bindings[orderKey!]=true;
        }catch{issues.add('dlmm_current_order_discovery_unavailable');}
      }
      // A coordinator route names its second pool only inside the owner's SWP3
      // continuation; that pool and the coordinator's T3 wallet are route evidence.
      const coordinator=configured.release.contracts.SwapCoordinator?.address,routePools=new Set<string>();
      if(coordinator)for(const tx of chains.get(owner)?.transactions??[])for(const message of tx.outMessages){
        const transfer=tokenWire(message);if(transfer?.op!==TRANSFER)continue;
        try{const swap=decodeSwap(transfer.forward),route=swap?.recipient.toRawString()===coordinator&&swap.fwdPayload?decodeRouteCont(swap.fwdPayload):null;if(route)routePools.add(route.pool.toRawString());}catch{/* Not a route request. */}
      }
      for(const pool of configured.pools){
        if(!references(pool.pool)&&!routePools.has(pool.pool)&&![...orderCandidates.values()].some(c=>c.pool===pool.pool))continue;
        const key=`current-dlmm:${pool.pool}`;bindings[key]=false;
        try{
          const account=await source.getAccountState(pool.pool);if(!account.shardAccountBoc)throw Error('Original current pool unavailable');
          const active=activeOrderAccount(orderShard(account.shardAccountBoc,pool.pool).shard,configured.release.templates.DlmmPool);
          await assertPoolIdentity(configured.release,this.source,cycle.boundary,pool.market,cycle.signal);
          await load(pool.pool,'pool');
          const selected:import('./currentDlmmPhysical').CurrentDlmmWallet[]=[];
          for(const party of [owner,pool.pool])for(const token of [pool.t3,pool.x]){
            const identity=await this.identities.reader.identity(token.root,party,options);
            if(identity.walletCode.hash().toString('hex')!==token.walletCodeHash)throw Error('Current DLMM wallet pin');
            selected.push({address:identity.wallet,owner:party,root:token.root,codeHash:token.walletCodeHash});
            wallets.set(identity.wallet,{kind:'jetton',id:`${this.network}:jetton:${token.root}`,master:token.root,owner:party,wallet:identity.wallet,decimals:token.decimals,symbol:token.symbol});
            await load(identity.wallet,party===owner?'owned_jetton_wallet':'counterparty');bindings[`wallet:${party}:${token.root}`]=true;
          }
          verifySpotPoolData(active.data,{identity:{...pool,release:configured.release,inSide:0},wallets:{poolPay:selected.find(w=>w.owner===pool.pool&&w.root===pool.t3.root)!,poolReceive:selected.find(w=>w.owner===pool.pool&&w.root===pool.x.root)!}});
          qualified.push({...pool,wallets:selected});bindings[key]=true;
        }catch{issues.add('dlmm_current_discovery_unavailable');}
      }
      let routeWallet:import('./currentDlmmPhysical').CurrentDlmmWallet|undefined;
      if(coordinator&&routePools.size&&qualified.length){
        const t3=qualified[0].t3,key=`wallet:${coordinator}:${t3.root}`;bindings[key]=false;
        try{
          const identity=await this.identities.reader.identity(t3.root,coordinator,options);
          if(identity.walletCode.hash().toString('hex')!==t3.walletCodeHash)throw Error('Current DLMM wallet pin');
          routeWallet={address:identity.wallet,owner:coordinator,root:t3.root,codeHash:t3.walletCodeHash};
          await load(coordinator,'counterparty');await load(identity.wallet,'counterparty');bindings[key]=true;
        }catch{issues.add('dlmm_current_discovery_unavailable');}
      }
      currentDlmmBinding={release:configured.release,pools:qualified,...(routeWallet?{routeWallet}:{})};
      if(orderFactory&&orderCandidates.size){
        try{
          // The factory serves every owner. Only its transactions that exchange a
          // message with this owner or one of its orders belong to this proof, so
          // the factory's lifetime, and whoever else writes to it, is no bound here.
          const originals:import('../orders/evidence').OrderTransactionEvidence[]=[],orderParties=new Set([owner,...orderCandidates.keys()]);
          for(const account of [owner,orderFactory.address,...orderCandidates.keys()]){
            const chain=chains.get(account);if(!chain?.atBoundary)throw Error('Order original interval unavailable');
            if(orderCandidates.has(account)&&!chain.historyComplete)throw Error('Complete current order history unavailable');
            for(const raw of chain.transactions){
              // Only the owner's original factory dispatches authorize child discovery.
              // Unrelated owner history supplies no additional order authority.
              if(account===owner&&!raw.outMessages.some(m=>!m.bounced&&addr(m.destination)===orderFactory.address&&opcode(m)===0x4f435254))continue;
              if(account===orderFactory.address&&!orderParties.has(addr(raw.inMessage?.source)??'')&&!raw.outMessages.some(m=>orderParties.has(addr(m.destination)??'')))continue;
              if(!raw.rawBoc||!raw.prevTransactionLt||!raw.prevTransactionHash)throw Error('Original order transaction unavailable');
              const before=await stateAt(account,raw.prevTransactionLt,raw.prevTransactionHash,raw),after=await stateAt(account,raw.lt,raw.hash);
              if(!before?.state.shardAccountBoc||!after?.state.shardAccountBoc)throw Error('Original order boundary unavailable');
              originals.push({account,transactionBoc:raw.rawBoc,beforeShardAccountBoc:before.state.shardAccountBoc,afterShardAccountBoc:after.state.shardAccountBoc});
            }
          }
          const orders=readCurrentDlmmOrderCreations(owner,currentDlmmBinding,originals);
          for(const candidate of orderCandidates.values()){
            const order=orders.find(o=>o.order===candidate.order);if(!order)throw Error('Original factory/child creation unavailable');
            const pool=qualified.find(p=>p.pool===order.pool),token=pool?.[order.terms.sellIndex===0?'t3':'x'];if(!pool||!token)throw Error('Current order pool unavailable');
            const selected=await this.identities.reader.identity(token.root,order.order,options);if(selected.walletCode.hash().toString('hex')!==token.walletCodeHash)throw Error('Current order wallet pin');
            const key=`wallet:${order.order}:${token.root}`;bindings[key]=false;await load(selected.wallet,'counterparty');
            const chain=chains.get(selected.wallet);if(!chain?.atBoundary||!chain.historyComplete)throw Error('Complete order input-wallet history unavailable');
            const walletCurrent=await source.getAccountState(selected.wallet);
            const absence={address:selected.wallet,boundary:cycle.boundary,state:walletCurrent};
            if(currentOrderWalletAbsent(absence,selected.wallet))(currentDlmmBinding.orderWalletAbsences??=[]).push(absence);
            else if(!chain.transactions.length)throw Error('Authenticated current order wallet absence unavailable');
            pool.wallets.push({address:selected.wallet,owner:order.order,root:token.root,codeHash:token.walletCodeHash});
            wallets.set(selected.wallet,{kind:'jetton',id:`${this.network}:jetton:${token.root}`,master:token.root,owner:order.order,wallet:selected.wallet,decimals:token.decimals,symbol:token.symbol});bindings[key]=true;
            if(order.terms.executor)await load(order.terms.executor.toRawString(),'counterparty');
          }
          bindings[orderKey!]=true;
        }catch{issues.add('dlmm_current_order_discovery_unavailable');}
      }
    }
    let currentOptionsBinding: import('./currentOptionsProof').NativeOptionProofBinding | undefined;
    if (this.options.currentOptionsBinding) {
      const b = this.options.currentOptionsBinding, o = b.options, key = `current-options:${o.factory.toRawString()}`;
      bindings[key] = false;
      try {
        const active = async (address: string, pin: string) => {
          const state = await source.getAccountState(address);
          if (!state.shardAccountBoc) throw Error('Current Options account evidence unavailable');
          return activeOrderAccount(orderShard(state.shardAccountBoc, address).shard, pin);
        };
        const f = decodeOptionFactory((await active(o.factory.toRawString(), o.factoryHash)).data);
        const v = decodeOptionVault((await active(o.vault.toRawString(), o.vaultHash)).data);
        const manager = decodeOptionManager((await active(o.manager.toRawString(), o.managerHash)).data);
        if (!manager.governance.equals(o.governance) || !manager.factory.equals(o.factory)) throw Error('Current Options manager identity mismatch');
        if (!f.governance.equals(o.governance) || !f.vault.equals(o.vault) || !f.manager?.equals(o.manager) || !f.activityRelay.equals(o.activityRelay)
          || f.shoutCode.hash().toString('hex') !== o.shoutHash || f.outperfCode.hash().toString('hex') !== o.outperfHash
          || !v.governance.equals(o.governance) || !v.factory?.equals(o.factory) || !v.feeSink.equals(o.feeSink)
          || !v.treasury.equals(o.treasury) || v.slots.size !== 1 || !v.slots.get(0)?.master.equals(o.t3Root)) throw Error('Current Options peer identity mismatch');
        await load(o.factory.toRawString(), 'counterparty'); await load(o.vault.toRawString(), 'counterparty');
        const vaultWallet = await discoverWallet(o.t3Root.toRawString(), o.vault.toRawString(), 'counterparty', 'option_current_wallet_identity_unresolved');
        if (!vaultWallet.wallet || !v.slots.get(0)?.wallet?.equals(Address.parse(vaultWallet.wallet!))) throw Error('Current Options vault wallet mismatch');
        const ownerToken = await ownerWallet(o.t3Root.toRawString());
        if (o.debtAccountHash || o.walletRecordHash) {
          const issuers = [o.vault.toRawString()], tokenWallets = [vaultWallet.wallet, ...(ownerToken.wallet ? [ownerToken.wallet] : [])];
          for (const issuer of [...issuers, ...tokenWallets]) {
            const chain = chains.get(issuer);
            if (!chain) throw Error('Current Options history unavailable');
            for (const child of recoveryChildrenInHistory(issuer, chain.transactions, issuers, tokenWallets, owner, o.debtAccountHash, o.walletRecordHash))
              await load(child, 'counterparty');
          }
        }
        const ids = new Set<bigint>();
        for (const [id, series] of f.series) if (series.writer.toRawString() === owner || [...series.positions.values()].some(p => p.buyer.toRawString() === owner)) ids.add(id);
        for (const intent of v.book.intents.values()) if (intent.owner.toRawString() === owner) ids.add(intent.seriesId);
        // The owner's own dispatches also retain closed/purged series relevance. A
        // series is named only by a command the owner sent to the pinned factory or
        // vault: directly, or as the payload of a transfer to the vault. Anyone can
        // send the owner a message of the same shape; it names nothing.
        const factoryAddress = o.factory.toRawString(), vaultAddress = o.vault.toRawString();
        for (const tx of chains.get(owner)!.transactions) for (const message of tx.outMessages) {
          try {
            if (message.bounced || addr(message.source) !== owner || !message.body) continue;
            const destination = addr(message.destination), wire = tokenWire(message), funding = wire?.op === TRANSFER && wire.owner === vaultAddress;
            const cell = funding ? wire.forward : !wire && (destination === factoryAddress || destination === vaultAddress) ? Cell.fromBase64(message.body) : null;
            if (!cell || cell.bits.length < 32) continue;
            const s = cell.beginParse(), op = s.loadUint(32);
            // OvBuy/OvFund fund the vault; WriterWithdraw goes to the vault; exercises go to the factory.
            if (funding ? [0x4f564259,0x4f564644].includes(op) : destination === vaultAddress ? op === 0x4f535757 : op === 0x4f464558) { s.loadUintBig(64); ids.add(s.loadUintBig(64)); }
            else if (!funding && destination === factoryAddress && op === 0x46455843) ids.add(s.loadUintBig(64));
          } catch { /* Only exact current commands select discovery work. */ }
        }
        for (const id of ids) {
          // A command that names no series of this factory selected nothing on chain.
          const series = f.series.get(id);
          if (!series) continue;
          if (![1,2].includes(series.kind) || !optionChildAddress(o.factory,id,series.kind===1?f.shoutCode:f.outperfCode).equals(series.child)) throw Error('Current Options child identity unavailable');
          await load(series.child.toRawString(), 'counterparty');
        }
        currentOptionsBinding = b; bindings[key] = true;
      } catch { issues.add('option_current_discovery_unavailable'); }
    }
    let currentLaunchpadBinding:import('./currentLaunchpadProof').CurrentLaunchpadBinding|undefined;
    if(this.options.currentLaunchpadBinding){
      const b=this.options.currentLaunchpadBinding,m=b.manifest,factory=m.contracts.SaleFactory!,candidates=new Set<string>(),supplies=new Set<string>();
      const launchOps=new Set<number>([...Object.values(LAUNCH_OP),0x4a52434d]);
      // Only a command the owner itself dispatched selects a target. A message that
      // someone else sent to the owner or its wallets, or a rejected transfer naming
      // a third party, chooses nothing.
      for(const tx of chains.get(owner)!.transactions)for(const message of tx.outMessages){
        if(message.bounced||addr(message.source)!==owner)continue;
        try{
          const transfer=tokenWire(message),direct=message.body?Cell.fromBase64(message.body):null,body=transfer?.op===TRANSFER?transfer.forward:direct;
          if(body&&body.bits.length>=32&&launchOps.has(body.beginParse().preloadUint(32))){const target=transfer?.op===TRANSFER?transfer.owner:addr(message.destination);if(target&&target!==factory.address)candidates.add(target);}
          else if(transfer?.op===TRANSFER&&transfer.owner&&transfer.forward.bits.length===0&&transfer.forward.refs.length===0)supplies.add(transfer.owner);
        }catch{/* Only decoded current commands choose dependencies. */}
      }
      // A target is a dependency only once its current account proves it is this
      // factory's child (pinned code and derived address). A read failure leaves
      // discovery unavailable; a target that is no child is not Launchpad at all.
      const probe=(account:string)=>limited(async()=>{const current=await source.getAccountState(account);return current.shardAccountBoc?orderShard(current.shardAccountBoc,account).shard:null;});
      const children=new Set<string>(),never=this.neverLaunchpadChild;let probed=true;
      if(never.size>100_000)never.clear();
      if(candidates.size||supplies.size)try{
        const commanded=await currentLaunchpadChildren([...candidates],b,probe,maxRelatedAccounts,{never});
        const supplied=await currentLaunchpadChildren([...supplies].filter(account=>!candidates.has(account)),b,probe,maxRelatedAccounts,{roles:[0,2],never});
        for(const account of [...commanded.children,...supplied.children])children.add(account);
        if(commanded.limited||supplied.limited){issues.add('related_account_limit_reached');pendingAccounts.add(factory.address);}
      }catch{probed=false;issues.add('launchpad_current_discovery_unavailable');}
      if(children.size||(!probed&&candidates.size)){const key=`current-launchpad:${factory.address}`;bindings[key]=false;
        if(probed)try{
          const read=async(account:string)=>{await load(account,'counterparty');const current=await source.getAccountState(account);if(!current.shardAccountBoc)throw Error('Original current Launchpad account unavailable');return orderShard(current.shardAccountBoc,account).shard;};
          const found=await discoverCurrentLaunchpad(owner,[...children],b,read,maxRelatedAccounts);
          for(const account of found.accounts)await load(account,'counterparty');
          const tokens=new Map<string,{root:string;masterCodeHash:string;walletCodeHash:string;decimals:number;symbol?:string}>();
          for(const root of new Set(found.walletOwners.map(w=>w.root))){const known=m.tokens.find(t=>t.root===root);tokens.set(root,known??await readLaunchpadProjectToken(m,this.source,root,cycle.boundary,cycle.signal));}
          const reader=createJettonWalletReader({source:this.source,tokens:[...tokens.values()].map(t=>({master:t.root,masterCodeHash:t.masterCodeHash,walletCodeHash:t.walletCodeHash}))});
          for(const pair of found.walletOwners){const token=tokens.get(pair.root)!,selected=await reader.identity(pair.root,pair.owner,options);if(selected.walletCode.hash().toString('hex')!==token.walletCodeHash)throw Error('Current Launchpad wallet pin');
            wallets.set(selected.wallet,{kind:'jetton',id:`${this.network}:jetton:${pair.root}`,master:pair.root,owner:pair.owner,wallet:selected.wallet,decimals:token.decimals,...(token.symbol?{symbol:token.symbol}:{})});
            await load(selected.wallet,pair.owner===owner?'owned_jetton_wallet':'counterparty');bindings[`wallet:${pair.owner}:${pair.root}`]=true;
          }
          currentLaunchpadBinding={...b,discoveredChildren:found.children};bindings[key]=true;
        }catch{issues.add('launchpad_current_discovery_unavailable');}
      }
    }
    // Lifecycle observations may follow only owner-connected configured identities.
    // This discovery does not qualify their code, events or physical payments.
    const protocolAddresses = new Set(this.options.currentDlmmBinding ? currentProtocolPins(this.options.currentDlmmBinding.release).keys() : []);
    const protocolInspected = new Set<string>();
    const protocolOwned = new Set([owner, ...[...wallets].filter(([, asset]) => asset.owner === owner || asset.controller === owner).map(([wallet]) => wallet),
      ...[...chains.values()].filter(chain => chain.role === 'controlled_contract').map(chain => chain.account)]);
    for (let depth = 0; depth < 16; depth++) {
      const next = new Set<string>();
      const physical = [...chains.values()].flatMap(chain => chain.transactions.map(raw => ({ account: chain.account, raw,
        id: `${chain.account}:${raw.lt}:${raw.hash}` })));
      for (const node of ownerConnectedProtocolNodes(physical, protocolOwned)) for (const msg of node.raw.outMessages) {
        const candidate = addr(msg.destination);
        if (candidate && protocolAddresses.has(candidate) && !chains.has(candidate) && !protocolInspected.has(candidate)) next.add(candidate);
      }
      if (!next.size) break;
      for (const candidate of [...next].sort()) {
        protocolInspected.add(candidate);
        await load(candidate, 'counterparty');
      }
    }
    // Product discovery catches transport/qualification failures locally. A
    // failed durable history read must still abort the whole projection.
    if (buildFailure) throw buildFailure;
    // Chains that serve every user: the release's own contracts, the token
    // wallets those contracts own, and counterparties named only by a message.
    const releases = [this.options.currentDlmmBinding?.release, this.options.currentLaunchpadBinding?.manifest];
    const singletons = new Set([...releases.flatMap(release => release ? [...Object.values(release.contracts).map(pin => pin?.address), ...release.spotMarkets.map(market => market.pool)] : []),
      this.options.t3Hub, this.options.t3Root, this.options.perpsEngine, this.options.optionFactory, this.options.optionVault,
      ...(currentOptionsBinding ? [currentOptionsBinding.options.factory, currentOptionsBinding.options.vault, currentOptionsBinding.options.manager].map(a => a.toRawString()) : []),
    ].map(addr).filter((value): value is string => !!value));
    const sharedAccounts = [...chains.keys()].filter(account => account !== owner && wallets.get(account)?.owner !== owner
      && (singletons.has(account) || singletons.has(wallets.get(account)?.owner ?? '') || unsolicited.has(account))).sort();
    const checkedTimes = [...chains.values()]
      .map((chain) => chain.checkedAt)
      .filter((value): value is string => Boolean(value))
      .sort();
    return {
      chains: new Map([...chains].sort(([a], [b]) => a.localeCompare(b))),
      wallets: new Map([...wallets].sort(([a], [b]) => a.localeCompare(b))),
      currentOptionsBinding,
      currentPerpsBinding,
      currentDlmmBinding,
      currentLaunchpadBinding,
      currentProtocolRelease: this.options.currentDlmmBinding?.release,
      sharedAccounts,
      optionControllers: [
        addr(this.options.optionFactory),
        addr(this.options.optionVault),
      ].filter((s): s is string => Boolean(s)),
      t3Hubs,
      stateAt,
      issues: [...issues],
      checkedAt: checkedTimes[0] ?? null,
      boundary: cycle.boundary,
      pendingAccounts: [...pendingAccounts].sort(),
      bindings,
    };
  }
}

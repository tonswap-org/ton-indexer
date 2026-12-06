import { decodeOrderFactoryData } from '../orders/state';
import { currentOrderWalletAbsent } from './currentDlmmOrderAbsence';
import { currentDlmmOrderCandidate } from './currentDlmmOrderDiscovery';
import { ownerConnectedProtocolNodes, currentProtocolPins } from './currentProtocolEvents';
import { readCurrentDlmmOrderCreations } from './currentDlmmOrderProof';
import { discoverCurrentLaunchpad, discoverCurrentLaunchpadSupplies } from './currentLaunchpadDiscovery';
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
import type { LedgerLaunchpadSale } from "./launchpadModels";
import type { LedgerLaunchpadCodeHashes } from "./bindings";
import { readFixedSaleState } from "./launchpadState";
import { readBondingSaleState } from "./launchpadBondingState";
import { readAuctionSaleState } from "./launchpadAuctionState";
import { perpsWalletAddress } from "./perpsWire";
import { type LedgerT3Hub } from "./t3";
import { readCurrentT3Hub, readCurrentT3Wallet } from "./currentT3State";
import { t3Delivery } from "./currentT3Wire";
import { optionBuyForward, type LedgerOptionFactory } from "./options";
import { optionExercise, optionVaultPayout } from "./optionLifecycleWire";
import { optionOwnerAbort } from "./optionAbortWire";
import { readOptionFactoryConfig } from "./optionLifecycleState";
import type { LedgerOptionsCodeHashes } from "./bindings";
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
  SETTLEMENT_INTERNAL,
  TRANSFER,
  opcode,
  businessOpcode,
  unresolvedLaunchpadForward,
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
const stackAddress = (item: any) => {
  try {
    if (!item || !["cell", "slice", "builder"].includes(item.type)) return null;
    const s = item.cell.beginParse();
    const result = s.loadAddress().toRawString();
    return s.remainingBits || s.remainingRefs ? null : result;
  } catch {
    return null;
  }
};
/** Positions 5 (`_registry`) and 19 (`_marketBindings`) are unused, always-empty
 * slots: the frozen src/scripts/support fixtures still call this constructor
 * positionally. Remove both once those fixtures are re-recorded. */
export class LedgerGraphBuilder {
  constructor(
    private network: Network,
    private source: ChainSource,
    private store: PostgresLedgerStore,
    private roots: string[],
    _registry: undefined,
    private identities: WalletIdentityStore,
    private refresh: RefreshDependency,
    private maxAccounts = 256,
    private optionFactory?: string,
    private t3Hub?: string,
    private t3Root?: string,
    private perpsEngine?: string,
    private perpsEngineCodeHash?: string,
    private optionVault?: string,
    private optionCodeHashes?: LedgerOptionsCodeHashes,
    private t3RedemptionBinding?: import("./bindings").LedgerT3RedemptionBinding,
    private launchpadCodeHashes?: LedgerLaunchpadCodeHashes,
    private launchpadControllers: string[] = [],
    _marketBindings: readonly never[] = [],
    private currentOptionsBinding?: import("./currentOptionsProof").NativeOptionProofBinding,
    private currentPerpsBinding?: import("./currentPerpsProof").NativePerpsProofBinding,
    private currentDlmmBinding?: import("./currentDlmmPhysical").CurrentDlmmConfigBinding,
    private currentLaunchpadBinding?: import("./currentLaunchpadProof").CurrentLaunchpadBinding,
  ) {}
  async build(owner: string, generation: string, cycle: OwnerCycle) {
    const chains = new Map<string, LedgerChain>(),
      wallets = new Map<string, LedgerAsset>(),
      optionFactories = new Map<string, LedgerOptionFactory>(),
      launchpadSales = new Map<string, LedgerLaunchpadSale>(),
      t3Hubs = new Map<string, LedgerT3Hub>(),
      issues = new Set<string>();
    const options = { at: cycle.boundary, signal: cycle.signal };
    const source = {
      getAccountState: (account: string) => this.source.getAccountState(account, options),
      runGetMethod: (account: string, method: string, args: Parameters<ChainSource['runGetMethod']>[2] = []) =>
        this.source.runGetMethod(account, method, args, options),
    };
    const bindings: Record<string, boolean> = {}, pendingAccounts = new Set<string>();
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
    const load = async (account: string, role: LedgerRelatedAccount["role"], knownGeneration?: string) => {
      if (chains.has(account)) {
        if (role === "owned_jetton_wallet") chains.get(account)!.role = role;
        await loading.get(account); return;
      }
      if (chains.size >= this.maxAccounts) { issues.add("related_account_limit_reached"); pendingAccounts.add(account); return; }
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
    ) => {
      const canonical = addr(value);
      if (!canonical) return null;
      const identity = await this.identities.resolve(canonical, cycle);
      if (!identity) return null;
      wallets.set(canonical, identity);
      await load(
        canonical,
        identity.owner === owner ? "owned_jetton_wallet" : role,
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
    await Promise.all([...new Set([...this.roots, ...(this.t3Root ? [this.t3Root] : [])])].sort().map(ownerWallet));
    const launchpadCandidates = new Set<string>();
    const knownLaunchpadControllers = new Set(
      this.launchpadControllers.map((value) => addr(value)).filter((value): value is string => Boolean(value)),
    );
    const optionIds = new Set<string>(),
      configuredOptionFactory = addr(this.optionFactory);
    for (const tx of chains.get(owner)!.transactions) {
      for (const msg of [tx.inMessage, ...tx.outMessages]) {
        if (!msg) continue;
        const op = businessOpcode(msg);
        if (op === 0x434c414d && addr(msg.source) === owner && msg.destination) {
          const target = addr(msg.destination);
          if (target) {
            launchpadCandidates.add(target);
            knownLaunchpadControllers.add(target);
          }
        }
        const exercise = optionExercise(msg) ?? optionOwnerAbort(msg);
        if (
          exercise &&
          addr(msg.destination) === configuredOptionFactory &&
          addr(msg.source) === owner
        )
          optionIds.add(exercise.seriesId);
        if (
          op === TRANSFER &&
          addr(msg.source) === owner &&
          msg.destination
        )
          await wallet(msg.destination, "owned_jetton_wallet");
        if (op === NOTIFY && addr(msg.destination) === owner && msg.source)
          await wallet(msg.source, "owned_jetton_wallet");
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
            const request = tokenWire(tx.inMessage);
            const option = request ? optionBuyForward(request.forward) : null;
            if (
              option &&
              option.owner === owner &&
              request?.owner === configuredOptionFactory
            )
              optionIds.add(option.seriesId);
            if (
              request?.op === TRANSFER && request.owner &&
              unresolvedLaunchpadForward(request.forward)
            ) {
              launchpadCandidates.add(request.owner);
              knownLaunchpadControllers.add(request.owner);
            }
            for (const msg of [tx.inMessage, ...tx.outMessages]) {
              if (!msg) continue;
              const wire = tokenWire(msg), privateDelivery=t3Delivery(msg);
              if ((!wire || ![INTERNAL, SETTLEMENT_INTERNAL].includes(wire.op)) && !(privateDelivery&&this.t3RedemptionBinding&&wallets.get(chain.account)?.master===this.t3RedemptionBinding.hub))
                continue;
              const counterpart =
                addr(msg.source) === chain.account
                  ? addr(msg.destination)
                  : addr(msg.source);
              if (
                counterpart &&
                counterpart !== wallets.get(chain.account)?.master
              )
                await wallet(counterpart, "counterparty");
            }
          }
        }
    };
    await inspectOwned();
    // Empty-payload refunds are discovered from the independently resolved source
    // wallet owner. Only deployment-qualified model code enables its decoder.
    if (this.launchpadCodeHashes) {
      for (const identity of wallets.values())
        if (identity.owner && identity.owner !== owner)
          launchpadCandidates.add(identity.owner);
    }
    if (launchpadCandidates.size > this.maxAccounts)
      issues.add("launchpad_discovery_limit_reached");
    for (const sale of (this.currentLaunchpadBinding?[]:[...launchpadCandidates]).slice(0, this.maxAccounts)) {
      bindings[`launchpad:${sale}`] = false;
      if (knownLaunchpadControllers.has(sale)) await load(sale, "counterparty");
      if (!this.launchpadCodeHashes) continue;
      try {
        const current = await source.getAccountState(sale);
        const saleCodeHash = current?.codeBoc ? Cell.fromBase64(current.codeBoc).hash().toString("hex") : null;
        const models = (["fixed", "bonding", "auction"] as const).filter(model =>
          saleCodeHash === this.launchpadCodeHashes![`${model}CodeHash`]);
        if (!current?.dataBoc || models.length !== 1) {
          if (knownLaunchpadControllers.has(sale)) issues.add("launchpad_code_unqualified");
          continue;
        }
        knownLaunchpadControllers.add(sale);
        await load(sale, "counterparty");
        const model = models[0]!;
        const state = model === "fixed" ? readFixedSaleState(current.dataBoc)
          : model === "bonding" ? readBondingSaleState(current.dataBoc) : readAuctionSaleState(current.dataBoc);
        const routing = state.paymentRouting;
        if (!routing.tokenRoot || !routing.wallet || !routing.walletCodeBoc ||
          routing.walletCodeHash !== this.launchpadCodeHashes.walletCodeHash)
          throw new Error("Unqualified Launchpad payment routing");
        const paymentWalletCode = Cell.fromBase64(routing.walletCodeBoc);
        if (perpsWalletAddress(paymentWalletCode, routing.tokenRoot, sale) !== routing.wallet)
          throw new Error("Launchpad payment wallet derivation mismatch");
        const identity = await wallet(routing.wallet, "counterparty");
        if (identity?.owner !== sale || identity.master !== routing.tokenRoot)
          throw new Error("Launchpad payment wallet identity mismatch");
        await ownerWallet(routing.tokenRoot);
        bindings[`launchpad:${sale}`] = true;
        launchpadSales.set(sale, {
          model,
          address: sale, factory: state.registry.factory,
          paymentRoot: routing.tokenRoot, paymentWallet: routing.wallet,
          paymentWalletCode, saleCodeHash: saleCodeHash!,
        });
      } catch {
        if (knownLaunchpadControllers.has(sale)) issues.add("launchpad_identity_unresolved");
      }
    }
    await inspectOwned();
    const references = (target: string | null) => Boolean(target && [...chains.values()].some(chain =>
      (chain.role === 'owner' || chain.role === 'owned_jetton_wallet') && chain.transactions.some(tx =>
        [tx.inMessage, ...tx.outMessages].some(message => addr(message?.source) === target || addr(message?.destination) === target ||
          tokenWire(message)?.owner === target))));
    const optionsRelevant = references(configuredOptionFactory) || references(addr(this.optionVault)) || optionIds.size > 0;
    if (configuredOptionFactory && this.optionCodeHashes && optionsRelevant) {
      await load(configuredOptionFactory, "counterparty");
      if (this.optionVault)
        await load(canonicalLedgerAddress(this.optionVault), "counterparty");
      for (const tx of chains.get(configuredOptionFactory)?.transactions ??
        []) {
        for (const message of [tx.inMessage, ...tx.outMessages]) {
          const exercise = optionExercise(message),
            payout = optionVaultPayout(message);
          if (
            exercise &&
            addr(message?.source) === owner
          )
            optionIds.add(exercise.seriesId);
          if (payout?.recipient === owner) optionIds.add(payout.seriesId);
          const abort = optionOwnerAbort(message);
          if (abort && addr(message?.source) === owner)
            optionIds.add(abort.seriesId);
        }
      }
      // Latest positions are discovery hints only; retirement/refund attribution uses archive boundaries.
      try {
        const state = await source.getAccountState(
          configuredOptionFactory,
        );
        if (state.dataBoc)
          for (const [key, value] of readOptionFactoryConfig(state.dataBoc)
            .positions) {
            if (value.beginParse().loadAddress().toRawString() === owner)
              optionIds.add((key >> 64n).toString());
          }
      } catch {
        /* Exact individual messages still identify lifecycle series. */
      }
    }
    await inspectOwned();
    if (configuredOptionFactory && optionsRelevant && !this.currentOptionsBinding) {
      bindings[`options:${configuredOptionFactory}`] = false;
      try {
        const config = await source.runGetMethod(
          configuredOptionFactory,
          "factory_config",
        );
        const collateralRoot =
          config?.exitCode === 0 && config.stack.length === 13
            ? stackAddress(config.stack[6])
            : null;
        if (!collateralRoot || !config)
          throw new Error("Option factory identity");
        const factoryState = await source.getAccountState(
          configuredOptionFactory,
        );
        if (factoryState.accountState !== "active" || !factoryState.codeBoc)
          throw Error("Option factory code unavailable");
        const factory: LedgerOptionFactory = {
          address: configuredOptionFactory,
          collateralRoot,
          series: new Map(),
          codeHash: Cell.fromBase64(factoryState.codeBoc)
            .hash()
            .toString("hex"),
        };
        const q = this.optionCodeHashes,
          vaultAddress = stackAddress(config.stack[1]),
          walletCode = config.stack[7];
        if (q) {
          if (
            factory.codeHash !== q.factoryCodeHash ||
            collateralRoot !== addr(this.t3Root) ||
            vaultAddress !== addr(this.optionVault) ||
            !vaultAddress ||
            walletCode?.type !== "cell" ||
            walletCode.cell.hash().toString("hex") !== q.walletCodeHash ||
            config.stack[4]?.type !== "cell" ||
            config.stack[4].cell.hash().toString("hex") !== q.shoutCodeHash ||
            config.stack[5]?.type !== "cell" ||
            config.stack[5].cell.hash().toString("hex") !==
              q.outperformanceCodeHash
          )
            throw Error("Qualified option code/config mismatch");
          const vaultState = await source.getAccountState(vaultAddress);
          if (
            vaultState.accountState !== "active" ||
            !vaultState.codeBoc ||
            Cell.fromBase64(vaultState.codeBoc).hash().toString("hex") !==
              q.vaultCodeHash
          )
            throw Error("Qualified option vault mismatch");
          factory.qualification = q;
          factory.vault = vaultAddress;
          factory.walletCode = walletCode.cell;
          await load(vaultAddress, "counterparty");
          const parties = new Set([factory.address, vaultAddress, owner]);
          for (const tx of chains.get(factory.address)?.transactions ?? [])
            for (const message of tx.outMessages) {
              const payout = optionVaultPayout(message);
              if (payout && optionIds.has(payout.seriesId))
                parties.add(payout.recipient);
            }
          for (const party of parties) {
            const balance = await discoverWallet(collateralRoot, party, party === owner ? "owned_jetton_wallet" : "counterparty", "option_custody_wallet_identity_unresolved");
            if (balance.status !== 'ok') {
              issues.add("option_custody_wallet_identity_unresolved");
              continue;
            }
            const identity = await wallet(
              balance.wallet,
              party === owner ? "owned_jetton_wallet" : "counterparty",
            );
            const state = await source.getAccountState(balance.wallet);
            if (
              !identity ||
              identity.master !== collateralRoot ||
              identity.owner !== party ||
              !state.codeBoc ||
              Cell.fromBase64(state.codeBoc).hash().toString("hex") !==
                q.walletCodeHash
            ) {
              issues.add("option_custody_wallet_identity_unresolved");
              continue;
            }
            if (party === factory.address)
              factory.factoryWallet = canonicalLedgerAddress(balance.wallet);
            if (party === vaultAddress)
              factory.vaultWallet = canonicalLedgerAddress(balance.wallet);
          }
        } else issues.add("option_qualified_code_unavailable");
        await load(configuredOptionFactory, "counterparty");
        for (const seriesId of optionIds) {
          const info = await source.runGetMethod(
            configuredOptionFactory,
            "series_info",
            [{ type: "int", value: BigInt(seriesId) }],
          );
          if (
            !info ||
            info.exitCode !== 0 ||
            info.stack.length !== 18 ||
            info.stack[0].type !== "int" ||
            info.stack[0].value === 0n ||
            info.stack[2].type !== "int"
          )
            continue;
          const kind = Number(info.stack[2].value),
            seriesAddress = stackAddress(info.stack[3]),
            expected = config.stack[kind === 1 ? 4 : 5];
          if (
            !seriesAddress ||
            (kind !== 1 && kind !== 2) ||
            !expected ||
            expected.type !== "cell"
          )
            continue;
          const state = await source.getAccountState(seriesAddress);
          if (
            state.accountState !== "active" ||
            !state.codeBoc ||
            !Cell.fromBase64(state.codeBoc).hash().equals(expected.cell.hash())
          )
            continue;
          factory.series.set(seriesId, { address: seriesAddress, kind });
          await load(seriesAddress, "counterparty");
        }
        optionFactories.set(configuredOptionFactory, factory);
        bindings[`options:${configuredOptionFactory}`] = !issues.has("option_custody_wallet_identity_unresolved");
      } catch {
        issues.add("option_factory_identity_unresolved");
      }
    }
    const t3Address=addr(this.t3Hub), t3Binding=this.t3RedemptionBinding;
    if(t3Address){
      bindings[`t3:${t3Address}`]=false;
      try {
        if(!t3Binding||t3Binding.hub!==t3Address||t3Binding.root!==t3Address||t3Binding.network!==this.network)throw Error('T3 release binding unavailable');
        const state=await source.getAccountState(t3Address);
        if(state.accountState!=='active'||!state.codeBoc||!state.dataBoc||Cell.fromBase64(state.codeBoc).hash().toString('hex')!==t3Binding.hubCodeHash)throw Error('T3 hub code mismatch');
        const hubState=readCurrentT3Hub(state.dataBoc);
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
    if (this.currentPerpsBinding && references(this.currentPerpsBinding.perps.engine.toRawString())) {
      const b=this.currentPerpsBinding,p=b.perps,engine=p.engine.toRawString(),risk=p.riskVault.toRawString(),root=p.t3Root.toRawString(),key=`current-perps:${engine}`;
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
          const storage=readCurrentT3Wallet(await pinnedData(selected.wallet,p.t3WalletHash));
          if(storage.owner!==party||storage.master!==root||storage.proofCodeHash!==b.proofCodeHash)throw Error('Current Perps wallet storage identity');
          wallets.set(selected.wallet,{kind:'jetton',id:`${this.network}:jetton:${root}`,master:root,owner:party,wallet:selected.wallet,decimals:9,symbol:'T3'});bindings[walletKey]=true;
        }
        currentPerpsBinding=b;bindings[key]=true;
      }catch{issues.add('perps_current_discovery_unavailable');}
    } else if(this.perpsEngine&&references(addr(this.perpsEngine))) {
      bindings[`current-perps:${this.perpsEngine}`]=false;issues.add('perps_current_release_binding_unconfigured');
    }
    let currentDlmmBinding: import('./currentDlmmPhysical').CurrentDlmmProofBinding|undefined;
    if(this.currentDlmmBinding){
      const configured=this.currentDlmmBinding,qualified:import('./currentDlmmPhysical').CurrentDlmmProofBinding['pools']=[];
      const orderCandidates=new Map<string,ReturnType<typeof currentDlmmOrderCandidate>>(),orderFactory=configured.release.contracts.SpotOrderFactory;
      const requests=(chains.get(owner)?.transactions??[]).flatMap(t=>t.outMessages).filter(m=>!m.bounced&&addr(m.destination)===orderFactory?.address&&opcode(m)===0x4f435254);
      const orderKey=orderFactory?`current-dlmm-orders:${orderFactory.address}`:null;
      if(orderFactory&&requests.length){
        bindings[orderKey!]=false;
        try{
          const current=await source.getAccountState(orderFactory.address);if(!current.shardAccountBoc)throw Error('Original current order factory unavailable');
          const state=activeOrderAccount(orderShard(current.shardAccountBoc,orderFactory.address).shard,orderFactory.codeHash),{code}=decodeOrderFactoryData(state.data);
          for(const message of requests){if(!message.body)continue;try{const candidate=currentDlmmOrderCandidate(Cell.fromBase64(message.body),owner,configured,code);orderCandidates.set(candidate.order,candidate);}catch{/* A rejected malformed request supplies no child authority. */}}
          if(orderCandidates.size>this.maxAccounts)throw Error('Current order discovery bound');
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
          const originals:import('../orders/evidence').OrderTransactionEvidence[]=[];
          for(const account of [owner,orderFactory.address,...orderCandidates.keys()]){
            const chain=chains.get(account);if(!chain?.atBoundary)throw Error('Order original interval unavailable');
            if(orderCandidates.has(account)&&!chain.historyComplete)throw Error('Complete current order history unavailable');
            for(const raw of chain.transactions){
              // Only the owner's original factory dispatches authorize child discovery.
              // Unrelated owner history supplies no additional order authority.
              if(account===owner&&!raw.outMessages.some(m=>!m.bounced&&addr(m.destination)===orderFactory.address&&opcode(m)===0x4f435254))continue;
              if(originals.length>=10000)throw Error('Order original history bound');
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
    if (this.currentOptionsBinding) {
      const b = this.currentOptionsBinding, o = b.options, key = `current-options:${o.factory.toRawString()}`;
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
        if (!f.governance.equals(o.governance) || !f.vault.equals(o.vault) || !f.manager?.equals(o.manager)
          || f.shoutCode.hash().toString('hex') !== o.shoutHash || f.outperfCode.hash().toString('hex') !== o.outperfHash
          || !v.governance.equals(o.governance) || !v.factory?.equals(o.factory) || !v.feeSink.equals(o.feeSink)
          || !v.treasury.equals(o.treasury) || v.slots.size !== 1 || !v.slots.get(0)?.master.equals(o.t3Root)) throw Error('Current Options peer identity mismatch');
        await load(o.factory.toRawString(), 'counterparty'); await load(o.vault.toRawString(), 'counterparty');
        const vaultWallet = await discoverWallet(o.t3Root.toRawString(), o.vault.toRawString(), 'counterparty', 'option_current_wallet_identity_unresolved');
        if (!vaultWallet || !v.slots.get(0)?.wallet?.equals(Address.parse(vaultWallet.wallet!))) throw Error('Current Options vault wallet mismatch');
        await ownerWallet(o.t3Root.toRawString());
        const ids = new Set<bigint>();
        for (const [id, series] of f.series) if (series.writer.toRawString() === owner || [...series.positions.values()].some(p => p.buyer.toRawString() === owner)) ids.add(id);
        for (const intent of v.book.intents.values()) if (intent.owner.toRawString() === owner) ids.add(intent.seriesId);
        // Original owner commands also retain closed/purged series relevance.
        for (const chain of chains.values()) if (chain.account === owner || wallets.get(chain.account)?.owner === owner) for (const tx of chain.transactions) {
          for (const message of [tx.inMessage, ...tx.outMessages]) {
            try {
              const forward = tokenWire(message)?.forward, cell = forward && forward.bits.length >= 32 ? forward : message?.body ? Cell.fromBase64(message.body) : null;
              if (!cell || cell.bits.length < 32) continue; const s = cell.beginParse(), op = s.loadUint(32);
              if ([0x4f564259,0x4f564644,0x4f535757,0x4f464558].includes(op)) { s.loadUintBig(64); ids.add(s.loadUintBig(64)); }
              else if (op === 0x46455843) ids.add(s.loadUintBig(64));
            } catch { /* Only exact current messages select discovery work. */ }
          }
        }
        for (const id of ids) {
          const series = f.series.get(id);
          if (!series || ![1,2].includes(series.kind) || !optionChildAddress(o.factory,id,series.kind===1?f.shoutCode:f.outperfCode,f.activity).equals(series.child)) throw Error('Current Options child identity unavailable');
          await load(series.child.toRawString(), 'counterparty');
        }
        currentOptionsBinding = b; bindings[key] = true;
      } catch { issues.add('option_current_discovery_unavailable'); }
    }
    let currentLaunchpadBinding:import('./currentLaunchpadProof').CurrentLaunchpadBinding|undefined;
    if(this.currentLaunchpadBinding){
      const b=this.currentLaunchpadBinding,m=b.manifest,factory=m.contracts.SaleFactory!,candidates=new Set<string>(),supplies=new Set<string>();
      const launchOps=new Set<number>([...Object.values(LAUNCH_OP),0x434c4d41,0x4a52434d]);
      for(const chain of chains.values())if(chain.account===owner||wallets.get(chain.account)?.owner===owner)for(const tx of chain.transactions)for(const message of [tx.inMessage,...tx.outMessages]){
        if(!message||message.bounced)continue;
        try{
          const transfer=tokenWire(message),direct=message.body?Cell.fromBase64(message.body):null,body=transfer?.op===TRANSFER?transfer.forward:direct;
          if(body&&body.bits.length>=32&&launchOps.has(body.beginParse().preloadUint(32))){const target=transfer?.op===TRANSFER?transfer.owner:addr(message.destination);if(target&&target!==factory.address)candidates.add(target);}
          else if(transfer?.op===TRANSFER&&transfer.owner&&transfer.forward.bits.length===0&&transfer.forward.refs.length===0)supplies.add(transfer.owner);
        }catch{/* Only decoded current commands choose dependencies. */}
      }
      if(supplies.size)try{
        const found=await discoverCurrentLaunchpadSupplies([...supplies],b,async account=>{const current=await source.getAccountState(account);if(!current.shardAccountBoc)throw Error('Current recipient identity unavailable');return orderShard(current.shardAccountBoc,account).shard;},this.maxAccounts);
        for(const account of found)candidates.add(account);
      }catch{issues.add('launchpad_current_discovery_unavailable');}
      if(candidates.size){const key=`current-launchpad:${factory.address}`;bindings[key]=false;
        try{
          const read=async(account:string)=>{await load(account,'counterparty');const current=await source.getAccountState(account);if(!current.shardAccountBoc)throw Error('Original current Launchpad account unavailable');return orderShard(current.shardAccountBoc,account).shard;};
          const found=await discoverCurrentLaunchpad(owner,[...candidates],b,read,this.maxAccounts);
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
    const protocolAddresses = new Set(this.currentDlmmBinding ? currentProtocolPins(this.currentDlmmBinding.release).keys() : []);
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
    const checkedTimes = [...chains.values()]
      .map((chain) => chain.checkedAt)
      .filter((value): value is string => Boolean(value))
      .sort();
    return {
      chains: new Map([...chains].sort(([a], [b]) => a.localeCompare(b))),
      wallets: new Map([...wallets].sort(([a], [b]) => a.localeCompare(b))),
      optionFactories,
      currentOptionsBinding,
      currentPerpsBinding,
      currentDlmmBinding,
      currentLaunchpadBinding,
      currentProtocolRelease: this.currentDlmmBinding?.release,
      launchpadSales,
      launchpadControllers: [...knownLaunchpadControllers],
      optionControllers: [
        configuredOptionFactory,
        addr(this.optionVault),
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

import { Address, beginCell, Cell, Dictionary } from '@ton/core';
import type { OrderTransactionEvidence } from '../orders/evidence';
import { activeOrderAccount } from '../orders/evidence';
import { readOwedArchive, verifyOwedArchiveAppend } from '../runtime/currentOwedState';
import { decodeLaunchSale, decodeLaunchLp, decodeLaunchVesting, launchChildAddress, LAUNCH_OP } from './currentLaunchpadState';
import { verifyLaunchpadArchiveClaim, verifyLaunchpadHolderClaim } from './currentLaunchpadRecovery';
import { verifyManualLpAutomation, LP_SEED_REPLY, readSeedPreview } from './currentLaunchpadSeed';
import { verifyCurrentLaunchpadLiquidity } from './currentLaunchpadLiquidity';
import { currentLaunchpadBindingFromManifest, descendants, launchpadChild, launchpadFactory, linked, receives, maybe, need, physicalTransfer, raw, tokenTransfer, verifyLaunchpadTransaction,
  type CurrentLaunchpadBinding, type CurrentLaunchpadTransaction as Tx, type LaunchpadCash, type LaunchpadToken } from './currentLaunchpadProof';

export const CURRENT_LAUNCHPAD_USER_OPS = new Set<number>([...Object.values(LAUNCH_OP), 0x434c4d41, 0x4a52434d]);
export type CurrentLaunchpadEconomics = {
  kind: string; outcome: 'unresolved' | 'accepted' | 'delivered' | 'refunded'; owner: string; factory: string; child: string;
  creator: string | null; nonce: string | null; model: number | null; role: number | null; queryId: string; requestBodyHash: string;
  dispatch: { lt: string; hash: string }; projectRoot: string | null;
  contributionRaw: string; allocationAcquiredRaw: string; allocationRetiredRaw: string; contributionRetiredRaw: string;
  inventorySuppliedRaw: string; feeAllocatedRaw: string; lpFundingAllocatedRaw: string; creatorProceedsAllocatedRaw: string;
  recoveredAccountingRaw: string; owedRetiredRaw: string; recoveryBeneficiary: string | null;
  /** Payouts to the owner that did not reach the owner's wallet and were credited to the owner's owed balance at the child instead. */
  owedCreditedRaw: string;
  lpShares: { owner: string; pool: string; binId: number; beforeRaw: string; afterRaw: string; deltaRaw: string }[];
  lpSeed?: { beneficiary:string; unlockAt:number; side:number; amountRaw:string; reserveBeforeRaw:string; reserveAfterDispatchRaw:string };
  aggregateOwed: boolean; paidIn: Record<string, string>; paidOut: Record<string, string>; pendingOut: Record<string, string>;
  cash: LaunchpadCash[]; evidenceHashes: string[]; issues: string[];
};
export type CurrentLaunchpadOperation = { economics: CurrentLaunchpadEconomics };
type Child = ReturnType<typeof launchpadChild>;
const one = <T>(rows: T[]) => rows.length === 1 ? rows[0] : null;
const sum = (values: Record<string, string>, root: string, amount: bigint) => { values[root] = String(BigInt(values[root] ?? '0') + amount); };
function token(root: string, at: Tx, b: CurrentLaunchpadBinding, txs: Tx[], evidenceHashes: string[]): LaunchpadToken {
  const m = b.manifest;
  if (root === m.contracts.T3Hub!.address) return { root, family: 't3', walletCodeHash: m.templates.T3Wallet };
  const known = m.tokens.find(t => t.root === root);
  const pins = known ? [{ master: known.masterCodeHash, wallet: known.walletCodeHash }]
    : [{ master: m.templates.JettonV21Minter, wallet: m.templates.JettonV21Wallet }, { master: m.vendor.stablecoin.minter.codeHash, wallet: m.vendor.stablecoin.wallet.codeHash }];
  const observed = txs.filter(t => t.account === root && t.tx.lt <= at.tx.lt);
  const proves = (t: Tx, pin: typeof pins[number]) => [t.after, t.before].some(state => maybe(() => { activeOrderAccount(state, pin.master); return true; }) === true);
  const matched = pins.filter(pin => observed.some(t => proves(t, pin)));
  need(matched.length === 1);
  const pin = matched[0], family = pin.master === m.templates.JettonV21Minter && pin.wallet === m.templates.JettonV21Wallet ? 'jetton-v21'
    : pin.master === m.vendor.stablecoin.minter.codeHash && pin.wallet === m.vendor.stablecoin.wallet.codeHash ? 'stablecoin' : null;
  need(family); const master = observed.filter(t => proves(t, pin)).at(-1); need(master);
  if (!evidenceHashes.includes(master.hash)) evidenceHashes.push(master.hash);
  return { root, family, walletCodeHash: pin.wallet };
}
type OwedBook = { total: bigint; count: number; entries: Dictionary<Address, bigint>; archive: Cell | null };
function owedBook(c: Pick<Child, 'owed'>, slot: number): OwedBook {
  const empty = { total: 0n, count: 0, entries: Dictionary.empty(Dictionary.Keys.Address(), Dictionary.Values.BigVarUint(4)), archive: null };
  if (!c.owed) return empty;
  const slots = Dictionary.loadDirect(Dictionary.Keys.Uint(8), { serialize() { throw Error('Read only'); }, parse(s): OwedBook {
    const book = { total: s.loadCoins(), count: s.loadUint(16), entries: s.loadDict(Dictionary.Keys.Address(), Dictionary.Values.BigVarUint(4)), archive: s.loadMaybeRef() }; s.endParse(); return book;
  } }, c.owed);
  return slots.get(slot) ?? empty;
}
function owed(c: Child, slot: number, owner: string) { return owedBook(c, slot).entries.get(Address.parse(owner)) ?? 0n; }
const OWED_CREDITED = 0x4a4f5743;
/** The shared ledger credits a payout it could not deliver to the beneficiary's owed balance (owedCredit) and logs
 * OP_OWED_CREDITED with the slot, beneficiary, amount and reason: one direct entry grows, or, with the direct book
 * full, one archive leaf is appended. Reason 255 is a refused credit and proves nothing. */
/** OP_OWED_CREDITED slot:uint8 owner:address amount:coins reason:uint8, as jetton_log_owed writes it. */
export function decodeLaunchOwedCredited(body: Cell) {
  need(!body.isExotic && body.refs.length === 0); const s = body.beginParse(); need(s.loadUint(32) === OWED_CREDITED);
  const log = { slot: s.loadUint(8), owner: raw(s.loadAddress())!, amount: s.loadCoins(), reason: s.loadUint(8) }; s.endParse(); return log;
}
function owedCredited(t: Tx, binding: CurrentLaunchpadBinding, slot: number, owner: string, amount: bigint, reason: number | null) {
  const logs = t.tx.outMessages.values().filter(m => m.info.type === 'external-out' && !m.body.isExotic && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === OWED_CREDITED);
  need(logs.length === 1 && amount > 0n);
  const log = decodeLaunchOwedCredited(logs[0].body);
  need(log.slot === slot && log.owner === owner && log.amount === amount && log.reason !== 255 && (reason === null || log.reason === reason));
  verifyLaunchOwedCredit(launchpadChild(t, binding), launchpadChild(t, binding, true), t.account, slot, owner, amount);
}
/** Child state before and after an owed credit at `holder`: one direct entry grows by `amount`, or, with the direct book
 * full, the archive gains exactly that leaf; the slot's total grows by `amount` either way. */
export function verifyLaunchOwedCredit(before: Pick<Child, 'owed'>, after: Pick<Child, 'owed'>, holder: string, slot: number, owner: string, amount: bigint) {
  const a = owedBook(before, slot), z = owedBook(after, slot), who = Address.parse(owner);
  need(amount > 0n && z.total === a.total + amount);
  const entries = (d: Dictionary<Address, bigint>) => beginCell().storeDict(d).endCell();
  if (z.archive && !(a.archive && z.archive.equals(a.archive))) {
    need(z.count === a.count && entries(z.entries).equals(entries(a.entries)) && verifyOwedArchiveAppend(readOwedArchive(a.archive), readOwedArchive(z.archive), holder, slot, owner, amount));
    return;
  }
  const expected = Dictionary.empty(Dictionary.Keys.Address(), Dictionary.Values.BigVarUint(4));
  for (const [k, v] of a.entries) expected.set(k, v);
  expected.set(who, (a.entries.get(who) ?? 0n) + amount);
  need(z.count === a.count + (a.entries.has(who) ? 0 : 1) && entries(z.entries).equals(entries(expected)) && (a.archive === null ? z.archive === null : !!z.archive?.equals(a.archive)));
}
const SALE_PURCHASE_EVENT = 1;
/** SaleEvent external logs: SEVT queryId:uint64 kind:uint8 owner:MsgAddress a:Coins b:Coins. */
export function decodeLaunchSaleEvent(body: Cell) {
  need(!body.isExotic && body.refs.length === 0); const s = body.beginParse(); need(s.loadUint(32) === LAUNCH_OP.EVENT);
  const e = { queryId: s.loadUintBig(64), kind: s.loadUint(8), owner: raw(s.loadMaybeAddress()), a: s.loadCoins(), b: s.loadCoins() }; s.endParse(); return e;
}
function saleEvents(t: Tx) {
  return t.tx.outMessages.values().filter(m => m.info.type === 'external-out' && !m.body.isExotic && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === LAUNCH_OP.EVENT).map(m => decodeLaunchSaleEvent(m.body));
}
/** The returned part of a purchase is its own transfer: the purchase's query, the rest, to the buyer, nothing forwarded. */
export const isLaunchPurchaseReturn = (request: ReturnType<typeof tokenTransfer>, queryId: bigint, amount: bigint, buyer: string) =>
  request.queryId === queryId && request.amount === amount && request.owner === buyer && request.response === buyer
    && request.custom === null && request.forward === 0n && request.payload.bits.length === 0 && request.payload.refs.length === 0;
/** sale_quote at the credit instant: the tokens a payment buys and their exact cost, the only part the sale books.
 * The price has raw T3/token units at 1e18 precision; fixed and Dutch round the cost up to whole raw T3. Bonding
 * buys the greatest affordable cumulative-cost increment, including rounding, within the unsold supply. */
export function currentLaunchpadQuote(sale: ReturnType<typeof decodeLaunchSale>, payment: bigint, at: number) {
  const p = sale.pricing, scale = 10n ** 18n;
  if (p.kind !== 1) {
    const price = p.kind === 0 ? p.price : (() => { need(p.decayInterval > 0); const drop = BigInt(Math.floor(Math.max(0, at - sale.terms.startTime) / p.decayInterval)) * p.tickSize; return p.startPrice - drop > p.reservePrice ? p.startPrice - drop : p.reservePrice; })();
    need(price > 0n); const tokens = payment * scale / price; return { tokens, exact: (tokens * price + scale - 1n) / scale };
  }
  need(p.slopeDenominator > 0n);
  const cost = (sold: bigint) => { const d = 2n * p.slopeDenominator * scale; return (sold * (2n * p.slopeDenominator * p.basePrice + p.slopeNumerator * sold) + d - 1n) / d; };
  const start = cost(sale.sold); let low = 0n, high = sale.terms.caps.saleSupply - sale.sold; need(high >= 0n);
  while (low < high) { const mid = low + (high - low + 1n) / 2n; if (cost(sale.sold + mid) - start <= payment) low = mid; else high = mid - 1n; }
  return { tokens: low, exact: cost(sale.sold + low) - start };
}
function initial(owner: Tx, child: string, state: Child | null, kind: string, queryId: bigint, bodyHash: string, b: CurrentLaunchpadBinding): CurrentLaunchpadEconomics {
  return { kind, outcome: 'unresolved', owner: owner.account, factory: b.manifest.contracts.SaleFactory!.address, child,
    creator: state ? raw(state.identity.creator)! : null, nonce: state ? String(state.identity.nonce) : null, model: state?.identity.kind ?? null, role: state?.identity.role ?? null, queryId: String(queryId),
    requestBodyHash: bodyHash, dispatch: { lt: String(owner.tx.lt), hash: owner.hash }, projectRoot: null,
    contributionRaw: '0', allocationAcquiredRaw: '0', allocationRetiredRaw: '0', contributionRetiredRaw: '0', inventorySuppliedRaw: '0', feeAllocatedRaw: '0', lpFundingAllocatedRaw: '0', creatorProceedsAllocatedRaw: '0',
    recoveredAccountingRaw: '0', owedRetiredRaw: '0', recoveryBeneficiary: null, owedCreditedRaw: '0', lpShares: [],
    aggregateOwed: false, paidIn: {}, paidOut: {}, pendingOut: {}, cash: [], evidenceHashes: [], issues: [] };
}

/** Infer the selected owner's commands from original messages. The browser's
 * saved request, repeated query IDs and event text never select the operation. */
export function decodeCurrentLaunchpadOperations(owner: string, binding: CurrentLaunchpadBinding, evidence: readonly OrderTransactionEvidence[]): CurrentLaunchpadOperation[] {
  currentLaunchpadBindingFromManifest(binding.manifest);
  need(evidence.length <= 10000);
  const txs = evidence.map(verifyLaunchpadTransaction).sort((a, b) => a.tx.lt < b.tx.lt ? -1 : a.tx.lt > b.tx.lt ? 1 : a.hash.localeCompare(b.hash));
  need(new Set(txs.map(t => `${t.account}:${t.tx.lt}`)).size === txs.length && new Set(txs.map(t => t.hash)).size === txs.length);
  const result: CurrentLaunchpadOperation[] = [];
  for (const origin of txs.filter(t => t.account === owner && t.succeeded)) for (const message of origin.tx.outMessages.values()) {
    if (message.info.type !== 'internal' || message.info.bounced || message.body.isExotic || message.body.bits.length < 32) continue;
    const destination = raw(message.info.dest);
    const first = one(txs.filter(t => t.account === destination && receives(origin, message, t)));
    const op = message.body.beginParse().preloadUint(32), funding = op === 0x0f8a7ea5;
    const transfer = funding ? maybe(() => tokenTransfer(message.body)) : null;
    let executed = first, child = first ? maybe(() => launchpadChild(first, binding)) : null, kind = '', query = 0n;
    if (funding && transfer) {
      const known = txs.filter(t => t.account === transfer.owner).flatMap(t => [maybe(() => launchpadChild(t, binding)), maybe(() => launchpadChild(t, binding, true))]).find(Boolean) ?? null;
      const contribute = transfer.payload.bits.length >= 32 && transfer.payload.beginParse().preloadUint(32) === LAUNCH_OP.CONTRIBUTE;
      if (!contribute && !known && !binding.discoveredChildren?.includes(transfer.owner)) continue;
      const reached = first ? descendants(first, txs) : new Set<string>();
      const candidates = txs.filter(t => t.account === transfer.owner && maybe(() => launchpadChild(t, binding)) !== null && reached.has(t.hash));
      executed = candidates[0] ?? null; child = executed ? maybe(() => launchpadChild(executed!, binding)) : known;
      kind = child?.identity.role === 2 ? 'vest-supply' : contribute ? 'contribute' : 'supply'; query = transfer.queryId;
    } else {
      const names: Record<number, string> = { [LAUNCH_OP.CLAIM]: 'claim', [LAUNCH_OP.FINALIZE]: 'finalize', [LAUNCH_OP.CANCEL]: 'cancel', [LAUNCH_OP.OWED]: 'owed',
        [LAUNCH_OP.LP_SEED]: 'lp-seed', [LAUNCH_OP.LP_RELEASE]: 'lp-release', [LAUNCH_OP.VEST_CLAIM]: 'vest-claim', [LAUNCH_OP.VEST_RETURN]: 'vest-return', [LAUNCH_OP.VEST_SYNC]: 'vest-sync', 0x434c4d41: 'archive-claim', 0x4a52434d: 'holder-claim' };
      kind = names[op]; if (!kind) continue;
      const parsed = maybe(() => { const s = message.body.beginParse(); s.loadUint(32); return op === 0x4a52434d ? 0n : s.loadUintBig(64); });
      if (parsed === null) continue; query = parsed;
    }
    const e = initial(origin, transfer?.owner ?? destination!, child, kind, query, message.body.hash().toString('hex'), binding);
    const reached = descendants(origin, txs); e.evidenceHashes = [...reached]; result.push({ economics: e });
    try {
      need(first && executed && first.succeeded && executed.succeeded && child?.config);
      const before = child, after = launchpadChild(executed, binding, true);
      need(before.config && after.config);
      if (!after.config.equals(before.config)) {
        if(before.identity.role===1&&after.identity.role===1){
          verifyManualLpAutomation(decodeLaunchLp(before),decodeLaunchLp(after),kind,query,executed);
        }else{
        need(before.identity.role === 0 && after.identity.role === 0
          && (kind === 'finalize' || kind === 'cancel'));
        const oldSale = decodeLaunchSale(before), newSale = decodeLaunchSale(after);
        need(oldSale.phase === 1 && [2, 3, 4].includes(newSale.phase)
          && oldSale.settlementReserve > 0n && newSale.settlementReserve === 0n
          && oldSale.feeBps === newSale.feeBps && oldSale.termsCell.equals(newSale.termsCell)
          && before.config.refs[0].equals(after.config.refs[0]));
        }
      }
      const factory = txs.filter(t => t.account === binding.manifest.contracts.SaleFactory!.address && t.tx.lt < executed.tx.lt).at(-1);
      need(factory); const factoryState = launchpadFactory(factory, binding, true); e.evidenceHashes.push(factory.hash);
      const sale = raw(launchChildAddress({ ...before.identity, role: 0 }, factoryState.codes.get(before.identity.kind)!.code));
      const lp = raw(launchChildAddress({ ...before.identity, role: 1 }, factoryState.codes.get(3)!.code));
      const vest = raw(launchChildAddress({ ...before.identity, role: 2 }, factoryState.codes.get(4)!.code));
      if (before.identity.role === 0) { const state = decodeLaunchSale(before); need(raw(state.lpVault) === lp && (!state.vestingVault || raw(state.vestingVault) === vest)); }
      else if (before.identity.role === 1) { const state = decodeLaunchLp(before); need(raw(state.sale) === sale && raw(state.dlmmFactory) === binding.manifest.contracts.DlmmPoolFactory!.address); }
      else need(raw(decodeLaunchVesting(before).sale) === sale);
      const tokens = new Map<string, LaunchpadToken>();
      for (const slot of before.slots.values()) tokens.set(raw(slot.master)!, token(raw(slot.master)!, executed, binding, txs, e.evidenceHashes));
      const project = before.identity.role === 2 ? raw(before.slots.get(0)?.master) : raw(before.slots.get(1)?.master); e.projectRoot = project;
      const addCash = (cash: LaunchpadCash) => {
        const existing = e.cash.find(c => c.root === cash.root && c.debitTransaction === cash.debitTransaction);
        if (existing) { need(JSON.stringify(existing) === JSON.stringify(cash)); return; } e.cash.push(cash);
        if (cash.from === owner) sum(e.paidIn, cash.root, BigInt(cash.amountRaw));
        if (cash.to === owner) sum(e.paidOut, cash.root, BigInt(cash.amountRaw));
        for (const hash of [cash.debitTransaction, cash.creditTransaction]) if (!e.evidenceHashes.includes(hash)) e.evidenceHashes.push(hash);
      };
      let payoutComplete = true, proveLpShares = false, refundAmount: bigint | null = null, returnAmount: bigint | null = null;
      if (funding) {
        need(transfer && transfer.custom === null && transfer.response === owner);
        // The child's own wallet carries the transfer from the owner's wallet to the child's notification.
        const relay = txs.filter(t => linked(first, t) && linked(t, executed)); need(relay.length === 1);
        const childWallet = relay[0].account, nominee = before.identity.role === 0 ? raw(decodeLaunchSale(before).nominee) : null;
        // A sale's project wallet is the nominee its master named until that wallet's own first notification binds it
        // (K02); a vesting vault's wallet may still be undiscovered, when the vault cannot count the notification.
        const binds = kind === 'supply' && nominee === childWallet && raw(after.slots.get(1)?.wallet) === childWallet;
        const entry = [...before.slots].find(([idx, s]) => raw(s.wallet) === childWallet || raw(s.wallet) === null && (binds && idx === 1 || kind === 'vest-supply'));
        need(entry); const [, slot] = entry, pin = tokens.get(raw(slot.master)!)!, cash = physicalTransfer(first, pin, owner, binding, txs);
        need(cash && cash.to === executed.account && cash.targetWallet === childWallet); addCash(cash);
        const notification = executed.tx.inMessage; need(notification?.info.type === 'internal' && !notification.info.bounced && raw(notification.info.src) === cash.targetWallet);
        const credit = notification.body.beginParse(); need(credit.loadUint(32) === 0x7362d09c && credit.loadUintBig(64) === transfer.queryId && credit.loadCoins() === transfer.amount && raw(credit.loadAddress()) === owner);
        const payload = credit.loadBit() ? (() => { const p = credit.loadRef(); credit.endParse(); return p; })() : Cell.EMPTY.asBuilder().storeSlice(credit).endCell(); need(payload.equals(transfer.payload));
        if (kind === 'contribute') {
          need(before.identity.role === 0 && pin.family === 't3' && raw(slot.wallet) === childWallet);
          const a = decodeLaunchSale(before), z = decodeLaunchSale(after), old = a.entries.get(Address.parse(owner)), next = z.entries.get(Address.parse(owner));
          const p = transfer.payload.beginParse(); need(p.loadUint(32) === LAUNCH_OP.CONTRIBUTE); const minimum = p.loadCoins(); p.endParse();
          const acquired = (next?.tokens ?? 0n) - (old?.tokens ?? 0n), booked = (next?.paid ?? 0n) - (old?.paid ?? 0n), events = saleEvents(executed);
          if (acquired > 0n) {
            // K13: the sale books only the exact cost, at the credit instant, of the tokens it credits (SEVT kind 1 logs it
            // as a, the tokens as b) and returns the rest of the payment to the buyer in the same transaction.
            const quote = currentLaunchpadQuote(a, transfer.amount, executed.tx.now), logged = events.filter(v => v.kind === SALE_PURCHASE_EVENT);
            need(logged.length === 1 && logged[0].queryId === transfer.queryId && logged[0].owner === owner && logged[0].a === booked && logged[0].b === acquired);
            need(acquired >= minimum && acquired === quote.tokens && booked === quote.exact && booked <= transfer.amount
              && z.raised - a.raised === booked && z.sold - a.sold === acquired);
            e.contributionRaw = String(booked); e.allocationAcquiredRaw = String(acquired);
            returnAmount = transfer.amount - booked;
          } else { need(booked === 0n && z.raised === a.raised && z.sold === a.sold && events.length === 0); refundAmount = transfer.amount; }
        } else if (kind === 'supply') {
          const a = decodeLaunchSale(before), z = decodeLaunchSale(after);
          if (binds) need(z.nominee === null);
          need(z.inventory - a.inventory === transfer.amount); e.inventorySuppliedRaw = String(transfer.amount);
        } else {
          // Before the vault learns its wallet the notification is not counted; the creator's VVSY can count those
          // tokens later (vest-sync). A counted notification adds exactly the transfer.
          const growth = decodeLaunchVesting(after).deposited - decodeLaunchVesting(before).deposited;
          need(growth === (raw(slot.wallet) === null ? 0n : transfer.amount)); e.inventorySuppliedRaw = String(growth);
        }
      } else if (kind === 'vest-sync') {
        // VVSY: the vault's wallet carries a self-transfer of the count plus the amount; its notification (sender: the
        // vault) adds what it proved to deposited. A probe moves no cash and is not a deposit by anyone. A refused probe
        // bounces at the wallet and changes no counter.
        need(before.identity.role === 2 && raw(before.identity.creator) === owner);
        const q = message.body.beginParse(); q.skip(96); const amount = q.loadCoins(); q.endParse();
        const wallet = raw(before.slots.get(0)?.wallet), vault = executed.account; need(wallet);
        const answer = txs.filter(t => t.account === vault && t.succeeded && reached.has(t.hash) && t.tx.lt > executed.tx.lt && maybe(() => {
          const m = t.tx.inMessage; need(m?.info.type === 'internal' && !m.info.bounced && raw(m.info.src) === wallet);
          const n = m.body.beginParse(); need(n.loadUint(32) === 0x7362d09c); n.loadUintBig(64); n.loadCoins(); need(raw(n.loadAddress()) === vault); return true;
        }) === true);
        const refused = txs.filter(t => t.account === vault && reached.has(t.hash) && t.tx.lt > executed.tx.lt && t.tx.inMessage?.info.type === 'internal' && t.tx.inMessage.info.bounced && raw(t.tx.inMessage.info.src) === wallet);
        need(answer.length + refused.length <= 1);
        if (answer.length) {
          const a = decodeLaunchVesting(launchpadChild(answer[0], binding)), z = decodeLaunchVesting(launchpadChild(answer[0], binding, true)), counted = z.deposited - a.deposited;
          need(counted >= 0n && counted <= amount && z.claimed === a.claimed && z.returned === a.returned); e.inventorySuppliedRaw = String(counted);
        } else if (refused.length) {
          const a = decodeLaunchVesting(launchpadChild(refused[0], binding)), z = decodeLaunchVesting(launchpadChild(refused[0], binding, true));
          need(z.deposited === a.deposited && z.claimed === a.claimed && z.returned === a.returned);
        } else payoutComplete = false;
      } else if (kind === 'claim') {
        const a = decodeLaunchSale(before), z = decodeLaunchSale(after), entry = a.entries.get(Address.parse(owner)); need(entry && !z.entries.has(Address.parse(owner)) && [2, 3].includes(a.phase));
        e.allocationRetiredRaw = String(entry.tokens); e.contributionRetiredRaw = String(entry.paid);
        need(a.phase === 2 ? a.tokDue - z.tokDue === entry.tokens : a.t3Due - z.t3Due === entry.paid);
        if (a.phase === 3) refundAmount = entry.paid;
      } else if (kind === 'finalize' || kind === 'cancel') {
        const a = decodeLaunchSale(before), z = decodeLaunchSale(after); need(z.phase >= 2 && (a.phase === 1 || a.phase === z.phase));
        if (a.phase === 1 && z.phase === 2) { const fee = a.raised * BigInt(a.feeBps) / 10000n, net = a.raised - fee; e.feeAllocatedRaw = String(fee); e.lpFundingAllocatedRaw = String(net / 2n); e.creatorProceedsAllocatedRaw = String(net - net / 2n); need(z.tokDue === a.sold); }
        else if (a.phase === 1 && z.phase === 3) need(z.t3Due === a.raised);
      } else if (kind === 'owed') {
        const s = message.body.beginParse(); s.skip(96); const slot = s.loadUint(8), beneficiary = raw(s.loadAddress())!; s.endParse(); const amount = owed(before, slot, beneficiary);
        need(before.slots.has(slot) && amount > 0n && owed(after, slot, beneficiary) === 0n); e.aggregateOwed = true; e.owedRetiredRaw = String(amount); e.recoveryBeneficiary = beneficiary;
      } else if (kind === 'archive-claim') {
        const claim = verifyLaunchpadArchiveClaim(message.body, executed.account, before, after);
        e.aggregateOwed = true; e.owedRetiredRaw = claim.amountRaw; e.recoveryBeneficiary = claim.beneficiary;
      } else if (kind === 'holder-claim') {
        const claim = verifyLaunchpadHolderClaim(executed, before, after);
        e.aggregateOwed = true; e.recoveredAccountingRaw = claim.amountRaw; e.recoveryBeneficiary = claim.beneficiary; e.queryId = claim.queryId;
      } else if (kind === 'vest-claim' || kind === 'vest-return') {
        const a = decodeLaunchVesting(before), z = decodeLaunchVesting(after); need(kind === 'vest-claim' ? z.claimed > a.claimed : z.returned > a.returned);
      } else if (kind === 'lp-seed') {
        const a = decodeLaunchLp(before), z = decodeLaunchLp(after); need(a.armedAt > 0 && a.t3Bal + a.tokenBal > 0n && z.t3Bal === 0n && z.tokenBal === 0n);
        proveLpShares = true;
      } else if (kind === 'lp-release') {
        const s = message.body.beginParse(); s.skip(96); s.loadCoins(); s.loadCoins(); proveLpShares = s.loadBit(); s.endParse();
      }
      if (proveLpShares) {
        const liquidity = verifyCurrentLaunchpadLiquidity(executed, binding, txs, tokens);
        if (liquidity.status === 'unavailable') e.issues.push('launchpad_lp_share_boundary_required');
        else {
          e.lpShares = liquidity.shares; for (const cash of liquidity.cash) addCash(cash);
          // Seed commands are counted by the direct holder transfer loop below;
          // removal commands originate at the pool and have a distinct cash leg.
          if (kind === 'lp-release') for (const [root, amount] of Object.entries(liquidity.pendingOut)) sum(e.pendingOut, root, BigInt(amount));
          e.evidenceHashes.push(...liquidity.evidenceHashes);
          if (liquidity.status !== 'confirmed') payoutComplete = false;
        }
      }
      // Every original emitted transfer remains pending until its independently
      // authenticated source debit and destination credit are both present.
      let returned = false, owedCredit = 0n;
      for (const outgoing of executed.tx.outMessages.values()) {
        if (outgoing.info.type !== 'internal') continue;
        const request = maybe(() => tokenTransfer(outgoing.body)); if (!request) continue;
        const wallet = raw(outgoing.info.dest)!, entry = [...before.slots].find(([, s]) => raw(s.wallet) === wallet); need(entry);
        const [slotIndex, slot] = entry;
        // The VVSY probe is the vault's transfer to itself, proved by its answer above.
        if (kind === 'vest-sync') { need(request.owner === executed.account); continue; }
        if (returnAmount !== null) {
          need(!returned && isLaunchPurchaseReturn(request, query, returnAmount, owner));
          returned = true;
        }
        const root = raw(slot.master)!, source = one(txs.filter(t => t.account === wallet && receives(executed, outgoing, t))), cash = source ? physicalTransfer(source, tokens.get(root)!, executed.account, binding, txs) : null;
        if (cash) { addCash(cash); continue; }
        // A transfer the child's wallet refuses bounces to the child, which credits it to the recipient's owed balance.
        const bounce = source ? one(txs.filter(t => t.account === executed.account && t.succeeded && t.tx.inMessage?.info.type === 'internal' && t.tx.inMessage.info.bounced && linked(source, t))) : null;
        if (bounce && maybe(() => { owedCredited(bounce, binding, slotIndex, request.owner, request.amount, 3); return true; })) {
          if (!e.evidenceHashes.includes(bounce.hash)) e.evidenceHashes.push(bounce.hash);
          if (request.owner === owner) owedCredit += request.amount;
          continue;
        }
        payoutComplete = false; sum(e.pendingOut, root, request.amount);
      }
      if (returnAmount !== null) need(returned === (returnAmount > 0n));
      // A refused purchase the sale cannot refund at once is owed to the buyer in the same transaction.
      if (refundAmount !== null && kind === 'contribute' && !executed.tx.outMessages.values().some(m => m.info.type === 'internal' && maybe(() => tokenTransfer(m.body)) !== null)
        && maybe(() => { owedCredited(executed, binding, 0, owner, refundAmount!, null); return true; })) owedCredit += refundAmount;
      e.owedCreditedRaw = String(owedCredit);
      const refund = refundAmount !== null;
      if (refund) need(e.cash.some(c => c.to === owner && c.root === binding.manifest.contracts.T3Hub!.address && BigInt(c.amountRaw) === refundAmount) || owedCredit === refundAmount || !payoutComplete);
      e.outcome = payoutComplete && !e.issues.includes('launchpad_lp_share_boundary_required') ? (refund ? 'refunded' : 'delivered') : 'accepted';
    } catch { e.outcome = 'unresolved'; e.issues.push('launchpad_current_evidence_incomplete'); }
  }
  for(const executed of txs){
    const message=executed.tx.inMessage;
    if(!executed.succeeded||message?.info.type!=='internal'||message.info.bounced||message.body.isExotic||message.body.bits.length<32
      ||message.body.beginParse().preloadUint(32)!==LP_SEED_REPLY)continue;
    const r=maybe(()=>readSeedPreview(message.body,LP_SEED_REPLY));
    const child=maybe(()=>launchpadChild(executed,binding));
    if(!r?.allowed||child?.identity.role!==1)continue;
    const before=maybe(()=>decodeLaunchLp(child)),after=maybe(()=>decodeLaunchLp(launchpadChild(executed,binding,true)));
    if(!before||!after||raw(before.pool)!==raw(message.info.src)||before.automation.fund<=after.automation.fund
      ||!([raw(before.identity.creator),raw(before.lpRecipient),executed.account].includes(owner)))continue;
    const e=initial(executed,executed.account,child,'lp-seed-automatic',r.id,message.body.hash().toString('hex'),binding);
    e.owner=owner;e.evidenceHashes=[executed.hash];
    try{
      const pins=new Map<string,LaunchpadToken>();
      for(const slot of before.slots.values()){const root=raw(slot.master)!;pins.set(root,token(root,executed,binding,txs,e.evidenceHashes));}
      const proof=verifyCurrentLaunchpadLiquidity(executed,binding,txs,pins);
      if(proof.status==='unavailable'){e.issues.push('launchpad_lp_share_boundary_required');}
      else{
        e.lpSeed={beneficiary:raw(before.lpRecipient)!,unlockAt:before.unlockAt,side:r.side,amountRaw:String(r.amount),
          reserveBeforeRaw:String(before.automation.fund),reserveAfterDispatchRaw:String(after.automation.fund)};
        e.lpShares=proof.shares;e.cash=proof.cash;e.pendingOut=proof.pendingOut;e.projectRoot=raw(before.slots.get(1)?.master);
        e.evidenceHashes.push(...proof.evidenceHashes);
        e.outcome=proof.status==='confirmed'?'delivered':'accepted';
      }
    }catch{e.issues.push('launchpad_current_evidence_incomplete');}
    result.push({economics:e});
  }
  return result;
}

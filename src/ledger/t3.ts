import { Address, Cell, beginCell } from '@ton/core';
import type { LedgerEvent, LedgerEvidenceRef, LedgerMovement } from './types';
import type { Flow, Node, ProjectionInput } from './project';
import { chainCoversTransaction } from './project';
import { canonicalLedgerAddress, canonicalLedgerHash } from './normalize';
import { bodyCell, tokenWire, NOTIFY, TRANSFER } from './wire';
import type { LedgerT3RedemptionBinding } from './bindings';
import { currentT3WalletAddress } from './currentT3State';
import * as w from './currentT3Wire';
import { currentT3HubBoundary, currentT3RecordRetry, currentT3ReserveDelta, currentT3WalletDelta } from './currentT3Proof';

/**
 * The hub's record openings by deposit slot and key. One deposit is one credit: the opening that counted it (from its
 * notification or a credit certificate) is `node`; reopenings after a certified failure of an earlier send (counted
 * false, T3FC kind 2) carry the same credit and are kept as evidence only, so a reopened deposit is never counted twice
 * and a reopening alone never registers one. Openings that disagree on the credit, or two that both counted, leave the
 * slot and key out.
 */
export function t3RecordOpenings(hubNodes: readonly Node[]) {
    const openings = new Map<string, { node: Node | null; credit: Cell; reopened: Node[] } | null>();
    for (const n of hubNodes)
        for (const m of n.raw.outMessages) {
            const body = bodyCell(m), open = body ? w.t3RecordOpening(body) : null;
            // The hub dates each opening with its own transaction's time.
            if (!open || open.sentAt !== n.raw.utime)
                continue;
            const id = `${open.slot}:${open.key}`, prior = openings.get(id);
            if (prior === null)
                continue;
            if (prior && (!prior.credit.equals(open.credit) || (open.counted && prior.node))) {
                openings.set(id, null);
                continue;
            }
            const entry = prior ?? { node: null, credit: open.credit, reopened: [] };
            if (open.counted)
                entry.node = n;
            else
                entry.reopened.push(n);
            openings.set(id, entry);
        }
    return new Map([...openings].flatMap(([id, entry]) => entry ? [[id, entry] as const] : []));
}

export type LedgerT3Hub = {
    address: string;
    root: string;
    codeHash: string;
    redemptionBinding: LedgerT3RedemptionBinding;
    reserveRoots: string[];
    vaults: string[];
};
export type T3LedgerOperation = {
    anchor: Node;
    kind: 't3_mint' | 't3_redeem' | 'swap' | 'transfer';
    queryId: string;
    confirmed: boolean;
    evidence: LedgerEvidenceRef[];
    issue?: string;
    settlement: NonNullable<LedgerEvent['settlement']>;
};
type T3Settlement = NonNullable<NonNullable<LedgerEvent['settlement']>['t3']>;
const addr = (s?: string) => {
    try {
        return s ? canonicalLedgerAddress(s) : null;
    }
    catch {
        return null;
    }
};
const ref = (n: Node): LedgerEvidenceRef => ({ account: n.account, lt: n.raw.lt, hash: canonicalLedgerHash(n.raw.hash), utime: n.raw.utime });
/** Each physical transaction once, in first-seen order. */
const distinct = (ns: Node[]) => [...new Map(ns.map(n => [n.id, n])).values()];
const ok = (n: Node) => n.raw.success && n.raw.status !== 'failed' && !n.raw.inMessage?.bounced;
const zero = () => ['0', '0', '0'];
const MINT_LEG = 3;
type HubBoundary = NonNullable<Awaited<ReturnType<typeof currentT3HubBoundary>>>;
type WalletDebit = NonNullable<Awaited<ReturnType<typeof currentT3WalletDelta>>>;
/** T3HubLegTerms: amount, recipient, the owner (who receives the excess and alone may redirect a retry), query id. */
function legTerms(c: Cell) {
    const s = c.beginParse(), v = { amount: s.loadCoins(), recipient: s.loadAddress().toRawString(), owner: s.loadAddress().toRawString(), queryId: s.loadUintBig(64) };
    s.endParse();
    return v;
}
/** T3ReserveCredit: the deposit's owner, query id, amount and normalized intent. */
function reserveCredit(c: Cell) {
    const s = c.beginParse(), v = { owner: s.loadAddress().toRawString(), queryId: s.loadUintBig(64), amount: s.loadCoins(), intent: s.loadRef() };
    s.endParse();
    return v;
}
/** The hub's normalization of a deposit's forward payload (deposit_intent.tolk t3_deposit_intent): a well-formed
 * MINT, PAIR or SWAP instruction to a basechain recipient, otherwise the empty cell (an exact owner refund claim). */
function depositIntent(payload: Cell): Cell {
    try {
        if (payload.isExotic || payload.refs.length)
            return Cell.EMPTY;
        const s = payload.beginParse(), op = s.loadUint(32);
        if (op === w.T3_SWAP) {
            if (s.loadUint(2) > 2)
                return Cell.EMPTY;
        }
        else if (op !== w.T3_MINT && op !== w.T3_PAIR)
            return Cell.EMPTY;
        s.loadCoins();
        const recipient = s.loadAddress();
        return recipient.workChain === 0 && s.remainingBits === 0 && s.remainingRefs === 0 ? payload : Cell.EMPTY;
    }
    catch {
        return Cell.EMPTY;
    }
}
/** What an authenticated hub transaction was asked to do. The hub itself authenticates a record's request
 * (its sender is the record of that slot, key and leg) and the burning wallet, so a successful transaction
 * with a pinned code and authenticated states carries an authentic request. */
type HubRequest = { kind: 'execute'; slot: number; key: bigint; refund: boolean; to: string; credit: Cell; first: Cell | null; partner: bigint }
    | { kind: 'dispatch'; slot: number; key: bigint; leg: number; attempt: bigint; sentAt: number; terms: ReturnType<typeof legTerms> }
    | { kind: 'burn'; attempt: ReturnType<typeof w.t3Attempt> }
    | { kind: 'other' };
function hubRequest(n: Node): HubRequest {
    try {
        const body = bodyCell(n.raw.inMessage);
        if (body && !body.isExotic) {
            const s = body.beginParse(), op = s.loadUint(32);
            if (op === w.T3_HUB_EXECUTE) {
                const slot = s.loadUint(2), key = s.loadUintBig(64), refund = s.loadBit(), to = s.loadAddress().toRawString(), credit = s.loadRef(), first = s.loadMaybeRef(), partner = s.loadUintBig(64);
                s.endParse();
                return { kind: 'execute', slot, key, refund, to, credit, first, partner };
            }
            if (op === w.T3_HUB_DISPATCH) {
                const slot = s.loadUint(2), key = s.loadUintBig(64), leg = s.loadUint(3), attempt = s.loadUintBig(64), sentAt = s.loadUint(32);
                s.loadAddress();
                const terms = legTerms(s.loadRef());
                s.endParse();
                return { kind: 'dispatch', slot, key, leg, attempt, sentAt, terms };
            }
            if (op === w.T3_WALLET_BURN) {
                const attempt = w.t3Attempt(s.loadRef());
                s.endParse();
                return { kind: 'burn', attempt };
            }
        }
    }
    catch { /* not a request this projection reads */ }
    return { kind: 'other' };
}
/** One attempt of one leg the hub sent: the mint (leg 3) or the reserve payout of output 0..2, of a deposit
 * (slot 0..2, keyed by its vault transaction) or redemption (slot 3, keyed by its burn transaction). */
type LegSend = { node: Node; index: number; slot: number; key: bigint; leg: number; attempt: bigint; sentAt: number; amount: bigint; queryId: bigint; recipient: string | null };
function legSends(n: Node): LegSend[] {
    const sends: LegSend[] = [];
    for (const [index, m] of n.raw.outMessages.entries()) {
        const mint = w.t3Mint(m);
        if (mint) {
            const id = mint.identity;
            if (id.domain === 0 && id.slot < 3 && id.output === 0)
                sends.push({ node: n, index, slot: id.slot, key: id.key, leg: MINT_LEG, attempt: id.attempt, sentAt: id.sentAt, amount: mint.amount, queryId: mint.queryId, recipient: null });
            continue;
        }
        const command = tokenWire(m), id = command?.op === TRANSFER ? w.t3PayoutIdentity(command.forward) : null;
        if (command && id && id.domain === (id.slot === 3 ? 1 : 0) && id.output < 3 && command.owner)
            sends.push({ node: n, index, slot: id.slot, key: id.key, leg: id.output, attempt: id.attempt, sentAt: id.sentAt, amount: BigInt(command.amountRaw), queryId: BigInt(command.queryId), recipient: command.owner });
    }
    return sends;
}
const legKey = (slot: number, key: bigint, leg: number) => `${slot}:${key}:${leg}`;
export async function decodeT3(input: ProjectionInput, nodes: Node[], flows: Flow[], receiptFor: (n: Node, i: number) => Node | null, attach: (a: Node, b: Node) => void) {
    const operations: T3LedgerOperation[] = [], usedFlows = new Set<string>(), credited = new Set<string>();
    for (const hub of input.t3Hubs?.values() ?? []) {
        const binding = hub.redemptionBinding;
        const walletOf = (owner: string, code: Cell) => currentT3WalletAddress(Address.parse(owner), Address.parse(hub.address), binding.proofCodeHash, code);
        const t3Asset = (wallet: string, owner: string) => input.wallets.get(wallet) ?? { kind: 'jetton' as const, id: `${input.network}:jetton:${hub.root}`, master: hub.root, wallet, owner, decimals: 9, symbol: 'T3' };
        // The owner's T3 debit is the wallet transaction that dispatched the
        // original (attempt 0) transfer or burn. Like every token debit it names
        // that transaction's outgoing message index; every path records it alike.
        const debitOwner = (source: Node, messageIndex: number, attempt: ReturnType<typeof w.t3Attempt>, debit: WalletDebit) => {
            const id = `${source.id}:${attempt.burn ? 't3-burn' : 't3-transfer-out'}`;
            if (!source.event || source.event.movements.some(m => m.id === id))
                return;
            source.event.movements.push({ id, direction: 'out', ...(attempt.burn ? { purpose: 't3_burn' as const } : {}), asset: t3Asset(source.account, attempt.owner), amountRaw: String(attempt.amount), source: attempt.owner, destination: attempt.burn ? hub.address : attempt.recipient, evidence: { kind: attempt.burn ? 't3_burn' : 'jetton_internal_transfer', messageIndex, bodyHash: bodyCell(source.raw.inMessage)?.hash().toString('hex'), stateBeforeHash: debit.beforeState?.dataHash, stateAfterHash: debit.afterState.dataHash, beforeSeqno: debit.before.seqno, afterSeqno: debit.after.seqno, transactions: [ref(source)] } });
        };
        // A wallet transaction's original attempt: its outgoing message index and the authenticated debit.
        const originalDebit = async (source: Node, attempt: ReturnType<typeof w.t3Attempt>) => {
            const index = source.raw.outMessages.findIndex(m => {
                const a = attempt.burn ? w.t3Burn(m) : w.t3Delivery(m);
                return a && a.id === attempt.id && a.originLt === attempt.originLt && a.attempt === 0n && a.sentAt === source.raw.utime && w.t3SameRequest(a, attempt);
            });
            const debit = index >= 0 && BigInt(source.raw.lt) === attempt.originLt ? await currentT3WalletDelta(input, source, binding, attempt.owner, -attempt.amount) : null;
            if (!debit || source.account !== walletOf(attempt.owner, Cell.fromBase64(debit.after.state.codeBoc!)))
                return null;
            return { index, debit, first: (attempt.burn ? w.t3Burn : w.t3Delivery)(source.raw.outMessages[index])! };
        };
        // A dispatch debits the original wallet even if the destination later
        // rejects it. Recovery and delivery do not erase or repeat that debit.
        for (const source of nodes) {
            if (!source.event || !ok(source))
                continue;
            for (const message of source.raw.outMessages) {
                const attempt = w.t3Delivery(message) ?? w.t3Burn(message);
                if (!attempt || attempt.owner !== input.owner || attempt.attempt !== 0n || attempt.originLt !== BigInt(source.raw.lt))
                    continue;
                const original = await originalDebit(source, attempt);
                if (original)
                    debitOwner(source, original.index, original.first, original.debit);
            }
        }
        // A retried wallet attempt was dispatched by its T3WalletRecord, authenticated with the retry's command.
        const walletRecordRetry = async (wallet: Node, attempt: ReturnType<typeof w.t3Attempt>) => {
            const recordAddress = addr(wallet.raw.inMessage?.source);
            const record = nodes.find(n => n.account === recordAddress && n.raw.outMessages.some((_, i) => receiptFor(n, i)?.id === wallet.id));
            return record && await currentT3RecordRetry(input, record, wallet, binding.walletRecordHash, attempt) ? record : null;
        };
        const hubNodes = nodes.filter(n => n.account === hub.address && ok(n)).sort((a, b) => BigInt(a.raw.lt) < BigInt(b.raw.lt) ? -1 : 1);
        const boundaries = new Map<string, Promise<HubBoundary | null>>();
        const authentic = (n: Node) => {
            let boundary = boundaries.get(n.id);
            if (!boundary)
                boundaries.set(n.id, boundary = currentT3HubBoundary(input, n, binding));
            return boundary;
        };
        const requests = new Map(hubNodes.map(n => [n.id, hubRequest(n)]));
        const sends = new Map<string, LegSend[]>(), sendsOf = new Map<string, LegSend[]>();
        for (const n of hubNodes) {
            const own = legSends(n);
            sendsOf.set(n.id, own);
            for (const send of own) {
                const k = legKey(send.slot, send.key, send.leg);
                sends.set(k, [...sends.get(k) ?? [], send]);
            }
        }
        // Pending credits the hub opened in their own records, by deposit slot and key.
        const opened = t3RecordOpenings(hubNodes);
        const executions = new Map<string, Node>();
        for (const n of hubNodes) {
            const r = requests.get(n.id)!;
            if (r.kind === 'execute')
                executions.set(`${r.slot}:${r.key}`, n);
        }
        // The transactions that carried a request to the hub: its record's, a pair partner's and the requester's.
        const requesters = (n: Node) => {
            const chain: Node[] = [];
            for (let at = n, hop = 0; hop < 3; hop++) {
                const source = addr(at.raw.inMessage?.source);
                const prior = source ? nodes.find(p => p.account === source && ok(p) && p.raw.outMessages.some((_, i) => receiptFor(p, i)?.id === at.id)) : undefined;
                if (!prior || prior.account === hub.address)
                    break;
                chain.push(prior);
                at = prior;
            }
            return chain;
        };
        /** The delivered attempt of a leg: attempt 0 itself, or a later attempt the hub sent on its record's
         * dispatch with the leg's recorded terms (only the recipient may differ). Returns the delivery's nodes. */
        const deliverLeg = async (first: LegSend, recipient: string, purpose: LedgerMovement['purpose']) => {
            for (const send of sends.get(legKey(first.slot, first.key, first.leg)) ?? []) {
                if (send.amount !== first.amount || send.queryId !== first.queryId || send.attempt < first.attempt || !await authentic(send.node))
                    continue;
                let to = recipient, provenance: Node[] = [];
                if (send !== first) {
                    const r = requests.get(send.node.id)!;
                    if (r.kind !== 'dispatch' || r.slot !== first.slot || r.key !== first.key || r.leg !== first.leg || r.attempt !== send.attempt || r.sentAt !== send.sentAt || r.terms.amount !== first.amount || r.terms.queryId !== first.queryId)
                        continue;
                    to = r.terms.recipient;
                    provenance = requesters(send.node);
                }
                const target = receiptFor(send.node, send.index);
                if (!target || !ok(target))
                    continue;
                if (send.leg === MINT_LEG) {
                    const boundary = (await authentic(send.node))!, wallet = walletOf(to, boundary.afterState.walletCode);
                    if (target.account !== wallet || addr(send.node.raw.outMessages[send.index].destination) !== wallet || !await currentT3WalletDelta(input, target, binding, to, send.amount))
                        continue;
                    return { recipient: to, nodes: [...provenance, send.node, target], credit: target, send };
                }
                const route = binding.reserveRoutes.find(r => r.slot === send.leg);
                if (!route || target.account !== route.vault || send.recipient !== to)
                    continue;
                for (const f of flows) {
                    if (!f.confirmed || f.source.id !== target.id || f.recipientAsset.owner !== to || f.recipientAsset.master !== route.root || f.wire.amountRaw !== String(send.amount) || f.wire.queryId !== String(send.queryId))
                        continue;
                    if (!await currentT3ReserveDelta(input, f.source, route, hub.address, -send.amount) || !await currentT3ReserveDelta(input, f.recipient, route, to, send.amount))
                        continue;
                    usedFlows.add(f.id);
                    for (const movement of f.recipient.event?.movements ?? [])
                        if (movement.direction === 'in' && movement.asset.master === route.root && movement.amountRaw === String(send.amount))
                            movement.purpose = purpose;
                    return { recipient: to, nodes: [...provenance, send.node, f.source, f.recipient], credit: f.recipient, send };
                }
            }
            return null;
        };
        /** The legs an execution or redemption sent at once (attempt 0, sent by that transaction). */
        const firstLegs = (n: Node, slot: number, key: bigint) => (sendsOf.get(n.id) ?? []).filter(s => s.slot === slot && s.key === key && s.attempt === 0n && s.sentAt === n.raw.utime);
        type Resolved = { basket: string[]; delivered: string[]; minted: bigint; complete: boolean; nodes: Node[]; recipients: string[] };
        /** Every leg sent at once, each delivered by some attempt. A mint to the owner credits the owner's wallet. */
        const resolveLegs = async (legs: LegSend[], mintTo: string | null, payTo: string, purpose: LedgerMovement['purpose'], evidence: (credit: Node, ns: Node[]) => LedgerMovement['evidence']): Promise<Resolved> => {
            const basket = zero(), delivered = zero(), ns: Node[] = [], recipients: string[] = [];
            let minted = 0n, complete = legs.length > 0;
            for (const leg of legs) {
                if (leg.leg === MINT_LEG) {
                    const done = mintTo === null ? null : await deliverLeg(leg, mintTo, undefined);
                    if (!done) {
                        complete = false;
                        continue;
                    }
                    minted += leg.amount;
                    ns.push(...done.nodes);
                    recipients.push(done.recipient);
                    const wallet = done.credit;
                    if (done.recipient === input.owner && wallet.event && !credited.has(wallet.id)) {
                        credited.add(wallet.id);
                        wallet.event.movements.push({ id: `${wallet.id}:t3-mint-credit`, direction: 'in', purpose: 't3_mint', asset: t3Asset(wallet.account, done.recipient), amountRaw: String(leg.amount), source: hub.address, destination: done.recipient, evidence: evidence(wallet, done.nodes) });
                    }
                    continue;
                }
                basket[leg.leg] = String(leg.amount);
                const done = leg.recipient === payTo ? await deliverLeg(leg, payTo, purpose) : null;
                if (!done) {
                    complete = false;
                    continue;
                }
                delivered[leg.leg] = String(leg.amount);
                ns.push(...done.nodes);
                recipients.push(done.recipient);
            }
            return { basket, delivered, minted, complete, nodes: ns, recipients };
        };
        const fees = (ns: Node[]) => ns.map(n => ({ transaction: ref(n), amountRaw: n.raw.totalFeesRaw ?? null, includedInOwnerFeeMovements: !!n.event }));
        const settle = (anchor: Node, kind: T3LedgerOperation['kind'], queryId: string, ns: Node[], confirmed: boolean, issue: string, t3: Omit<T3Settlement, 'hub' | 'root' | 'reserveRoots' | 'feeBreakdown' | 'localNetworkFees'>) => {
            const unique = distinct([anchor, ...ns]);
            for (const n of unique)
                attach(anchor, n);
            operations.push({ anchor, kind, queryId, confirmed, evidence: unique.map(ref), ...(!confirmed ? { issue } : {}), settlement: { protocol: 't3', operation: kind, status: confirmed ? 'confirmed' : 'incomplete', evidence: unique.map(ref), t3: { hub: hub.address, root: hub.root, reserveRoots: hub.reserveRoots, feeBreakdown: 'unavailable', ...t3, localNetworkFees: fees(unique) } } });
        };
        // Reserve deposits: each identified by its slot and its vault's receiving transaction (the hub's key).
        type Deposit = { slot: number; key: bigint; flow: Flow; owner: string; queryId: bigint; amount: bigint; intent: Cell; registration: Node | null; proved: boolean };
        const deposits = new Map<string, Deposit>();
        for (const route of binding.reserveRoutes)
            for (const f of flows) {
                const owner = f.sourceAsset.owner;
                if (!f.confirmed || f.recipient.account !== route.vault || f.recipientAsset.master !== route.root || !owner)
                    continue;
                const notifyIndex = f.recipient.raw.outMessages.findIndex(m => addr(m.destination) === hub.address && tokenWire(m)?.op === NOTIFY);
                const notification = notifyIndex < 0 ? null : f.recipient.raw.outMessages[notifyIndex];
                const key = notification?.createdLt ? BigInt(notification.createdLt) - 1n : BigInt(f.recipient.raw.lt);
                const registration = notification ? receiptFor(f.recipient, notifyIndex) : null;
                const deposit: Deposit = { slot: route.slot, key, flow: f, owner, queryId: BigInt(f.wire.queryId), amount: BigInt(f.wire.amountRaw), intent: depositIntent(f.wire.forward), registration: registration && ok(registration) && await authentic(registration) ? registration : null, proved: false };
                const credit = beginCell().storeAddress(Address.parse(owner)).storeUint(deposit.queryId, 64).storeCoins(deposit.amount).storeRef(deposit.intent).endCell();
                const open = opened.get(`${route.slot}:${key}`);
                // Registered: executed or opened by its own notification, or opened from a credit certificate. Only the
                // opening that counted the deposit registers it; a reopening never does.
                if ((!deposit.registration && !(open?.node && await authentic(open.node))) || (open && !open.credit.equals(credit)))
                    continue;
                deposit.proved = !!await currentT3ReserveDelta(input, f.source, route, owner, -deposit.amount) && !!await currentT3ReserveDelta(input, f.recipient, route, hub.address, deposit.amount);
                deposits.set(`${route.slot}:${key}`, deposit);
            }
        const consumed = new Set<string>();
        for (const n of executions.values()) {
            const r = requests.get(n.id)!;
            if (r.kind === 'execute' && r.first && await authentic(n))
                consumed.add(`${1 - r.slot}:${r.partner}`);
        }
        for (const [id, d] of deposits) {
            if (consumed.has(id))
                continue;
            const execution = d.registration && !opened.has(id) ? d.registration : executions.get(id) ?? null;
            const request = execution ? requests.get(execution.id)! : null;
            const refundTo = request?.kind === 'execute' && request.refund ? request.to : null, refund = refundTo !== null;
            const partner = request?.kind === 'execute' && request.first ? deposits.get(`${1 - d.slot}:${request.partner}`) ?? null : null;
            const intent = w.t3Intent(d.intent), pair = intent?.op === w.T3_PAIR;
            const credits = [d, ...(partner ? [partner] : [])];
            // The execution names the credit the hub executed; a pair's names its partner's credit as the first.
            const sameCredit = (c: Cell, x: Deposit) => { try { const v = reserveCredit(c); return v.owner === x.owner && v.queryId === x.queryId && v.amount === x.amount && v.intent.equals(x.intent); } catch { return false; } };
            const executed = !!execution && !!await authentic(execution) && (request?.kind !== 'execute' || (sameCredit(request.credit, d) && (!request.first || (!!partner && sameCredit(request.first, partner)))));
            const payTo = refundTo ?? (pair ? d.owner : intent?.recipient ?? d.owner);
            const legs = executed ? firstLegs(execution!, d.slot, d.key) : [];
            const resolved = await resolveLegs(legs, refund ? null : intent?.recipient ?? null, payTo, refund ? 't3_refund' : 't3_payout',
                (credit, ns) => ({ kind: 't3_mint', bodyHash: bodyCell(credit.raw.inMessage)!.hash().toString('hex'), transactions: distinct([...credits.map(c => c.flow.source), ...ns]).filter(n => n.account !== credit.account || n.id === credit.id).map(ref) }));
            const recipients = [d.owner, payTo, ...(intent ? [intent.recipient] : []), ...resolved.recipients];
            if (!recipients.includes(input.owner))
                continue;
            const ns: Node[] = [];
            const basket = resolved.basket;
            for (const c of credits) {
                basket[c.slot] = String(c.amount);
                ns.push(c.flow.source, c.flow.recipient, ...(c.registration ? [c.registration] : []));
                const open = opened.get(`${c.slot}:${c.key}`);
                if (open)
                    ns.push(...(open.node ? [open.node] : []), ...open.reopened);
                if (c.proved) {
                    usedFlows.add(c.flow.id);
                    for (const movement of c.flow.source.event?.movements ?? [])
                        if (movement.direction === 'out' && movement.asset.master === binding.reserveRoutes[c.slot].root && movement.amountRaw === String(c.amount))
                            movement.purpose = 't3_collateral';
                }
            }
            if (execution && executed && execution !== d.registration)
                ns.push(...requesters(execution), execution);
            ns.push(...resolved.nodes);
            const anchor = [...credits.map(c => c.flow.source), ...resolved.nodes.filter(n => n.account !== hub.address)].find(n => n.event);
            if (!anchor)
                continue;
            const collateral = credits.every(c => c.proved) && (!pair || !!partner);
            const confirmed = executed && collateral && resolved.complete && distinct(ns).every(n => chainCoversTransaction(input.chains.get(n.account), n.raw));
            const kind = intent?.op === w.T3_SWAP ? 'swap' : 't3_mint';
            const stage = confirmed ? (refund ? 'refunded' : kind === 'swap' ? 'swapped' : 'minted') : !execution && opened.has(id) ? 'claimable' : 'unresolved';
            const queryId = String(d.queryId);
            settle(anchor, kind, queryId, ns, confirmed, 't3_physical_settlement_incomplete', { owner: d.owner, recipient: refund ? payTo : intent?.recipient ?? d.owner, queryId, amountRaw: String(d.amount), mintedRaw: String(resolved.minted), stage, basketRaw: basket, deliveredRaw: resolved.delivered,
                identity: { slot: d.slot, key: String(d.key), request: { sourceWallet: d.flow.source.account, bodyHash: bodyCell(d.flow.source.raw.inMessage)?.hash().toString('hex') ?? null, owner: d.owner, queryId, amountRaw: String(d.amount), intentHash: d.intent.bits.length ? d.intent.hash().toString('hex') : null } } });
        }
        // Redemptions: a burn with a redeem intent pays slot 3's legs, keyed by the hub's burn transaction.
        for (const burn of hubNodes) {
            const request = requests.get(burn.id)!;
            if (request.kind !== 'burn' || !request.attempt.customPayload)
                continue;
            const a = request.attempt, intent = w.t3Intent(a.customPayload!), key = BigInt(burn.raw.lt);
            const boundary = await authentic(burn);
            if (!boundary || !intent || intent.op !== w.T3_REDEEM)
                continue;
            const wallet = nodes.find(n => ok(n) && n.raw.outMessages.some((m, i) => receiptFor(n, i)?.id === burn.id && !!w.t3Burn(m)?.cell.equals(a.cell)));
            const original = wallet ? nodes.find(n => n.account === wallet.account && n.raw.lt === String(a.originLt)) : undefined;
            const debit = original && ok(original) ? await originalDebit(original, a) : null;
            const retry = wallet && a.attempt > 0n ? await walletRecordRetry(wallet, a) : null;
            const burned = !!wallet && !!debit && wallet.account === walletOf(a.owner, boundary.afterState.walletCode) && boundary.beforeState.supply - boundary.afterState.supply === a.amount
                && (a.attempt === 0n ? wallet.id === original!.id : !!retry && !!await currentT3WalletDelta(input, wallet, binding, a.owner, 0n));
            const resolved = await resolveLegs(firstLegs(burn, 3, key), null, intent.recipient, 't3_payout', () => ({ kind: 't3_burn' }));
            if (a.owner !== input.owner && intent.recipient !== input.owner && !resolved.recipients.includes(input.owner))
                continue;
            if (debit && a.owner === input.owner)
                debitOwner(original!, debit.index, debit.first, debit.debit);
            const ns = [...(original ? [original] : []), ...(retry ? [retry] : []), ...(wallet ? [wallet] : []), burn, ...resolved.nodes];
            const anchor = ns.find(n => n.event);
            if (!anchor)
                continue;
            const confirmed = burned && resolved.complete && distinct(ns).every(n => chainCoversTransaction(input.chains.get(n.account), n.raw));
            const queryId = String(a.queryId);
            settle(anchor, 't3_redeem', queryId, ns, confirmed, 't3_physical_settlement_incomplete', { owner: a.owner, recipient: intent.recipient, queryId, amountRaw: String(a.amount), mintedRaw: '0', stage: confirmed ? 'redeemed' : 'unresolved', basketRaw: resolved.basket, deliveredRaw: resolved.delivered,
                identity: { slot: 3, key: String(key), request: { sourceWallet: original?.account ?? null, bodyHash: original ? bodyCell(original.raw.inMessage)?.hash().toString('hex') ?? null : null, owner: a.owner, queryId, amountRaw: String(a.amount), intentHash: a.customPayload!.hash().toString('hex') } } });
        }
        // A cancelled burn: its T3WalletRecord restores the amount to the wallet (WalletRestore). The wallet accepts it
        // only from the record of that burn (id, originLt), which sends it only on its owner's cancel.
        for (const node of nodes) {
            const body = bodyCell(node.raw.inMessage);
            if (!body || !ok(node) || body.isExotic || !node.event)
                continue;
            try {
                const s = body.beginParse();
                if (s.loadUint(32) !== w.T3_WALLET_RESTORE)
                    continue;
                const attempt = w.t3Attempt(s.loadRef());
                s.endParse();
                if (!attempt.burn || attempt.owner !== input.owner)
                    continue;
                const delta = await currentT3WalletDelta(input, node, binding, input.owner, attempt.amount);
                if (!delta?.beforeState || node.account !== walletOf(input.owner, Cell.fromBase64(delta.after.state.codeBoc!)))
                    continue;
                const record = addr(node.raw.inMessage?.source)!, evidence: LedgerMovement['evidence'] = { kind: 't3_refund', bodyHash: body.hash().toString('hex'), stateBeforeHash: delta.beforeState.dataHash, stateAfterHash: delta.afterState.dataHash, beforeSeqno: delta.before.seqno, afterSeqno: delta.after.seqno, transactions: [ref(node)] };
                node.event.movements.push({ id: `${node.id}:t3-burn-cancel`, direction: 'in', purpose: 't3_refund', asset: t3Asset(node.account, input.owner), amountRaw: String(attempt.amount), source: hub.address, destination: input.owner, evidence });
                const original = nodes.find(n => n.account === node.account && n.raw.lt === String(attempt.originLt));
                const debit = original && ok(original) ? await originalDebit(original, attempt) : null;
                const requestBodyHash = debit ? bodyCell(original!.raw.inMessage)?.hash().toString('hex') ?? null : null;
                const ns = [...(original && debit ? [original] : []), ...requesters(node), node];
                const confirmed = !!requestBodyHash && chainCoversTransaction(input.chains.get(node.account), node.raw) && chainCoversTransaction(input.chains.get(node.account), original!.raw);
                const queryId = String(attempt.queryId);
                settle(node, 't3_redeem', queryId, ns, confirmed, 't3_cancel_history_incomplete', { owner: input.owner, recipient: input.owner, queryId, amountRaw: String(attempt.amount), stage: 'cancelled', basketRaw: zero(), deliveredRaw: zero(),
                    walletRecovery: { wallet: node.account, record, id: String(attempt.id), originLt: String(attempt.originLt), status: 'cancelled', restoredRaw: String(attempt.amount), requestBodyHash, recoveryBodyHash: body.hash().toString('hex') } });
            }
            catch { /* Malformed or unavailable recovery evidence cannot establish a credit. */ }
        }
        for (const source of nodes)
            for (const [index, message] of source.raw.outMessages.entries()) {
                const attempt = w.t3Delivery(message), recipient = receiptFor(source, index);
                if (!attempt || attempt.burn || !recipient || !ok(source) || !ok(recipient) || (attempt.owner !== input.owner && attempt.recipient !== input.owner))
                    continue;
                const credit = await currentT3WalletDelta(input, recipient, binding, attempt.recipient, attempt.amount);
                if (!credit || recipient.account !== walletOf(attempt.recipient, Cell.fromBase64(credit.after.state.codeBoc!)))
                    continue;
                const original = nodes.find(n => n.account === source.account && n.raw.lt === String(attempt.originLt));
                const debit = original && ok(original) ? await originalDebit(original, attempt) : null;
                if (!original || !debit)
                    continue;
                if (attempt.attempt === 0n ? source.id !== original.id : !await currentT3WalletDelta(input, source, binding, attempt.owner, 0n))
                    continue;
                const retryRecord = attempt.attempt > 0n ? await walletRecordRetry(source, attempt) : null;
                if (attempt.attempt > 0n && !retryRecord)
                    continue;
                const related = distinct([original, ...(retryRecord ? [retryRecord] : []), source, recipient]), refs = related.map(ref), anchor = attempt.owner === input.owner ? original : recipient;
                if (!anchor.event)
                    continue;
                if (attempt.owner === input.owner)
                    debitOwner(original, debit.index, debit.first, debit.debit);
                // A credit is identified by its receiving wallet transaction; the
                // sender's original and retry transactions are its provenance. A
                // send to oneself dispatches and receives at the same wallet: there
                // the receiving transaction is the credit's only reference, and the
                // original stays the debit's own.
                const creditRefs = related.filter(n => n.id === recipient.id || n.account !== recipient.account).map(ref);
                if (attempt.recipient === input.owner && recipient.event && !recipient.event.movements.some(m => m.id === `${recipient.id}:t3-transfer-in`))
                    recipient.event.movements.push({ id: `${recipient.id}:t3-transfer-in`, direction: 'in', asset: t3Asset(recipient.account, attempt.recipient), amountRaw: String(attempt.amount), source: attempt.owner, destination: attempt.recipient, evidence: { kind: 'jetton_internal_transfer', opcode: w.T3_WALLET_DELIVERY, bodyHash: bodyCell(recipient.raw.inMessage)!.hash().toString('hex'), stateBeforeHash: credit.beforeState?.dataHash, stateAfterHash: credit.afterState.dataHash, beforeSeqno: credit.before.seqno, afterSeqno: credit.after.seqno, transactions: creditRefs } });
                for (const n of related)
                    attach(anchor, n);
                const confirmed = related.every(n => chainCoversTransaction(input.chains.get(n.account), n.raw));
                operations.push({ anchor, kind: 'transfer', queryId: String(attempt.queryId), confirmed, evidence: refs, ...(!confirmed ? { issue: 't3_transfer_history_incomplete' } : {}), settlement: { status: confirmed ? 'confirmed' : 'incomplete', protocol: 't3', operation: 'transfer', evidence: refs } });
            }
    }
    return { operations, usedFlows };
}

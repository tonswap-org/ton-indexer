// Retired witness-model T3 layouts (hub receipt trees, wallet claim trees and failure journal). Only the runtime
// receipt replays in currentT3Receipts still read them; they are deleted with those replays. Nothing in the
// release ledger may import this module.
import { readDebtJournal } from '../runtime/currentOwedState';
import { replayCell } from '../data/replayCell';
import { beginCell, Cell, Dictionary, contractAddress, type Slice } from '@ton/core';
import { validJettonWalletProfile, type JettonWalletBudget } from '../config/runtimeManifest';
import type { CurrentT3Slot } from './currentT3State';
import type { RawMessage } from '../data/dataSource';
import type { Node, ProjectionInput } from './project';
import type { LedgerT3RedemptionBinding } from './bindings';
import { bodyCell } from './wire';
import { t3Leaf, t3PathRoot } from './currentT3Wire';
import { currentT3Boundary, currentT3BoundaryConfig } from './currentT3Proof';
const ordinary = (cell: Cell) => { if (cell.isExotic) throw Error('Exotic T3 state'); return cell.beginParse(); };
const slice = ordinary;
const hash = (n: bigint) => n.toString(16).padStart(64, '0');
function budget(cell: Cell): JettonWalletBudget {
    const s = ordinary(cell), v = { senderGas: s.loadUint(32), walletBounceGas: s.loadUint(32), burnWalletGas: s.loadUint(32), smallPayloadCells: s.loadUint(16),
        largeWalletGas: s.loadUint(32), largeSenderGas: s.loadUint(32), rentSeconds: s.loadUint(32), rentBits: s.loadUint(32), rentCells: s.loadUint(16),
        initBits: s.loadUint(32), initCells: s.loadUint(16), initCopies: s.loadUint(8), transferBits: s.loadUint(16), transferCells: s.loadUint(8), transferCopies: s.loadUint(8), creditProtection: s.loadBit() };
    s.endParse();
    return v;
}
const readOnly = <T>(parse: (s: Slice) => T) => ({ parse, serialize: () => { throw Error('Read only T3 dictionary'); } });
const slotValue = readOnly<CurrentT3Slot>(s => {
    const v = { master: s.loadAddress().toRawString(), wallet: s.loadMaybeAddress()?.toRawString() ?? null, walletGas: s.loadUint(32), walletGram: s.loadCoins().toString(), optional: s.loadBit(), budget: budget(s.loadRef()) };
    s.endParse();
    if (!validJettonWalletProfile(v.walletGas, v.walletGram, v.budget))
        throw Error('Invalid reserve wallet profile');
    return v;
});
function readHubFields(data: string | Cell, recordHub: boolean) {
    const cell = typeof data === 'string' ? replayCell(data) : data, s = ordinary(cell);
    const configCell = s.loadRef(), ledgerCell = s.loadRef(), economyCell = s.loadRef(), treesCell = recordHub ? null : s.loadRef();
    s.endParse();
    const c = ordinary(configCell), governance = c.loadAddress().toRawString(), proofCodeHash = hash(c.loadUintBig(256)), amp = c.loadUint(16), rentBits = c.loadUint(32), rentCells = c.loadUint(32), walletCode = c.loadRef(), recordCode = recordHub ? c.loadRef() : null, metadata = c.loadRef();
    const policies = c.loadDict(Dictionary.Keys.Uint(8), readOnly(p => { const v = { scale: p.loadUint(32), codeHash: hash(p.loadUintBig(256)), lockExit: p.loadUint(16), balanceExit: p.loadUint(16) }; p.endParse(); return v; }));
    // Everything before the write-once activity relay is immutable for the hub's lifetime.
    const fixed = beginCell().storeBits(configCell.bits.substring(0, configCell.bits.length - c.remainingBits));
    for (const ref of configCell.refs.slice(0, configCell.refs.length - c.remainingRefs)) fixed.storeRef(ref);
    const immutableConfigHash = fixed.endCell().hash().toString('hex');
    // T3HubConfig.activity is `address?`: addr_none until governance binds the relay once, then the relay.
    const activity = c.loadMaybeAddress();
    c.endParse();
    if (activity && activity.workChain !== 0) throw Error('Invalid T3 activity relay');
    if (walletCode.isExotic || recordCode?.isExotic || metadata.isExotic || amp < 100 || amp > 250 || policies.size !== 3 || [0, 1, 2].some(i => !policies.has(i)))
        throw Error('Invalid T3 config');
    const l = ordinary(ledgerCell), slots = l.loadDict(Dictionary.Keys.Uint(8), slotValue);
    // Owed books are preserved by their exact Cell commitment; settlement never treats a book entry as a transfer.
    const owedRoot = l.loadMaybeRef();
    const debtJournal = recordHub ? readDebtJournal(l, owedRoot, slots) : null;
    l.endParse();
    const e = ordinary(economyCell), backing = [e.loadCoins(), e.loadCoins(), e.loadCoins()], pendingSlice = ordinary(e.loadRef()), pending = [pendingSlice.loadUintBig(256), pendingSlice.loadUintBig(256), pendingSlice.loadUintBig(256)];
    pendingSlice.endParse();
    const supply = e.loadCoins(), feeBps = e.loadUint(16), admitted = e.loadUint(3), frozen = e.loadUint(3), withdrawalsOnly = e.loadBit(), cl = ordinary(e.loadRef()), clears = [cl.loadUintBig(64), cl.loadUintBig(64), cl.loadUintBig(64)];
    cl.endParse();
    e.endParse();
    return { treesCell, owedRoot, debtJournal, recordCodeHash: recordCode?.hash().toString('hex') ?? null, dataHash: cell.hash().toString('hex'), configHash: configCell.hash().toString('hex'), immutableConfigHash, activity: activity?.toRawString() ?? null, governance, proofCodeHash, amp, rentBits, rentCells, walletCode, walletCodeHash: walletCode.hash().toString('hex'), policies, slots, backing, pending, supply, feeBps, admitted, frozen, withdrawalsOnly, clears };
}

export function readWitnessT3Hub(data: string | Cell) {
    const { treesCell, owedRoot, ...fields } = readHubFields(data, false);
    if (!treesCell) throw Error('Missing T3 receipt trees');
    const owed = Dictionary.loadDirect(Dictionary.Keys.Uint(8), readOnly(p => p.asCell()), owedRoot);
    const t = ordinary(treesCell), trees = Array.from({ length: 4 }, () => { const v = ordinary(t.loadRef()), root = v.loadUintBig(256), initialized = v.loadBit(), lastKey = v.loadUintBig(64), lastLeaf = v.loadUintBig(256), frontier = v.loadMaybeRef(); v.endParse(); return { root, initialized, lastKey, lastLeaf, frontier }; });
    t.endParse();
    return { ...fields, owed, trees };
}
export function readWitnessT3Wallet(data: string | Cell) {
    const cell = typeof data === 'string' ? replayCell(data) : data, s = ordinary(cell), c = ordinary(s.loadRef());
    const owner = c.loadAddress().toRawString(), master = c.loadAddress().toRawString(), proofCodeHash = hash(c.loadUintBig(256));
    c.endParse();
    const balance = s.loadCoins(), nextId = s.loadUintBig(65), root = s.loadUintBig(256), j = ordinary(s.loadRef()), failureCount = j.loadUintBig(64), failureRoot = j.loadUintBig(256), failureFrontier = j.loadDict(Dictionary.Keys.Uint(8), Dictionary.Values.BigUint(256));
    j.endParse();
    const frontier = s.loadDict(Dictionary.Keys.Uint(8), Dictionary.Values.BigUint(256)), protectedCredits = s.loadUintBig(256), acceptedTransfers = s.loadUintBig(256);
    s.endParse();
    return { dataHash: cell.hash().toString('hex'), owner, master, proofCodeHash, balance, nextId, root, failureCount, failureRoot, failureFrontier, frontier, protectedCredits, acceptedTransfers };
}
export function witnessT3WalletAddress(owner: import('@ton/core').Address, master: import('@ton/core').Address, proofCodeHash: string, code: Cell, recordWallet = false) {
    const config = beginCell().storeAddress(owner).storeAddress(master).storeUint(BigInt(`0x${proofCodeHash}`), 256).endCell();
    if (recordWallet) {
        const data = beginCell().storeRef(config).storeCoins(0).storeUint(0, 65).storeUint(0, 256).storeUint(0, 256).endCell();
        return contractAddress(0, { code, data }).toRawString();
    }
    let empty = beginCell().storeUint(0, 8).endCell().hash();
    for (let i = 0; i < 64; i++)
        empty = beginCell().storeUint(4, 8).storeBuffer(empty).storeBuffer(empty).endCell().hash();
    const data = beginCell().storeRef(config).storeCoins(0).storeUint(0, 65).storeBuffer(empty).storeRef(beginCell().storeUint(0, 64).storeUint(0, 256).storeDict(null).endCell()).storeDict(null).storeUint(0, 256).storeUint(0, 256).endCell();
    return contractAddress(0, { code, data }).toRawString();
}

export function witnessT3Attempt(cell: Cell, recordWallet = false) {
    const s = slice(cell), id = s.loadUintBig(64), originLt = s.loadUintBig(64), attempt = s.loadUintBig(64);
    const sentAt = recordWallet ? s.loadUint(32) : undefined;
    const t = slice(s.loadRef());
    s.endParse();
    const owner = t.loadAddress().toRawString(), recipient = t.loadAddress().toRawString(), burn = t.loadBit(), amount = t.loadCoins(), d = slice(t.loadRef());
    t.endParse();
    const queryId = d.loadUintBig(64), response = d.loadMaybeAddress()?.toRawString() ?? null, forwardValue = d.loadCoins(), forwardPayload = d.loadRef(), customPayload = d.loadMaybeRef();
    d.endParse();
    return { cell, id, originLt, attempt, ...(sentAt === undefined ? {} : {sentAt}), owner, recipient, burn, amount, queryId, response, forwardValue, forwardPayload, customPayload };
}
const parse = <T>(message: RawMessage | undefined, op: number, read: (s: ReturnType<Cell['beginParse']>) => T): T | null => {
    try { const c = bodyCell(message); if (!c) return null; const s = slice(c); if (s.loadUint(32) !== op) return null; const result = read(s); s.endParse(); return result; }
    catch { return null; }
};
export function witnessT3Delivery(m?: RawMessage) { return parse(m, 0x5433444c, s => witnessT3Attempt(s.loadRef())); }
export function witnessT3Burn(m?: RawMessage) { return parse(m, 0x54335742, s => witnessT3Attempt(s.loadRef())); }
function payout(c: Cell) {
    const s = slice(c), owner = s.loadAddress().toRawString(), recipient = s.loadAddress().toRawString(), queryId = s.loadUintBig(64), l = slice(s.loadRef());
    s.endParse();
    const legs = Array.from({ length: 3 }, () => { const x = slice(l.loadRef()), v = { amount: x.loadCoins(), attempt: x.loadUintBig(64), sentLt: x.loadUintBig(64), status: x.loadUint(1), recipient: x.loadAddress().toRawString() }; x.endParse(); return v; });
    l.endParse();
    return { owner, recipient, queryId, legs };
}
export function t3Receipt(slot: number, cell: Cell) {
    const r = slice(cell), key = r.loadUintBig(64), s = slice(r.loadRef());
    r.endParse();
    if (slot === 3) {
        const attempt = witnessT3Attempt(s.loadRef()), p = s.loadMaybeRef();
        s.endParse();
        return { slot, key, cell, kind: 'burn' as const, attempt, payout: p ? payout(p) : null };
    }
    if (slot < 0 || slot > 2)
        throw Error('Invalid T3 receipt slot');
    const phase = s.loadUint(3), linkedSlot = s.loadUint(2), linkedKey = s.loadUintBig(64), c = slice(s.loadRef()), m = s.loadMaybeRef(), p = s.loadMaybeRef(), staged = s.loadMaybeRef();
    s.endParse();
    const credit = { certified: c.loadBit(), owner: c.loadAddress().toRawString(), queryId: c.loadUintBig(64), amount: c.loadCoins(), intent: c.loadRef(), evidence: c.loadMaybeRef() };
    c.endParse();
    let mint: null | {
        amount: bigint;
        recipient: string;
        attempt: bigint;
        sentLt: bigint;
        status: number;
    } = null;
    if (m) {
        const x = slice(m);
        mint = { amount: x.loadCoins(), recipient: x.loadAddress().toRawString(), attempt: x.loadUintBig(64), sentLt: x.loadUintBig(64), status: x.loadUint(1) };
        x.endParse();
    }
    if (phase > 4)
        throw Error('Invalid T3 receipt phase');
    return { slot, key, cell, kind: 'credit' as const, phase, linkedSlot, linkedKey, credit, mint, payout: p ? payout(p) : null, staged };
}
export function t3ReceiptLog(m?: RawMessage) { return parse(m, 0x5433484c, s => t3Receipt(s.loadUint(2), s.loadRef())); }
export async function witnessT3HubBoundary(input: ProjectionInput, node: Node, binding: LedgerT3RedemptionBinding) {
    try {
        const boundary = await currentT3Boundary(input, node, binding.hubCodeHash);
        if (!boundary || node.account !== binding.hub)
            return null;
        const before = readWitnessT3Hub(boundary.before.state.dataBoc!), after = readWitnessT3Hub(boundary.after.state.dataBoc!);
        currentT3BoundaryConfig(before, after, binding);
        for (const s of [before, after])
            if (s.walletCodeHash !== binding.walletCodeHash || s.proofCodeHash !== binding.proofCodeHash || s.governance !== binding.governance || binding.reserveRoutes.some(r => { const slot = s.slots.get(r.slot), p = s.policies.get(r.slot); return !slot || !p || slot.master !== r.root || (slot.wallet !== r.vault && !(r.slot === 2 && slot.wallet === null)) || p.scale !== r.scale || p.codeHash !== r.walletCodeHash; }))
                return null;
        return { ...boundary, beforeState: before, afterState: after };
    }
    catch {
        return null;
    }
}
/** The external log is only a candidate. Its exact leaf must be in the authenticated
 * post-transaction tree, using the rightmost frontier or an original input witness. */
export function currentT3ReceiptCommitted(receipt: ReturnType<typeof t3Receipt>, node: Node, boundary: NonNullable<Awaited<ReturnType<typeof witnessT3HubBoundary>>>) {
    try {
        const after = boundary.afterState.trees[receipt.slot], before = boundary.beforeState.trees[receipt.slot];
        if (!after.initialized || receipt.key > after.lastKey)
            return false;
        if (receipt.key === after.lastKey && after.lastLeaf === BigInt('0x' + t3Leaf(receipt.cell).toString('hex')) && after.frontier && t3PathRoot(receipt.key, receipt.cell, after.frontier, true) === after.root)
            return true;
        const input = bodyCell(node.raw.inMessage);
        if (!input)
            return false;
        const seen = new Set<string>(), queue = [input];
        for (let count = 0; queue.length && count < 1024; count++) {
            const c = queue.pop()!;
            if (c.isExotic)
                continue;
            const h = c.hash().toString('hex');
            if (seen.has(h))
                continue;
            seen.add(h);
            queue.push(...c.refs);
            if (c.bits.length === 0 && c.refs.length === 2) {
                try {
                    const old = c.refs[0], s = old.beginParse(), key = s.loadUintBig(64);
                    s.loadRef();
                    s.endParse();
                    if (key === receipt.key && t3PathRoot(key, old, c.refs[1]) === before.root && t3PathRoot(key, receipt.cell, c.refs[1]) === after.root)
                        return true;
                }
                catch { }
            }
        }
        return false;
    }
    catch {
        return false;
    }
}

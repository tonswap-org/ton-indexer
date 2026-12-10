import { readDebtJournal } from '../runtime/currentOwedState';
import { replayCell } from '../data/replayCell';
import { beginCell, Cell, Dictionary, contractAddress, type Slice } from '@ton/core';
import { validJettonWalletProfile, type JettonWalletBudget } from '../config/runtimeManifest';
const ordinary = (cell: Cell) => { if (cell.isExotic)
    throw Error('Exotic T3 state'); return cell.beginParse(); };
const hash = (n: bigint) => n.toString(16).padStart(64, '0');
export type CurrentT3Slot = {
    master: string;
    wallet: string | null;
    walletGas: number;
    walletGram: string;
    optional: boolean;
    budget: JettonWalletBudget;
};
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
/** The release hub: config (with the T3HubRecord code), jetton ledger with its debt journal, and economy. The hub
 * keeps no record of deposits, redemptions or their legs; those live in their own T3HubRecord accounts. */
export function readT3Hub(data: string | Cell) {
    const cell = typeof data === 'string' ? replayCell(data) : data, s = ordinary(cell);
    const configCell = s.loadRef(), ledgerCell = s.loadRef(), economyCell = s.loadRef();
    s.endParse();
    const c = ordinary(configCell), governance = c.loadAddress().toRawString(), proofCodeHash = hash(c.loadUintBig(256)), amp = c.loadUint(16), rentBits = c.loadUint(32), rentCells = c.loadUint(32), walletCode = c.loadRef(), recordCode = c.loadRef(), metadata = c.loadRef();
    const policies = c.loadDict(Dictionary.Keys.Uint(8), readOnly(p => { const v = { scale: p.loadUint(32), codeHash: hash(p.loadUintBig(256)), lockExit: p.loadUint(16), balanceExit: p.loadUint(16) }; p.endParse(); return v; }));
    // Everything before the write-once activity relay is immutable for the hub's lifetime.
    const fixed = beginCell().storeBits(configCell.bits.substring(0, configCell.bits.length - c.remainingBits));
    for (const ref of configCell.refs.slice(0, configCell.refs.length - c.remainingRefs)) fixed.storeRef(ref);
    const immutableConfigHash = fixed.endCell().hash().toString('hex');
    // T3HubConfig.activity is `address?`: addr_none until governance binds the relay once, then the relay.
    const activity = c.loadMaybeAddress();
    c.endParse();
    if (activity && activity.workChain !== 0) throw Error('Invalid T3 activity relay');
    if (walletCode.isExotic || recordCode.isExotic || metadata.isExotic || amp < 100 || amp > 250 || policies.size !== 3 || [0, 1, 2].some(i => !policies.has(i)))
        throw Error('Invalid T3 config');
    const l = ordinary(ledgerCell), slots = l.loadDict(Dictionary.Keys.Uint(8), slotValue);
    const debtJournal = readDebtJournal(l, l.loadMaybeRef(), slots);
    l.endParse();
    const e = ordinary(economyCell), backing = [e.loadCoins(), e.loadCoins(), e.loadCoins()], pendingSlice = ordinary(e.loadRef()), pending = [pendingSlice.loadUintBig(256), pendingSlice.loadUintBig(256), pendingSlice.loadUintBig(256)];
    pendingSlice.endParse();
    const supply = e.loadCoins(), feeBps = e.loadUint(16), admitted = e.loadUint(3), frozen = e.loadUint(3), withdrawalsOnly = e.loadBit(), cl = ordinary(e.loadRef()), clears = [cl.loadUintBig(64), cl.loadUintBig(64), cl.loadUintBig(64)];
    cl.endParse();
    e.endParse();
    return { debtJournal, recordCode, recordCodeHash: recordCode.hash().toString('hex'), dataHash: cell.hash().toString('hex'), configHash: configCell.hash().toString('hex'), immutableConfigHash, activity: activity?.toRawString() ?? null, governance, proofCodeHash, amp, rentBits, rentCells, walletCode, walletCodeHash: walletCode.hash().toString('hex'), metadata, policies, slots, backing, pending, supply, feeBps, admitted, frozen, withdrawalsOnly, clears };
}

/** Product bindings authenticate hub bytecode before reading its storage. */
export function readT3HubIdentity(data: string | Cell) {
    const fields = readT3Hub(data);
    return { governance: fields.governance, activity: fields.activity, configHash: fields.configHash,
        immutableConfigHash: fields.immutableConfigHash, proofCodeHash: fields.proofCodeHash,
        walletCodeHash: fields.walletCodeHash, recordCodeHash: fields.recordCodeHash };
}
/** T3WalletState: config, balance, the next transfer id and the two credit counters. Failed transfers live in
 * their own T3WalletRecord accounts. */
export function readCurrentT3Wallet(data: string | Cell) {
    const cell = typeof data === 'string' ? replayCell(data) : data;
    const state = ordinary(cell);
    const config = ordinary(state.loadRef());
    const owner = config.loadAddress().toRawString(), master = config.loadAddress().toRawString();
    const proofCodeHash = hash(config.loadUintBig(256));
    config.endParse();
    const balance = state.loadCoins(), nextId = state.loadUintBig(65);
    const protectedCredits = state.loadUintBig(256), acceptedTransfers = state.loadUintBig(256);
    state.endParse();
    return { dataHash: cell.hash().toString('hex'), owner, master, proofCodeHash, balance, nextId, protectedCredits, acceptedTransfers };
}
export function currentT3WalletAddress(owner: import('@ton/core').Address, master: import('@ton/core').Address, proofCodeHash: string, code: Cell) {
    const config = beginCell().storeAddress(owner).storeAddress(master).storeUint(BigInt(`0x${proofCodeHash}`), 256).endCell();
    const data = beginCell().storeRef(config).storeCoins(0).storeUint(0, 65).storeUint(0, 256).storeUint(0, 256).endCell();
    return contractAddress(0, { code, data }).toRawString();
}
/** T3HubRecordState: the recovery state of one leg (0..2 payout output, 3 mint, 4 pending credit) of deposit
 * (slot 0..2, key) or redemption (slot 3, key). */
export function readT3HubRecord(data: string | Cell) {
    const s = ordinary(typeof data === 'string' ? replayCell(data) : data);
    const v = { hub: s.loadAddress().toRawString(), slot: s.loadUint(2), key: s.loadUintBig(64), leg: s.loadUint(3), phase: s.loadUint(2),
        number: s.loadUintBig(64), sentAt: s.loadUint(32), body: s.loadMaybeRef() };
    s.endParse();
    return v;
}
export function t3HubRecordAddress(hub: import('@ton/core').Address, slot: number, key: bigint, leg: number, code: Cell) {
    const data = beginCell().storeAddress(hub).storeUint(slot, 2).storeUint(key, 64).storeUint(leg, 3).storeUint(0, 2).storeUint(0, 64).storeUint(0, 32).storeMaybeRef(null).endCell();
    return contractAddress(0, { code, data }).toRawString();
}
export function t3WalletRecordAddress(wallet: import('@ton/core').Address, id: bigint, originLt: bigint, code: Cell) {
    const data = beginCell().storeAddress(wallet).storeUint(id, 64).storeUint(0, 2).storeUint(0, 64).storeUint(originLt, 64).storeUint(0, 256).storeUint(0, 16).storeUint(0, 32).endCell();
    return contractAddress(0, { code, data }).toRawString();
}

export function readCurrentT3RecordState(data: string) {
    const s = replayCell(data).beginParse();
    const state = { wallet: s.loadAddress().toRawString(), id: s.loadUintBig(64), phase: s.loadUint(2),
        number: s.loadUintBig(64), originLt: s.loadUintBig(64), terms: s.loadUintBig(256),
        walletCells: s.loadUint(16), walletBits: s.loadUint(32) };
    s.endParse();
    return state;
}

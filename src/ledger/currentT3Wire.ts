import { beginCell, Cell } from '@ton/core';
import type { RawMessage } from '../data/dataSource';
import { bodyCell } from './wire';
export const T3_WALLET_DELIVERY = 0x5433444c, T3_WALLET_BURN = 0x54335742, T3_WALLET_MINT = 0x5433574d, T3_HUB_PAYOUT = 0x54334850;
export const T3_MINT = 0x54334d4e, T3_PAIR = 0x5433504d, T3_SWAP = 0x54335357, T3_REDEEM = 0x54335244;
const slice = (c: Cell) => {
    if (c.isExotic)
        throw Error('Exotic T3 wire');
    return c.beginParse();
};
const parse = <T>(message: RawMessage | undefined, op: number, read: (s: ReturnType<Cell['beginParse']>) => T): T | null => {
    try {
        const c = bodyCell(message);
        if (!c)
            return null;
        const s = slice(c);
        if (s.loadUint(32) !== op)
            return null;
        const result = read(s);
        s.endParse();
        return result;
    }
    catch {
        return null;
    }
};
/** WalletAttempt: id, originLt, attempt number, the time it was sent and its terms. */
export function t3Attempt(cell: Cell) {
    const s = slice(cell), id = s.loadUintBig(64), originLt = s.loadUintBig(64), attempt = s.loadUintBig(64), sentAt = s.loadUint(32);
    const t = slice(s.loadRef());
    s.endParse();
    const owner = t.loadAddress().toRawString(), recipient = t.loadAddress().toRawString(), burn = t.loadBit(), amount = t.loadCoins(), d = slice(t.loadRef());
    t.endParse();
    const queryId = d.loadUintBig(64), response = d.loadMaybeAddress()?.toRawString() ?? null, forwardValue = d.loadCoins(), forwardPayload = d.loadRef(), customPayload = d.loadMaybeRef();
    d.endParse();
    return { cell, id, originLt, attempt, sentAt, owner, recipient, burn, amount, queryId, response, forwardValue, forwardPayload, customPayload };
}
/** Transfer retries may redirect only the recipient; burn terms cannot change. */
type T3Request = Pick<ReturnType<typeof t3Attempt>, 'cell' | 'id' | 'originLt' | 'owner' | 'recipient' | 'burn' | 'amount'>;
export function t3SameRequest(a: T3Request, b: T3Request) {
    return a.id === b.id && a.originLt === b.originLt && a.owner === b.owner && a.burn === b.burn && a.amount === b.amount && (!a.burn || a.recipient === b.recipient) && a.cell.refs[0].refs[0].equals(b.cell.refs[0].refs[0]);
}
export function t3Delivery(m?: RawMessage) { return parse(m, T3_WALLET_DELIVERY, s => t3Attempt(s.loadRef())); }
export function t3Burn(m?: RawMessage) { return parse(m, T3_WALLET_BURN, s => t3Attempt(s.loadRef())); }
/** T3HubIdentity: one attempt of a leg of deposit (domain 0, slot 0..2) or redemption (domain 1, slot 3) key. */
export function t3Identity(c: Cell) { const s = slice(c), v = { domain: s.loadUint(2), slot: s.loadUint(2), key: s.loadUintBig(64), output: s.loadUint(2), attempt: s.loadUintBig(64), sentAt: s.loadUint(32) }; s.endParse(); return v; }
export function t3Mint(m?: RawMessage) { return parse(m, T3_WALLET_MINT, s => { const queryId = s.loadUintBig(64), amount = s.loadCoins(), identity = t3Identity(s.loadRef()), response = s.loadMaybeAddress()?.toRawString() ?? null; return { queryId, amount, identity, response }; }); }
export function t3PayoutIdentity(c: Cell) {
    try {
        const s = slice(c);
        if (s.loadUint(32) !== T3_HUB_PAYOUT)
            return null;
        const v = t3Identity(s.loadRef());
        s.endParse();
        return v;
    }
    catch {
        return null;
    }
}
export function t3Intent(c: Cell) {
    try {
        const s = slice(c), op = s.loadUint(32);
        if (![T3_MINT, T3_PAIR, T3_SWAP, T3_REDEEM].includes(op))
            return null;
        const single = op === T3_REDEEM ? s.loadBit() : false, output = op === T3_REDEEM || op === T3_SWAP ? s.loadUint(2) : 0, minOut = s.loadCoins(), recipient = s.loadAddress().toRawString();
        s.endParse();
        if (output > 2)
            return null;
        return { op, single, output, minOut, recipient };
    }
    catch {
        return null;
    }
}
/** Release T3 vocabulary: wallet, hub and record messages, intents and certificates. */
export const T3_WALLET_DISPATCH = 0x54335750, T3_WALLET_RESTORE = 0x54335753, T3_RECORD_FAIL = 0x54335846, T3_RECORD_RETRY = 0x54335852, T3_RECORD_CANCEL = 0x54335843;
export const T3_HUB_EXECUTE = 0x54334845, T3_HUB_DISPATCH = 0x54334844, T3_HUB_RECORD_OPEN = 0x5433594f, T3_HUB_RECORD_ACCEPT = 0x54335941, T3_HUB_RECORD_REFUND = 0x54335944,
    T3_HUB_RECORD_RETRY = 0x54335952, T3_HUB_RECORD_PAIR = 0x54335950, T3_HUB_RECORD_STAGE = 0x54335953, T3_HUB_RECORD_RETURN = 0x54335954, T3_HUB_RECORD_FAIL = 0x54335946;
export const T3_PROOF_STEP = 0x54335046, T3_FAILURE_CERTIFICATE = 0x54334643, T3_ROUTED_FAILURE_CERTIFICATE = 0x54335246, T3_CREDIT_CERTIFICATE = 0x54334343, T3_NOTIFICATION_CERTIFICATE = 0x54334e43;
export const CURRENT_T3_OPS = new Set([T3_WALLET_DELIVERY, T3_WALLET_BURN, T3_WALLET_MINT, T3_HUB_PAYOUT, T3_MINT, T3_PAIR, T3_SWAP, T3_REDEEM,
    T3_WALLET_DISPATCH, T3_WALLET_RESTORE, T3_RECORD_FAIL, T3_RECORD_RETRY, T3_RECORD_CANCEL, T3_HUB_EXECUTE, T3_HUB_DISPATCH, T3_HUB_RECORD_OPEN,
    T3_HUB_RECORD_ACCEPT, T3_HUB_RECORD_REFUND, T3_HUB_RECORD_RETRY, T3_HUB_RECORD_PAIR, T3_HUB_RECORD_STAGE, T3_HUB_RECORD_RETURN, T3_HUB_RECORD_FAIL,
    T3_PROOF_STEP, T3_FAILURE_CERTIFICATE, T3_ROUTED_FAILURE_CERTIFICATE, T3_CREDIT_CERTIFICATE, T3_NOTIFICATION_CERTIFICATE]);
/**
 * The hub's opening of a deposit's pending credit in its record (t3_hub_record_open_body): op, slot, key, whether this
 * send counted the deposit (false for a reopening after a certified failure of an earlier send, T3FC kind 2), its send
 * time, and the credit. Exactly 131 bits and one reference.
 */
export function t3RecordOpening(c: Cell) {
    if (c.isExotic || c.bits.length !== 131 || c.refs.length !== 1)
        return null;
    const s = c.beginParse();
    if (s.loadUint(32) !== T3_HUB_RECORD_OPEN)
        return null;
    const slot = s.loadUint(2), key = s.loadUintBig(64), counted = s.loadBit(), sentAt = s.loadUint(32), credit = s.loadRef();
    s.endParse();
    return slot < 3 ? { slot, key, counted, sentAt, credit } : null;
}
export const t3Leaf = (c: Cell) => beginCell().storeUint(3, 8).storeRef(c).endCell().hash();
const pair = (a: Buffer, b: Buffer) => beginCell().storeUint(4, 8).storeBuffer(a).storeBuffer(b).endCell().hash();
export function t3PathRoot(key: bigint, record: Cell, path: Cell, packed = false) {
    let h = t3Leaf(record), s = slice(path);
    for (let i = 0; i < 64; i++) {
        if (packed && s.remainingBits === 0) {
            s = slice(s.loadRef());
        }
        const sibling = s.loadBuffer(32);
        h = ((key >> BigInt(i)) & 1n) === 0n ? pair(h, sibling) : pair(sibling, h);
        if (!packed) {
            const tail = s.loadMaybeRef();
            s.endParse();
            if ((tail === null) !== (i === 63))
                throw Error('Invalid T3 path');
            if (tail)
                s = slice(tail);
        }
    }
    s.endParse();
    return BigInt('0x' + h.toString('hex'));
}

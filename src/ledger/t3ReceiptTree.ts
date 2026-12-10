import { beginCell, type Cell } from '@ton/core';
import { ReplayNodes, ReplayPage } from '../runtime/replayPage';

const pair = (a: Buffer, b: Buffer) => beginCell().storeUint(4, 8).storeBuffer(a).storeBuffer(b).endCell().hash();
const zero = [beginCell().storeUint(0, 8).endCell().hash()];
for (let i = 0; i < 64; i++) zero.push(pair(zero[i], zero[i]));

/** The receipt tree of contracts/t3/receipt_tree.tolk, kept by holder recoveries and the testnet faucet: a sparse
 * 64-level binary tree keyed by the receiving transaction's logical time. A leaf hashes tag 3 and the receipt cell,
 * a parent tag 4 and its two children, and an absent subtree is the empty hash of its level. */
export class T3ReceiptTree {
    static readonly emptyRoot = BigInt('0x' + zero[64].toString('hex'));
    readonly storage: ReplayNodes;
    constructor(page = new ReplayPage(), prefix = 'tree') { this.storage = new ReplayNodes(page, prefix); }
    get nodes() { return this.storage.page.local(this.storage.prefix + '/').length; }
    set(key: bigint, record: Cell) {
        if (key < 0n || key >= 1n << 64n)
            throw Error('invalid_receipt_key');
        this.storage.set(0, key, beginCell().storeUint(3, 8).storeRef(record).endCell().hash());
        for (let i = 0; i < 64; i++) {
            const parent = key >> 1n;
            this.storage.set(i + 1, parent, pair(this.storage.get(i, parent << 1n) ?? zero[i], this.storage.get(i, (parent << 1n) | 1n) ?? zero[i]));
            key = parent;
        }
    }
    get root() { return BigInt('0x' + (this.storage.get(64, 0n) ?? zero[64]).toString('hex')); }
    /** The 64 siblings from the leaf up, as the contract's proof chain (one hash per cell, the next level in its ref). */
    proof(key: bigint) {
        const siblings: Buffer[] = [];
        for (let i = 0; i < 64; i++) {
            siblings.push(this.storage.get(i, key ^ 1n) ?? zero[i]);
            key >>= 1n;
        }
        let proof: Cell | null = null;
        for (let i = 63; i >= 0; i--)
            proof = beginCell().storeBuffer(siblings[i]).storeMaybeRef(proof).endCell();
        return proof!;
    }
}

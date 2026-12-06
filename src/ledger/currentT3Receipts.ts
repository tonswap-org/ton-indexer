import { Address, beginCell, Cell, storeStateInit } from '@ton/core';
import { bodyCell } from './wire';
import type { RawTransaction } from '../data/dataSource';
import type { LedgerStateSnapshot } from './archive';
import type { LedgerT3RedemptionBinding } from './bindings';
import type { Node, ProjectionInput } from './project';
import { canonicalLedgerHash } from './normalize';
import { readCurrentT3Hub, readCurrentT3Wallet, currentT3WalletAddress } from './currentT3State';
import { authenticT3Node, currentT3HistoricalConfig, currentT3HubBoundary, currentT3ReceiptCommitted, currentT3OriginalBoundary } from './currentT3Proof';
import { t3ReceiptLog, t3Receipt, t3Attempt, t3Delivery, t3Burn, t3PathRoot, t3SameRequest } from './currentT3Wire';
async function cooperate(index: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (index % 16 === 0)
        await new Promise<void>(resolve => setImmediate(resolve));
    signal?.throwIfAborted();
}
function validSnapshot(snapshot: LedgerStateSnapshot | null, headSeqno: number, codeHash: string, previousSeqno = 0): snapshot is LedgerStateSnapshot {
    if (!snapshot || !Number.isSafeInteger(snapshot.seqno) || snapshot.seqno < previousSeqno || !Number.isSafeInteger(headSeqno) || snapshot.seqno > headSeqno || headSeqno < 0 || snapshot.state.accountState !== 'active' || !snapshot.state.codeBoc || !snapshot.state.dataBoc)
        return false;
    const code = Cell.fromBase64(snapshot.state.codeBoc);
    return !code.isExotic && code.hash().toString('hex') === codeHash;
}
/** Estimated heap bytes a kept replay holds for one sparse-tree node, and for one record with the entries that index
 * it (its cell, owner and emitter), measured by `account-replay-scale-bench`. */
export const REPLAY_MEMORY = Object.freeze({ node: 170, record: 7569 });
export const replayBytes = (nodes: number, records: number) => nodes * REPLAY_MEMORY.node + records * REPLAY_MEMORY.record;
export class SparseT3Tree {
    private levels = Array.from({ length: 65 }, () => new Map<bigint, Buffer>());
    /** Stored nodes, leaves included. */
    get nodes() { return this.levels.reduce((n, level) => n + level.size, 0); }
    private zero: Buffer[] = [beginCell().storeUint(0, 8).endCell().hash()];
    constructor(private domain = 3) {
        for (let i = 0; i < 64; i++)
            this.zero.push(this.pair(this.zero[i], this.zero[i]));
    }
    private pair(a: Buffer, b: Buffer) { return beginCell().storeUint(this.domain + 1, 8).storeBuffer(a).storeBuffer(b).endCell().hash(); }
    set(key: bigint, record: Cell) {
        if (key < 0n || key >= 1n << 64n)
            throw Error('invalid_receipt_key');
        this.levels[0].set(key, beginCell().storeUint(this.domain, 8).storeRef(record).endCell().hash());
        for (let i = 0; i < 64; i++) {
            const parent = key >> 1n;
            this.levels[i + 1].set(parent, this.pair(this.levels[i].get(parent << 1n) ?? this.zero[i], this.levels[i].get((parent << 1n) | 1n) ?? this.zero[i]));
            key = parent;
        }
    }
    get root() { return BigInt('0x' + (this.levels[64].get(0n) ?? this.zero[64]).toString('hex')); }
    proof(key: bigint) {
        const siblings: Buffer[] = [];
        for (let i = 0; i < 64; i++) {
            siblings.push(this.levels[i].get(key ^ 1n) ?? this.zero[i]);
            key >>= 1n;
        }
        let proof: Cell | null = null;
        for (let i = 63; i >= 0; i--)
            proof = beginCell().storeBuffer(siblings[i]).storeMaybeRef(proof).endCell();
        return proof!;
    }
}
export function currentT3ReceiptWitness(records: ReadonlyMap<bigint, Cell>, key: bigint) {
    const tree = new SparseT3Tree();
    for (const [k, c] of records)
        tree.set(k, c);
    return { root: tree.root, proof: tree.proof(key) };
}
export type CurrentT3ReceiptCandidate = {
    slot: number;
    key: string;
    recordBoc: string;
    recordHash: string;
    witnessBoc: string;
    owner: string;
    kind: 'credit' | 'burn';
    phase: number | null;
};
type StateAt = ProjectionInput['stateAt'];
/** A transaction or state hash as 64 hex digits, from either encoding. */
const hexHash = (value: string) => Buffer.from(canonicalLedgerHash(value), 'base64').toString('hex');
/** The hub's receipt trees replayed forward from its first transaction, with every original state boundary,
 * config and receipt commitment checked at each step exactly as a full replay checks them. A replay resumes:
 * `extend` takes the hub transactions that follow the last one it replayed, so an index keeps one per hub and
 * a request replays only the hub's transactions since the previous request. A step either completes or
 * throws, and the signal is checked only between steps: after an abort the replay is still consistent at
 * `last`; after any other error it must be discarded. These are current membership witnesses, never balance
 * or payment evidence. */
export class CurrentT3ReceiptReplay {
    private lastTx: { lt: string; hash: string } | null = null;
    private previousSeqno = 0;
    private dataHash: string | null = null;
    private bound = false;
    private steps = 0;
    private readonly records = Array.from({ length: 4 }, () => new Map<bigint, Cell>());
    private readonly trees = Array.from({ length: 4 }, () => new SparseT3Tree());
    private readonly owners = new Map<string, Set<bigint>>();
    private readonly emitters = new Map<string, Array<{ lt: string; hash: string }>>();
    constructor(readonly binding: LedgerT3RedemptionBinding) { }
    /** The last hub transaction replayed, hash in hex, or null before the first. */
    get last() { return this.lastTx; }
    get transactions() { return this.steps; }
    get bytes() { return replayBytes(this.trees.reduce((n, tree) => n + tree.nodes, 0), this.records.reduce((n, records) => n + records.size, 0)); }
    async extend(transactions: readonly RawTransaction[], stateAt: StateAt, headSeqno: number, signal?: AbortSignal) {
        const { binding } = this;
        for (const raw of transactions) {
            await cooperate(this.steps, signal);
            const n = { account: binding.hub, raw, id: `${binding.hub}:${raw.lt}:${raw.hash}` }, previous = this.lastTx;
            if (!authenticT3Node(n))
                throw Error('transaction_evidence_mismatch');
            if (!raw.prevTransactionHash)
                throw Error('history_gap');
            if (previous ? raw.prevTransactionLt !== previous.lt || hexHash(raw.prevTransactionHash) !== previous.hash
                : raw.prevTransactionLt !== '0' || BigInt('0x' + hexHash(raw.prevTransactionHash)) !== 0n)
                throw Error(previous ? 'history_gap' : 'history_start_missing');
            const after = await stateAt(binding.hub, raw.lt, raw.hash);
            if (!validSnapshot(after, headSeqno, binding.hubCodeHash, this.previousSeqno) || after.state.lastTxLt !== raw.lt || !after.state.lastTxHash || hexHash(after.state.lastTxHash) !== hexHash(raw.hash))
                throw Error('historical_code_unavailable');
            const before = await stateAt(binding.hub, raw.prevTransactionLt!, raw.prevTransactionHash, raw);
            if (!before)
                throw Error('original_state_boundary_unavailable');
            currentT3OriginalBoundary(n, before, after);
            const state = readCurrentT3Hub(after.state.dataBoc!), bound = currentT3HistoricalConfig(state, binding, binding.configHash, this.bound);
            const logs = raw.outMessages.map(t3ReceiptLog).filter((r): r is NonNullable<typeof r> => !!r);
            if (logs.length) {
                const boundary = await currentT3HubBoundary({ stateAt } as ProjectionInput, n, binding);
                if (!boundary)
                    throw Error('receipt_state_boundary_unavailable');
                for (const r of logs) {
                    if (!currentT3ReceiptCommitted(r, n, boundary))
                        throw Error('receipt_commitment_mismatch');
                    this.records[r.slot].set(r.key, r.cell);
                    this.trees[r.slot].set(r.key, r.cell);
                    const receipt = t3Receipt(r.slot, r.cell), owner = `${r.slot}:${receipt.kind === 'credit' ? receipt.credit.owner : receipt.attempt.owner}`;
                    this.owners.set(owner, (this.owners.get(owner) ?? new Set()).add(r.key));
                    const id = `${r.slot}:${r.key}`;
                    this.emitters.set(id, [...(this.emitters.get(id) ?? []), { lt: raw.lt, hash: hexHash(raw.hash) }]);
                }
            }
            for (let slot = 0; slot < 4; slot++)
                if (this.trees[slot].root !== state.trees[slot].root)
                    throw Error('receipt_history_incomplete');
            this.previousSeqno = after.seqno;
            this.dataHash = state.dataHash;
            this.bound = bound;
            this.lastTx = { lt: raw.lt, hash: hexHash(raw.hash) };
            this.steps++;
        }
    }
    /** Requires the replay to end at the hub's current state, whose trees the witnesses then prove against. */
    settle(current: LedgerStateSnapshot) {
        const { binding } = this, last = this.lastTx;
        if (!last || current.state.lastTxLt !== last.lt || !current.state.lastTxHash || hexHash(current.state.lastTxHash) !== last.hash)
            throw Error('history_not_at_boundary');
        if (!validSnapshot(current, current.seqno, binding.hubCodeHash))
            throw Error('current_hub_identity_unavailable');
        const hub = readCurrentT3Hub(current.state.dataBoc!);
        if (hub.configHash !== binding.configHash)
            throw Error('current_config_mismatch');
        if (this.dataHash !== hub.dataHash)
            throw Error('current_hub_state_mismatch');
        return hub;
    }
    /** Receipts in `slot`, only those of `owner` that `accept` takes when they are given, each with its witness
     * against the replayed tree. */
    candidates(slot: number, owner?: string, accept: (record: Cell) => boolean = () => true): CurrentT3ReceiptCandidate[] {
        const keys = owner === undefined ? [...this.records[slot].keys()] : [...(this.owners.get(`${slot}:${owner}`) ?? [])];
        return keys.filter(key => accept(this.records[slot].get(key)!)).map(key => {
            const record = this.records[slot].get(key)!, r = t3Receipt(slot, record), proof = this.trees[slot].proof(key);
            return { slot, key: String(key), recordBoc: record.toBoc().toString('base64'), recordHash: record.hash().toString('hex'), witnessBoc: beginCell().storeRef(record).storeRef(proof).endCell().toBoc().toString('base64'), owner: r.kind === 'credit' ? r.credit.owner : r.attempt.owner, kind: r.kind, phase: r.kind === 'credit' ? r.phase : null };
        });
    }
    /** The hub transactions that emitted a log for this receipt, oldest first, hashes in hex. */
    emitted(slot: number, key: bigint) { return [...(this.emitters.get(`${slot}:${key}`) ?? [])]; }
}
export type CurrentT3WalletClaim = {
    id: string;
    recordBoc: string;
    recordHash: string;
    proofBoc: string;
    failed: boolean;
    cancelled: boolean;
    attempt: string;
    originLt: string;
    owner: string;
    recipient: string;
    queryId: string;
    amountRaw: string;
    burn: boolean;
};
export type CurrentT3WalletClaimsResult = {
    status: 'ok';
    wallet: string;
    owner: string;
    root: string;
    count: string;
    records: CurrentT3WalletClaim[];
    failureRoot: string;
    failureCount: string;
    failures: Array<{
        index: string;
        evidenceBoc: string;
        proofBoc: string;
        attemptHash: string;
    }>;
} | {
    status: 'unavailable';
    reason: string;
};
type WalletBinding = Pick<LedgerT3RedemptionBinding, 'hub' | 'walletCodeHash' | 'proofCodeHash'>;
const walletRecord = (cell: Cell) => {
    if (cell.isExotic)
        throw Error('exotic_wallet_record');
    const s = cell.beginParse(), failed = s.loadBit(), cancelled = s.loadBit(), attempt = t3Attempt(s.loadRef());
    s.endParse();
    return { failed, cancelled, attempt };
};
/** One T3 wallet's record tree and failure journal replayed forward from its first transaction, every original
 * boundary, frozen interval and tree commitment checked at each step. It resumes like `CurrentT3ReceiptReplay`:
 * `extend` takes the transactions after `last`; after an abort it is consistent at `last`, after any other error
 * it must be discarded. */
export class CurrentT3WalletReplay {
    private lastTx: { lt: string; hash: string } | null = null;
    private steps = 0;
    private readonly records = new Map<bigint, Cell>();
    private readonly tree = new SparseT3Tree();
    private readonly failureTree = new SparseT3Tree(1);
    private readonly failures: Cell[] = [];
    private readonly journaled = new Set<string>();
    private previousRoot: bigint;
    private previousSeqno = 0;
    private current: ReturnType<typeof readCurrentT3Wallet> | null = null;
    private previousShard: Cell | null = null;
    private lastActiveInit: Cell | null = null;
    private lastOriginalActive = false;
    constructor(readonly binding: WalletBinding, readonly wallet: string, readonly owner: string) { this.previousRoot = this.tree.root; }
    get last() { return this.lastTx; }
    get transactions() { return this.steps; }
    get bytes() { return replayBytes(this.tree.nodes + this.failureTree.nodes, this.records.size + this.failures.length); }
    private put(attempt: ReturnType<typeof t3Attempt>, failed = false, cancelled = false) {
        const cell = beginCell().storeBit(failed).storeBit(cancelled).storeRef(attempt.cell).endCell();
        this.records.set(attempt.id, cell);
        this.tree.set(attempt.id, cell);
    }
    async extend(transactions: readonly RawTransaction[], stateAt: StateAt, headSeqno: number, signal?: AbortSignal) {
        const { binding, wallet, owner } = this;
        for (const raw of transactions) {
            await cooperate(this.steps, signal);
            const node: Node = { account: wallet, raw, id: `${wallet}:${raw.lt}:${raw.hash}` }, previous = this.lastTx;
            if (!authenticT3Node(node))
                throw Error('transaction_evidence_mismatch');
            if (!raw.prevTransactionHash)
                throw Error('history_gap');
            if (previous ? raw.prevTransactionLt !== previous.lt || hexHash(raw.prevTransactionHash) !== previous.hash
                : raw.prevTransactionLt !== '0' || BigInt('0x' + hexHash(raw.prevTransactionHash)) !== 0n)
                throw Error(previous ? 'history_gap' : 'history_start_missing');
            const after = await stateAt(wallet, raw.lt, raw.hash);
            const frozen = after?.state.accountState === 'frozen' && !after.state.codeBoc && !after.state.dataBoc;
            if (!after || !Number.isSafeInteger(after.seqno) || after.seqno < this.previousSeqno || after.seqno > headSeqno
                || (!frozen && !validSnapshot(after, headSeqno, binding.walletCodeHash, this.previousSeqno))
                || after.state.lastTxLt !== raw.lt || !after.state.lastTxHash || hexHash(after.state.lastTxHash) !== hexHash(raw.hash))
                throw Error('wallet_state_unavailable');
            const before = await stateAt(wallet, raw.prevTransactionLt!, raw.prevTransactionHash, raw);
            if (!before)
                throw Error('original_state_boundary_unavailable');
            const physical = currentT3OriginalBoundary(node, before, after);
            if (this.previousShard && !this.previousShard.equals(Cell.fromBase64(before.state.shardAccountBoc!)))
                throw Error('wallet_original_state_gap');
            this.previousShard = Cell.fromBase64(after.state.shardAccountBoc!);
            this.previousSeqno = after.seqno;
            this.lastTx = { lt: raw.lt, hash: hexHash(raw.hash) };
            this.steps++;
            const priorStorage = physical.before.account?.storage.state, storage = physical.after.account?.storage.state;
            this.lastOriginalActive = storage?.type === 'active';
            if (priorStorage?.type === 'frozen') {
                if (!this.lastActiveInit || BigInt('0x' + this.lastActiveInit.hash().toString('hex')) !== priorStorage.stateHash)
                    throw Error('frozen_wallet_commitment_mismatch');
                if (storage?.type === 'active') {
                    const init = physical.tx.inMessage?.init;
                    if (!init || !beginCell().store(storeStateInit(init)).endCell().equals(this.lastActiveInit))
                        throw Error('frozen_wallet_thaw_mismatch');
                }
            }
            if (storage?.type === 'frozen') {
                // No frozen row is omitted. Its original state commitment must
                // preserve the last authenticated code/data, and no VM action
                // may have changed either sparse tree while execution skipped.
                if (!this.lastActiveInit || BigInt('0x' + this.lastActiveInit.hash().toString('hex')) !== storage.stateHash
                    || physical.succeeded || physical.tx.description.type !== 'generic' || physical.tx.description.computePhase.type !== 'skipped')
                    throw Error('frozen_wallet_commitment_mismatch');
                continue;
            }
            if (storage?.type !== 'active') throw Error('wallet_state_unavailable');
            this.lastActiveInit = beginCell().store(storeStateInit(storage.state)).endCell();
            const code = Cell.fromBase64(after.state.codeBoc!);
            if (code.isExotic || code.hash().toString('hex') !== binding.walletCodeHash || currentT3WalletAddress(Address.parse(owner), Address.parse(binding.hub), binding.proofCodeHash, code) !== wallet)
                throw Error('wallet_code_or_address_mismatch');
            const current = this.current = readCurrentT3Wallet(after.state.dataBoc!);
            if (current.owner !== owner || current.master !== binding.hub || current.proofCodeHash !== binding.proofCodeHash)
                throw Error('wallet_config_mismatch');
            if (raw.success) {
                if (raw.inMessage?.bounced) {
                    const body = bodyCell(raw.inMessage);
                    if (body && !body.isExotic && [73, 137].includes(body.bits.length) && body.refs.length === 2) {
                        const s = body.beginParse();
                        if (s.loadUint(32) === 0xfffffffe) {
                            const original = s.loadRef(), info = s.loadRef().beginParse();
                            info.loadCoins();
                            if (info.loadBit())
                                info.loadRef();
                            info.loadUintBig(64);
                            info.loadUint(32);
                            info.endParse();
                            s.loadUint(8);
                            s.loadInt(32);
                            if (s.loadBit()) {
                                s.loadUint(32);
                                s.loadUint(32);
                            }
                            s.endParse();
                            const a = original.beginParse(), op = a.loadUint(32);
                            if ([0x5433444c, 0x54335742].includes(op)) {
                                const attempt = t3Attempt(a.loadRef());
                                a.endParse();
                                const evidence = beginCell().storeAddress(Address.parse(wallet)).storeRef(attempt.cell).endCell();
                                this.failureTree.set(BigInt(this.failures.length), evidence);
                                this.failures.push(evidence);
                                this.journaled.add(attempt.cell.hash().toString('hex'));
                            }
                        }
                    }
                }
                else {
                    const body = bodyCell(raw.inMessage), s = body && !body.isExotic ? body.beginParse() : null, op = s && s.remainingBits >= 32 ? s.loadUint(32) : null;
                    if (op !== null && [0x5433574b, 0x54335759, 0x54335758, 0x54334643].includes(op)) {
                        let payload = s!;
                        if (op === 0x54334643) {
                            payload.loadRef();
                            const p = payload.loadRef();
                            payload.loadRef();
                            payload.endParse();
                            payload = p.beginParse();
                        }
                        const priorCell = payload.loadRef(), proof = payload.loadRef(), prior = walletRecord(priorCell);
                        if (!this.records.get(prior.attempt.id)?.equals(priorCell) || t3PathRoot(prior.attempt.id, priorCell, proof) !== this.previousRoot)
                            throw Error('wallet_record_history_mismatch');
                        if (op === 0x54335758)
                            this.put(prior.attempt, false, true);
                        else if (op !== 0x54335759)
                            this.put(prior.attempt, true, false);
                    }
                    for (const outgoing of raw.outMessages) {
                        const attempt = t3Delivery(outgoing) ?? t3Burn(outgoing);
                        if (!attempt)
                            continue;
                        if (attempt.owner !== owner || attempt.amount <= 0n)
                            throw Error('wallet_attempt_mismatch');
                        if (attempt.attempt === 0n && (attempt.id !== BigInt(this.records.size) || attempt.originLt !== BigInt(raw.lt)))
                            throw Error('wallet_append_history_mismatch');
                        if (attempt.attempt > 0n) {
                            const old = this.records.get(attempt.id);
                            const prior = old ? walletRecord(old).attempt : null;
                            if (!prior || prior.attempt + 1n !== attempt.attempt || !t3SameRequest(prior, attempt))
                                throw Error('wallet_retry_history_mismatch');
                        }
                        this.put(attempt);
                    }
                }
            }
            if (current.nextId !== BigInt(this.records.size) || current.root !== this.tree.root || current.failureCount !== BigInt(this.failures.length) || current.failureRoot !== (this.failures.length ? this.failureTree.root : 0n))
                throw Error('wallet_history_commitment_mismatch');
            this.previousRoot = this.tree.root;
        }
    }
    /** Requires the replay to end at the wallet's current state, whose trees the witnesses then prove against. */
    settle(currentState: LedgerStateSnapshot) {
        const last = this.lastTx;
        if (!last || currentState.state.lastTxLt !== last.lt || !currentState.state.lastTxHash || hexHash(currentState.state.lastTxHash) !== last.hash)
            throw Error('history_not_at_boundary');
        if (!validSnapshot(currentState, currentState.seqno, this.binding.walletCodeHash))
            throw Error('current_wallet_identity_unavailable');
        if (!this.current || !this.lastOriginalActive || !currentState.state.shardAccountBoc
            || !this.previousShard?.equals(Cell.fromBase64(currentState.state.shardAccountBoc))
            || !currentState.state.dataBoc || readCurrentT3Wallet(currentState.state.dataBoc).dataHash !== this.current.dataHash)
            throw Error('current_wallet_state_mismatch');
    }
    /** The trees at the settled state with the records `accept` takes, each with its witness, and the journaled
     * failures of those records. `journaled` says whether the record's attempt is in the failure journal. */
    claims(accept: (claim: Omit<CurrentT3WalletClaim, 'proofBoc'>, journaled: boolean) => boolean): Extract<CurrentT3WalletClaimsResult, { status: 'ok' }> {
        const current = this.current;
        if (!current)
            throw Error('current_wallet_state_mismatch');
        const records: CurrentT3WalletClaim[] = [], hashes = new Set<string>();
        for (const [id, cell] of this.records) {
            const r = walletRecord(cell), a = r.attempt, attemptHash = a.cell.hash().toString('hex');
            const claim = { id: String(id), recordBoc: cell.toBoc().toString('base64'), recordHash: cell.hash().toString('hex'), failed: r.failed, cancelled: r.cancelled, attempt: String(a.attempt), originLt: String(a.originLt), owner: a.owner, recipient: a.recipient, queryId: String(a.queryId), amountRaw: String(a.amount), burn: a.burn };
            if (!accept(claim, this.journaled.has(attemptHash)))
                continue;
            records.push({ ...claim, proofBoc: this.tree.proof(id).toBoc().toString('base64') });
            hashes.add(attemptHash);
        }
        const failures = this.journal(hash => hashes.has(hash));
        return { status: 'ok', wallet: this.wallet, owner: this.owner, root: this.tree.root.toString(16).padStart(64, '0'), count: String(this.records.size), records, failureRoot: current.failureRoot.toString(16).padStart(64, '0'), failureCount: String(this.failures.length), failures };
    }
    /** Journaled failures whose attempt hash `accept` takes, each with its witness. */
    journal(accept: (attemptHash: string) => boolean = () => true) {
        return this.failures.flatMap((cell, index) => accept(cell.refs[0].hash().toString('hex'))
            ? [{ index: String(index), evidenceBoc: cell.toBoc().toString('base64'), proofBoc: this.failureTree.proof(BigInt(index)).toBoc().toString('base64'), attemptHash: cell.refs[0].hash().toString('hex') }] : []);
    }
}
/** A wallet's claims from its complete history, for wallets whose history is the operation's own (an order's child
 * wallet, the owner's T3 wallet): every record with its witness, and every journaled failure. */
export async function reconstructCurrentT3WalletClaims(input: {
    binding: WalletBinding;
    wallet: string;
    owner: string;
    transactions: readonly RawTransaction[];
    currentState: LedgerStateSnapshot;
    stateAt: ProjectionInput['stateAt'];
    maxTransactions?: number;
    signal?: AbortSignal;
}): Promise<CurrentT3WalletClaimsResult> {
    try {
        input.signal?.throwIfAborted();
        const transactions = [...input.transactions].sort((a, b) => BigInt(a.lt) < BigInt(b.lt) ? -1 : 1), limit = input.maxTransactions ?? 100000;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100000 || !transactions.length || transactions.length > limit)
            throw Error('history_unavailable_or_limit');
        const replay = new CurrentT3WalletReplay(input.binding, input.wallet, input.owner);
        await replay.extend(transactions, input.stateAt, input.currentState.seqno, input.signal);
        replay.settle(input.currentState);
        // Every record, and every journaled failure, including those of records retried since.
        return { ...replay.claims(() => true), failures: replay.journal() };
    }
    catch (error) {
        input.signal?.throwIfAborted();
        return { status: 'unavailable', reason: error instanceof Error ? error.message : 'wallet_history_unavailable' };
    }
}

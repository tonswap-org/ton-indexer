import { ReplayPage, ReplayNodes, replayId, readReplayJson, replayJson, type ReplayMetadata } from '../runtime/replayPage';
import { replayCell } from '../data/replayCell';
import { Address, beginCell, Cell, storeStateInit } from '@ton/core';
import { bodyCell } from './wire';
import type { RawTransaction } from '../data/dataSource';
import type { LedgerStateSnapshot } from './archive';
import type { LedgerT3RedemptionBinding } from './bindings';
import type { Node, ProjectionInput } from './project';
import { canonicalLedgerHash } from './normalize';
import { authenticT3Node, currentT3HistoricalConfig, currentT3OriginalBoundary } from './currentT3Proof';
import { t3PathRoot, t3SameRequest } from './currentT3Wire';
import { readWitnessT3Hub as readCurrentT3Hub, readWitnessT3Wallet as readCurrentT3Wallet, witnessT3WalletAddress as currentT3WalletAddress, t3ReceiptLog, t3Receipt, witnessT3Attempt as t3Attempt, witnessT3Delivery as t3Delivery, witnessT3Burn as t3Burn, witnessT3HubBoundary as currentT3HubBoundary, currentT3ReceiptCommitted } from './witnessT3';
async function cooperate(index: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (index % 16 === 0)
        await new Promise<void>(resolve => setImmediate(resolve));
    signal?.throwIfAborted();
}
function validSnapshot(snapshot: LedgerStateSnapshot | null, headSeqno: number, codeHash: string, previousSeqno = 0): snapshot is LedgerStateSnapshot {
    if (!snapshot || !Number.isSafeInteger(snapshot.seqno) || snapshot.seqno < previousSeqno || !Number.isSafeInteger(headSeqno) || snapshot.seqno > headSeqno || headSeqno < 0 || snapshot.state.accountState !== 'active' || !snapshot.state.codeBoc || !snapshot.state.dataBoc)
        return false;
    const code = replayCell(snapshot.state.codeBoc);
    return !code.isExotic && code.hash().toString('hex') === codeHash;
}
export class SparseT3Tree {
    readonly storage: ReplayNodes;
    private static readonly empty = new Map<number, Buffer[]>();
    private readonly zero: Buffer[];
    constructor(private domain = 3, page = new ReplayPage(), prefix = 'tree') {
        this.storage = new ReplayNodes(page, prefix);
        const cached = SparseT3Tree.empty.get(domain);
        if (cached) { this.zero = cached; return; }
        this.zero = [beginCell().storeUint(0, 8).endCell().hash()];
        for (let i = 0; i < 64; i++) this.zero.push(this.pair(this.zero[i], this.zero[i]));
        SparseT3Tree.empty.set(domain, this.zero);
    }
    get nodes() { return this.storage.page.local(this.storage.prefix + '/').length; }
    private pair(a: Buffer, b: Buffer) { return beginCell().storeUint(this.domain + 1, 8).storeBuffer(a).storeBuffer(b).endCell().hash(); }
    set(key: bigint, record: Cell) {
        if (key < 0n || key >= 1n << 64n)
            throw Error('invalid_receipt_key');
        this.storage.set(0, key, beginCell().storeUint(this.domain, 8).storeRef(record).endCell().hash());
        for (let i = 0; i < 64; i++) {
            const parent = key >> 1n;
            this.storage.set(i + 1, parent, this.pair(this.storage.get(i, parent << 1n) ?? this.zero[i], this.storage.get(i, (parent << 1n) | 1n) ?? this.zero[i]));
            key = parent;
        }
    }
    get root() { return BigInt('0x' + (this.storage.get(64, 0n) ?? this.zero[64]).toString('hex')); }
    proof(key: bigint) {
        const siblings: Buffer[] = [];
        for (let i = 0; i < 64; i++) {
            siblings.push(this.storage.get(i, key ^ 1n) ?? this.zero[i]);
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
// Historical checks only read this parsed state. Keep it private so callers
// receiving a live hub model cannot mutate the snapshot reused by another row.
const historicalHubs = new WeakMap<Cell, ReturnType<typeof readCurrentT3Hub>>();
function historicalHub(dataBoc: string) {
    const cell = replayCell(dataBoc);
    let state = historicalHubs.get(cell);
    if (!state) { state = readCurrentT3Hub(cell); historicalHubs.set(cell, state); }
    return state;
}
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
    private trees: SparseT3Tree[];
    private page = new ReplayPage();
    constructor(readonly binding: LedgerT3RedemptionBinding) { this.trees = this.makeTrees(); }
    private makeTrees() { return Array.from({ length: 4 }, (_, i) => new SparseT3Tree(3, this.page, 'tree' + i)); }
    async open(page: ReplayPage, checkpoint?: Buffer) {
        this.page = page; this.trees = this.makeTrees();
        if (checkpoint) {
            const meta = readReplayJson<ReplayMetadata & { dataHash: string; bound: boolean }>(checkpoint);
            this.lastTx = meta.lastTx; this.steps = meta.steps; this.previousSeqno = meta.previousSeqno;
            this.dataHash = meta.dataHash; this.bound = meta.bound;
        }
        await page.load(this.trees.map(t => t.storage.rootKey()));
    }
    checkpoint() { return replayJson({ lastTx: this.lastTx, steps: this.steps, previousSeqno: this.previousSeqno, dataHash: this.dataHash, bound: this.bound }); }
    get last() { return this.lastTx; }
    get transactions() { return this.steps; }
    get generation() { return this.page.generation; }
    private recordKey(slot: number, key: bigint) { return 'record/' + slot + '/' + replayId(key); }
    private async putReceipt(slot: number, key: bigint, cell: Cell, lt: string, hash: string, ordinal: number) {
        const recordKey = this.recordKey(slot, key), id = replayId(key);
        const fields = (record: Cell) => {
            const r = t3Receipt(slot, record), item = r.kind === 'credit' ? r.credit : r.attempt;
            const intent = r.kind === 'credit' ? r.credit.intent : r.attempt.customPayload;
            return { owner: item.owner, suffix: [item.queryId, item.amount, intent?.hash().toString('hex') ?? 'none'].join('/') };
        };
        const receipt = fields(cell), ownerPrefix = 'owners/' + slot + '/' + id + '/', ownerKey = ownerPrefix + receipt.owner;
        await this.page.load([...this.trees[slot].storage.path(key), ownerKey, recordKey]);
        const order = this.page.get(ownerKey) ?? Buffer.from(replayId(lt) + '/' + replayId(ordinal) + '/' + id);
        const indexKey = (who: string, suffix: string, rank: Buffer) => ['intent', slot, who, suffix, rank.toString()].join('/');
        const old = this.page.get(recordKey), previous = old && fields(Cell.fromBoc(old)[0]);
        // Preserve the original Set insertion order for every owner that has held
        // this key. A status update can replace the current record under it.
        if (previous && previous.suffix !== receipt.suffix) {
            for (const alias of await this.page.scan(ownerPrefix)) {
                const who = alias.key.slice(ownerPrefix.length);
                this.page.put(indexKey(who, previous.suffix, alias.value), null);
                this.page.put(indexKey(who, receipt.suffix, alias.value), Buffer.from(id));
            }
        }
        this.page.put(ownerKey, order);
        this.page.put(indexKey(receipt.owner, receipt.suffix, order), Buffer.from(id));
        this.page.put(recordKey, cell.toBoc());
        this.page.put(['emit',slot,id,replayId(lt),replayId(ordinal)].join('/'), replayJson({ lt, hash }));
        this.trees[slot].set(key, cell);
    }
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
            const state = historicalHub(after.state.dataBoc!), bound = currentT3HistoricalConfig(state, binding, binding.configHash, this.bound);
            const logs = raw.outMessages.map(t3ReceiptLog).filter((r): r is NonNullable<typeof r> => !!r);
            if (logs.length) {
                const boundary = await currentT3HubBoundary({ stateAt } as ProjectionInput, n, binding);
                if (!boundary)
                    throw Error('receipt_state_boundary_unavailable');
                for (const [ordinal, r] of logs.entries()) {
                    if (!currentT3ReceiptCommitted(r, n, boundary)) throw Error('receipt_commitment_mismatch');
                    await this.putReceipt(r.slot, r.key, r.cell, raw.lt, hexHash(raw.hash), ordinal);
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
        if (this.dataHash !== hub.dataHash || this.trees.some((tree, i) => tree.root !== hub.trees[i].root))
            throw Error('current_hub_state_mismatch');
        return hub;
    }
    /** Receipts in `slot`, only those of `owner` that `accept` takes when they are given, each with its witness
     * against the replayed tree. */
    private candidate(slot: number, key: bigint, record: Cell): CurrentT3ReceiptCandidate {
        const r = t3Receipt(slot, record), proof = this.trees[slot].proof(key);
        if (t3PathRoot(key, record, proof) !== this.trees[slot].root) throw Error('replay_receipt_proof_mismatch');
        return { slot, key: String(key), recordBoc: record.toBoc().toString('base64'), recordHash: record.hash().toString('hex'),
            witnessBoc: beginCell().storeRef(record).storeRef(proof).endCell().toBoc().toString('base64'),
            owner: r.kind === 'credit' ? r.credit.owner : r.attempt.owner, kind: r.kind, phase: r.kind === 'credit' ? r.phase : null };
    }
    candidates(slot: number, owner?: string, accept: (record: Cell) => boolean = () => true) {
        const records = this.page.local('record/' + slot + '/', false);
        const keys = owner === undefined ? records.map(row => row.key.split('/').at(-1)!)
            : this.page.local('owners/' + slot + '/', false).filter(row => row.key.endsWith('/' + owner)).map(row => row.key.split('/')[2]);
        return keys.flatMap(id => {
            const key = BigInt('0x' + id), record = Cell.fromBoc(this.page.get(this.recordKey(slot, key))!)[0];
            return accept(record) ? [this.candidate(slot, key, record)] : [];
        });
    }
    emitted(slot: number, key: bigint) {
        return this.page.local(['emit', slot, replayId(key), ''].join('/')).map(row => readReplayJson<{ lt: string; hash: string }>(row.value));
    }
    firstEmitters(slot: number, key: bigint) {
        return CurrentT3ReceiptReplay.emitters(this.page, slot, key, null, this.last!.lt);
    }
    async selected(slot: number, owner: string, query: string, amount: string, intent: Cell, limit: number) {
        const prefix = ['intent', slot, owner, query, amount, intent.hash().toString('hex'), ''].join('/');
        const selected = await this.page.scan(prefix, limit);
        const keys = selected.map(row => BigInt('0x' + row.value.toString()));
        await this.page.load(keys.flatMap(key => [this.recordKey(slot, key), ...this.trees[slot].storage.path(key)]));
        return keys.map(key => this.candidate(slot, key, Cell.fromBoc(this.page.get(this.recordKey(slot, key))!)[0]));
    }
    static async emitters(page: ReplayPage, slot: number, key: bigint, after: string | null, through: string) {
        const size = 64, rows = await page.range(['emit', slot, replayId(key), ''].join('/'), after, size);
        const selected = rows.map(row => readReplayJson<{ lt: string; hash: string }>(row.value)).filter(p => BigInt(p.lt) <= BigInt(through));
        return { selected, after: selected.length === size ? rows.at(-1)!.key : null };
    }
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
    private page = new ReplayPage();
    private tree = new SparseT3Tree(3, this.page, 'claim');
    private failureTree = new SparseT3Tree(1, this.page, 'failure');
    private recordCount = 0;
    private failureCount = 0;
    private previousRoot: bigint;
    private previousSeqno = 0;
    private current: { dataHash: string; failureRoot: bigint } | null = null;
    private previousShard: string | null = null;
    private lastActiveInit: string | null = null;
    private lastOriginalActive = false;
    constructor(readonly binding: WalletBinding, readonly wallet: string, readonly owner: string) { this.previousRoot = this.tree.root; }
    get last() { return this.lastTx; }
    get transactions() { return this.steps; }
    async open(page: ReplayPage, checkpoint?: Buffer) {
        this.page = page; this.tree = new SparseT3Tree(3, page, 'claim'); this.failureTree = new SparseT3Tree(1, page, 'failure');
        await page.load([this.tree.storage.rootKey(), this.failureTree.storage.rootKey()]);
        if (!checkpoint) return;
        const meta = readReplayJson<ReplayMetadata & { recordCount: number; failureCount: number; dataHash: string | null;
            previousShard: string; lastActiveInit: string | null; lastOriginalActive: boolean }>(checkpoint);
        this.lastTx = meta.lastTx; this.steps = meta.steps; this.previousSeqno = meta.previousSeqno;
        this.recordCount = meta.recordCount; this.failureCount = meta.failureCount; this.previousRoot = this.tree.root;
        this.previousShard = meta.previousShard; this.lastActiveInit = meta.lastActiveInit; this.lastOriginalActive = meta.lastOriginalActive;
        this.current = meta.dataHash ? { dataHash: meta.dataHash, failureRoot: this.failureCount ? this.failureTree.root : 0n } : null;
    }
    checkpoint() { return replayJson({ lastTx: this.lastTx, steps: this.steps, previousSeqno: this.previousSeqno, recordCount: this.recordCount,
        failureCount: this.failureCount, dataHash: this.current?.dataHash ?? null, previousShard: this.previousShard,
        lastActiveInit: this.lastActiveInit, lastOriginalActive: this.lastOriginalActive }); }
    private key(id: bigint) { return 'record/' + replayId(id); }
    private async record(id: bigint) {
        const key = this.key(id); await this.page.load([key]); const boc = this.page.get(key);
        return boc ? Cell.fromBoc(boc)[0] : null;
    }
    private async put(attempt: ReturnType<typeof t3Attempt>, failed = false, cancelled = false) {
        const cell = beginCell().storeBit(failed).storeBit(cancelled).storeRef(attempt.cell).endCell();
        if (!await this.record(attempt.id)) {
            this.recordCount++;
            this.page.put('origin/' + replayId(attempt.originLt) + '/' + replayId(attempt.id), Buffer.from(String(attempt.id)));
        }
        this.page.put(this.key(attempt.id), cell.toBoc());
        await this.page.load(this.tree.storage.path(attempt.id)); this.tree.set(attempt.id, cell);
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
            if (this.previousShard && this.previousShard !== replayCell(before.state.shardAccountBoc!).hash().toString('hex'))
                throw Error('wallet_original_state_gap');
            this.previousShard = replayCell(after.state.shardAccountBoc!).hash().toString('hex');
            this.previousSeqno = after.seqno;
            this.lastTx = { lt: raw.lt, hash: hexHash(raw.hash) };
            this.steps++;
            const priorStorage = physical.before.account?.storage.state, storage = physical.after.account?.storage.state;
            this.lastOriginalActive = storage?.type === 'active';
            if (priorStorage?.type === 'frozen') {
                if (!this.lastActiveInit || BigInt('0x' + this.lastActiveInit) !== priorStorage.stateHash)
                    throw Error('frozen_wallet_commitment_mismatch');
                if (storage?.type === 'active') {
                    const init = physical.tx.inMessage?.init;
                    if (!init || beginCell().store(storeStateInit(init)).endCell().hash().toString('hex') !== this.lastActiveInit)
                        throw Error('frozen_wallet_thaw_mismatch');
                }
            }
            if (storage?.type === 'frozen') {
                // No frozen row is omitted. Its original state commitment must
                // preserve the last authenticated code/data, and no VM action
                // may have changed either sparse tree while execution skipped.
                if (!this.lastActiveInit || BigInt('0x' + this.lastActiveInit) !== storage.stateHash
                    || physical.succeeded || physical.tx.description.type !== 'generic' || physical.tx.description.computePhase.type !== 'skipped')
                    throw Error('frozen_wallet_commitment_mismatch');
                continue;
            }
            if (storage?.type !== 'active') throw Error('wallet_state_unavailable');
            this.lastActiveInit = beginCell().store(storeStateInit(storage.state)).endCell().hash().toString('hex');
            const code = replayCell(after.state.codeBoc!);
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
                                const index = BigInt(this.failureCount++), hash = attempt.cell.hash().toString('hex');
                                await this.page.load(this.failureTree.storage.path(index));
                                this.failureTree.set(index, evidence);
                                this.page.put('journal/' + hash + '/' + replayId(index), evidence.toBoc());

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
                        if (!(await this.record(prior.attempt.id))?.equals(priorCell) || t3PathRoot(prior.attempt.id, priorCell, proof) !== this.previousRoot)
                            throw Error('wallet_record_history_mismatch');
                        if (op === 0x54335758)
                            await this.put(prior.attempt, false, true);
                        else if (op !== 0x54335759)
                            await this.put(prior.attempt, true, false);
                    }
                    for (const outgoing of raw.outMessages) {
                        const attempt = t3Delivery(outgoing) ?? t3Burn(outgoing);
                        if (!attempt)
                            continue;
                        if (attempt.owner !== owner || attempt.amount <= 0n)
                            throw Error('wallet_attempt_mismatch');
                        if (attempt.attempt === 0n && (attempt.id !== BigInt(this.recordCount) || attempt.originLt !== BigInt(raw.lt)))
                            throw Error('wallet_append_history_mismatch');
                        if (attempt.attempt > 0n) {
                            const old = await this.record(attempt.id);
                            const prior = old ? walletRecord(old).attempt : null;
                            if (!prior || prior.attempt + 1n !== attempt.attempt || !t3SameRequest(prior, attempt))
                                throw Error('wallet_retry_history_mismatch');
                        }
                        await this.put(attempt);
                    }
                }
            }
            if (current.nextId !== BigInt(this.recordCount) || current.root !== this.tree.root || current.failureCount !== BigInt(this.failureCount) || current.failureRoot !== (this.failureCount ? this.failureTree.root : 0n))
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
        const wallet = readCurrentT3Wallet(currentState.state.dataBoc!);
        if (wallet.root !== this.tree.root || wallet.nextId !== BigInt(this.recordCount) || wallet.failureCount !== BigInt(this.failureCount)
            || wallet.failureRoot !== (this.failureCount ? this.failureTree.root : 0n)) throw Error('wallet_history_commitment_mismatch');
        if (!this.current || !this.lastOriginalActive || !currentState.state.shardAccountBoc
            || this.previousShard !== replayCell(currentState.state.shardAccountBoc).hash().toString('hex')
            || wallet.dataHash !== this.current.dataHash)
            throw Error('current_wallet_state_mismatch');
    }
    /** The trees at the settled state with the records `accept` takes, each with its witness, and the journaled
     * failures of those records. `journaled` says whether the record's attempt is in the failure journal. */
    async claims(accept: (claim: Omit<CurrentT3WalletClaim, 'proofBoc'>, journaled: boolean) => boolean, origins?: string[]): Promise<Extract<CurrentT3WalletClaimsResult, { status: 'ok' }>> {
        const current = this.current;
        if (!current) throw Error('current_wallet_state_mismatch');
        const records: CurrentT3WalletClaim[] = [], failures: Extract<CurrentT3WalletClaimsResult, { status: 'ok' }>['failures'] = [];
        // One origin after another: the page reads through one PostgreSQL client, which runs one statement at a time.
        let selectedIds: bigint[] | undefined;
        if (origins) { selectedIds = []; for (const lt of new Set(origins)) for (const row of await this.page.scan('origin/' + replayId(lt) + '/')) selectedIds.push(BigInt(row.value.toString())); }
        const ids = selectedIds ? [...new Set(selectedIds)].sort((a, b) => a < b ? -1 : 1) : Array.from({ length: this.recordCount }, (_, i) => BigInt(i));
        await this.page.load(ids.map(id => this.key(id)));
        const allFailures = new Map<string, Array<{ key: string; value: Buffer }>>();
        if (!origins) for (const row of await this.page.scan('journal/')) {
            const hash = row.key.split('/')[1], group = allFailures.get(hash);
            if (group) group.push(row); else allFailures.set(hash, [row]);
        }
        for (const id of ids) {
            const cell = await this.record(id); if (!cell) continue;
            const r = walletRecord(cell), a = r.attempt, hash = a.cell.hash().toString('hex');
            const claim = { id: String(id), recordBoc: cell.toBoc().toString('base64'), recordHash: cell.hash().toString('hex'), failed: r.failed, cancelled: r.cancelled, attempt: String(a.attempt), originLt: String(a.originLt), owner: a.owner, recipient: a.recipient, queryId: String(a.queryId), amountRaw: String(a.amount), burn: a.burn };
            const journal = origins ? await this.page.scan('journal/' + hash + '/', 33) : allFailures.get(hash) ?? [];
            if (!accept(claim, !!journal.length)) continue;
            await this.page.load(this.tree.storage.path(id));
            records.push({ ...claim, proofBoc: this.tree.proof(id).toBoc().toString('base64') });
            failures.push(...await this.proveFailures(journal));
        }
        failures.sort((a, b) => BigInt(a.index) < BigInt(b.index) ? -1 : 1);
        return { status: 'ok', wallet: this.wallet, owner: this.owner, root: this.tree.root.toString(16).padStart(64, '0'), count: String(this.recordCount), records, failureRoot: current.failureRoot.toString(16).padStart(64, '0'), failureCount: String(this.failureCount), failures };
    }
    private async proveFailures(rows: Array<{ key: string; value: Buffer }>) {
        const failures = [];
        for (const row of rows) {
            const [, attemptHash, id] = row.key.split('/'), index = BigInt('0x' + id);
            await this.page.load(this.failureTree.storage.path(index));
            failures.push({ index: String(index), evidenceBoc: row.value.toString('base64'), proofBoc: this.failureTree.proof(index).toBoc().toString('base64'), attemptHash });
        }
        return failures;
    }
    async journal() {
        return (await this.proveFailures(await this.page.scan('journal/'))).sort((a, b) => BigInt(a.index) < BigInt(b.index) ? -1 : 1);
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
        return { ...await replay.claims(() => true), failures: await replay.journal() };
    }
    catch (error) {
        input.signal?.throwIfAborted();
        return { status: 'unavailable', reason: error instanceof Error ? error.message : 'wallet_history_unavailable' };
    }
}

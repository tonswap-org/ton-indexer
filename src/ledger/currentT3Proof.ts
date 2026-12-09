import { replayCell } from '../data/replayCell';
import { isDeepStrictEqual } from 'node:util';
import { Address, Cell, beginCell, contractAddress, storeStateInit } from '@ton/core';
import { decodeOriginalTransaction } from '../data/transactionEvidence';
import type { LedgerStateSnapshot } from './archive';
import type { Node, ProjectionInput } from './project';
import { canonicalLedgerHash, canonicalLedgerAddress } from './normalize';
import { bodyCell } from './wire';
import { readCurrentT3Hub, readCurrentRecordT3Wallet, readCurrentT3Wallet } from './currentT3State';
import { t3Leaf, t3PathRoot, type t3Attempt, type t3Receipt } from './currentT3Wire';
import type { LedgerT3RedemptionBinding } from './bindings';
import { verifyOrderTransaction } from '../orders/evidence';
export function authenticT3Node(node: Node) {
    try {
        if (!node.raw.rawBoc)
            return false;
        const raw = decodeOriginalTransaction(replayCell(node.raw.rawBoc), Address.parse(node.account));
        return isDeepStrictEqual(JSON.parse(JSON.stringify(raw)), JSON.parse(JSON.stringify(node.raw)));
    }
    catch {
        return false;
    }
}
function match(snapshot: LedgerStateSnapshot | null, lt: string, hash: string, codeHash: string, cold = false, frozen = false) {
    if (!snapshot || !Number.isSafeInteger(snapshot.seqno) || snapshot.seqno < 0 || snapshot.state.lastTxLt !== lt || !snapshot.state.lastTxHash || canonicalLedgerHash(snapshot.state.lastTxHash) !== canonicalLedgerHash(hash))
        return false;
    const s = snapshot.state;
    if (cold && s.accountState === 'uninitialized' && !s.codeBoc && !s.dataBoc)
        return true;
    if (frozen && s.accountState === 'frozen' && !s.codeBoc && !s.dataBoc)
        return true;
    return s.accountState === 'active' && !!s.codeBoc && !!s.dataBoc && !replayCell(s.codeBoc).isExotic && replayCell(s.codeBoc).hash().toString('hex') === codeHash;
}
export function currentT3OriginalBoundary(node: Node, before: LedgerStateSnapshot, after: LedgerStateSnapshot) {
    if (!authenticT3Node(node) || !before.state.shardAccountBoc || !after.state.shardAccountBoc)
        throw Error('original_state_boundary_unavailable');
    if (!Number.isSafeInteger(before.seqno) || before.seqno < 0 || !Number.isSafeInteger(after.seqno) || after.seqno < before.seqno)
        throw Error('state_boundary_seqno_mismatch');
    const physical = verifyOrderTransaction({ account: node.account, transactionBoc: node.raw.rawBoc!, beforeShardAccountBoc: before.state.shardAccountBoc, afterShardAccountBoc: after.state.shardAccountBoc });
    for (const [snapshot, shard] of [[before, physical.before], [after, physical.after]] as const) {
        const state = shard.account?.storage.state;
        if (snapshot.state.lastTxLt !== String(shard.lastTransactionLt) || !snapshot.state.lastTxHash || canonicalLedgerHash(snapshot.state.lastTxHash) !== Buffer.from(shard.lastTransactionHash.toString(16).padStart(64, '0'), 'hex').toString('base64'))
            throw Error('state_snapshot_cursor_mismatch');
        if (snapshot.state.accountState !== (state?.type === 'active' ? 'active' : state?.type === 'frozen' ? 'frozen' : 'uninitialized') || snapshot.state.balance !== (shard.account?.storage.balance.coins ?? 0n).toString())
            throw Error('state_snapshot_mismatch');
        if (state?.type === 'active' && (!state.state.code || !state.state.data || !snapshot.state.codeBoc || !snapshot.state.dataBoc || !state.state.code.equals(replayCell(snapshot.state.codeBoc)) || !state.state.data.equals(replayCell(snapshot.state.dataBoc))))
            throw Error('state_snapshot_mismatch');
        if (state?.type !== 'active' && (snapshot.state.codeBoc || snapshot.state.dataBoc))
            throw Error('state_snapshot_mismatch');
    }
    return physical;
}
export async function currentT3Boundary(input: ProjectionInput, node: Node, codeHash: string, cold = false, frozen = false) {
    try {
        if (!authenticT3Node(node) || !node.raw.success || node.raw.inMessage?.bounced || !node.raw.prevTransactionLt || !node.raw.prevTransactionHash)
            return null;
        const before = await input.stateAt(node.account, node.raw.prevTransactionLt, node.raw.prevTransactionHash, node.raw), after = await input.stateAt(node.account, node.raw.lt, node.raw.hash);
        if (!match(before, node.raw.prevTransactionLt, node.raw.prevTransactionHash, codeHash, cold, frozen) || !match(after, node.raw.lt, node.raw.hash, codeHash) || before!.seqno > after!.seqno)
            return null;
        const physical = currentT3OriginalBoundary(node, before!, after!);
        if (!physical.succeeded)
            return null;
        let frozenData: Cell | null = null;
        if (before!.state.accountState === 'frozen') {
            const state = physical.before.account?.storage.state, init = physical.tx.inMessage?.init;
            if (state?.type !== 'frozen' || !init?.code || !init.data || init.code.isExotic || init.data.isExotic || init.code.hash().toString('hex') !== codeHash || BigInt('0x' + beginCell().store(storeStateInit(init)).endCell().hash().toString('hex')) !== state.stateHash)
                return null;
            frozenData = init.data;
        }
        return { before: before!, after: after!, frozenData };
    }
    catch {
        return null;
    }
}
function recordState(data: string) {
    const s = replayCell(data).beginParse();
    const state = { wallet: s.loadAddress().toRawString(), id: s.loadUintBig(64), phase: s.loadUint(2),
        number: s.loadUintBig(64), originLt: s.loadUintBig(64), terms: s.loadUintBig(256),
        walletCells: s.loadUint(16), walletBits: s.loadUint(32) };
    s.endParse();
    return state;
}

/** Authenticate the record that instructed this wallet to retry, including a holder-authorized redirect. */
export async function currentT3RecordRetry(input: ProjectionInput, record: Node, wallet: Node,
    recordHash: string, attempt: ReturnType<typeof t3Attempt>) {
    try {
        const boundary = await currentT3Boundary(input, record, recordHash);
        if (!boundary || attempt.sentAt !== record.raw.utime || BigInt(record.raw.lt) <= attempt.originLt)
            return false;
        const before = recordState(boundary.before.state.dataBoc!), after = recordState(boundary.after.state.dataBoc!);
        const initial = beginCell().storeAddress(Address.parse(wallet.account)).storeUint(attempt.id,64).storeUint(0,2)
            .storeUint(0,64).storeUint(attempt.originLt,64).storeUint(0,256).storeUint(0,16).storeUint(0,32).endCell();
        if (contractAddress(0, {code: replayCell(boundary.before.state.codeBoc!), data: initial}).toRawString() !== record.account ||
            before.wallet !== wallet.account || after.wallet !== wallet.account || before.id !== attempt.id || after.id !== attempt.id ||
            before.originLt !== attempt.originLt || after.originLt !== attempt.originLt || before.phase !== 1 || after.phase !== 2 ||
            before.number + 1n !== attempt.attempt || after.number !== attempt.attempt ||
            before.walletCells !== after.walletCells || before.walletBits !== after.walletBits)
            return false;
        const command = bodyCell(record.raw.inMessage)!.beginParse();
        if (command.loadUint(32) !== 0x54335852)
            return false;
        const oldTerms = command.loadRef(), recipient = command.loadAddress();
        command.endParse();
        const terms = oldTerms.beginParse(), owner = terms.loadAddress(), previousRecipient = terms.loadAddress();
        if (owner.toRawString() !== attempt.owner || recipient.workChain !== 0 || recipient.toRawString() !== attempt.recipient ||
            (!previousRecipient.equals(recipient) && (attempt.burn || !record.raw.inMessage?.source || canonicalLedgerAddress(record.raw.inMessage.source) !== attempt.owner)))
            return false;
        const newTerms = beginCell().storeAddress(owner).storeAddress(recipient).storeSlice(terms).endCell();
        if (!newTerms.equals(attempt.cell.refs[0]) || before.terms !== BigInt('0x'+oldTerms.hash().toString('hex')) ||
            after.terms !== BigInt('0x'+newTerms.hash().toString('hex')))
            return false;
        const dispatch = bodyCell(wallet.raw.inMessage)!.beginParse();
        if (dispatch.loadUint(32) !== 0x54335750 || !dispatch.loadRef().equals(attempt.cell))
            return false;
        dispatch.endParse();
        return true;
    } catch {
        return false;
    }
}
/** T3HubConfig is immutable except its write-once activity relay (`activity`, set by governance T3GV action 5 after
 * deployment, because FeeRouter's StateInit names the hub). Hub history before that binding therefore carries the same
 * config with no relay; from the binding on, exactly the current config. Returns whether the history is now bound. */
export function currentT3HistoricalConfig(state: { configHash: string; immutableConfigHash: string; activity: string | null },
    current: { immutableConfigHash: string; activity: string | null }, configHash: string, bound: boolean): boolean {
    if (state.configHash === configHash)
        return true;
    if (!bound && state.activity === null && current.activity !== null && state.immutableConfigHash === current.immutableConfigHash)
        return false;
    throw Error('historical_config_mismatch');
}
/** Both sides of one hub transaction against the current binding. A receipt can precede the relay binding: the hub
 * registers every reserve deposit, refused or not (hub.tolk t3_hub_register), and refuses non-proportional intents while
 * unbound. The relay never unbinds, so an unbound state never follows a bound one. Throws historical_config_mismatch. */
export function currentT3BoundaryConfig(before: Parameters<typeof currentT3HistoricalConfig>[0], after: Parameters<typeof currentT3HistoricalConfig>[0],
    binding: Pick<LedgerT3RedemptionBinding, 'configHash' | 'immutableConfigHash' | 'activity'>) {
    currentT3HistoricalConfig(after, binding, binding.configHash, currentT3HistoricalConfig(before, binding, binding.configHash, false));
}
export async function currentT3HubBoundary(input: ProjectionInput, node: Node, binding: LedgerT3RedemptionBinding) {
    try {
        const boundary = await currentT3Boundary(input, node, binding.hubCodeHash);
        if (!boundary || node.account !== binding.hub)
            return null;
        const before = readCurrentT3Hub(boundary.before.state.dataBoc!), after = readCurrentT3Hub(boundary.after.state.dataBoc!);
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
export async function currentT3WalletDelta(input: ProjectionInput, node: Node, binding: LedgerT3RedemptionBinding, owner: string, delta: bigint) {
    return verifyWalletDelta(input, node, binding, owner, delta, readCurrentT3Wallet);
}
export function currentT3TransferDelta(input: ProjectionInput, node: Node, binding: LedgerT3RedemptionBinding, owner: string, delta: bigint) {
    return verifyWalletDelta(input, node, binding, owner, delta, binding.walletRecordHash ? readCurrentRecordT3Wallet : readCurrentT3Wallet);
}
async function verifyWalletDelta<T extends {owner:string; master:string; proofCodeHash:string; balance:bigint; dataHash:string}>(
    input: ProjectionInput, node: Node, binding: LedgerT3RedemptionBinding, owner:string, delta:bigint,
    read: (data: string | Cell) => T,
) {
    try {
        const boundary = await currentT3Boundary(input, node, binding.walletCodeHash, true, true);
        if (!boundary)
            return null;
        const a = read(boundary.after.state.dataBoc!), b = boundary.before.state.dataBoc ? read(boundary.before.state.dataBoc) : boundary.frozenData ? read(boundary.frozenData) : null;
        if (a.owner !== owner || a.master !== binding.hub || a.proofCodeHash !== binding.proofCodeHash || (b && (b.owner !== owner || b.master !== binding.hub || b.proofCodeHash !== binding.proofCodeHash)) || a.balance - (b?.balance ?? 0n) !== delta)
            return null;
        return { ...boundary, beforeState: b, afterState: a };
    }
    catch {
        return null;
    }
}
export async function currentT3ReserveDelta(input: ProjectionInput, node: Node, route: LedgerT3RedemptionBinding['reserveRoutes'][number], owner: string, delta: bigint) {
    try {
        const boundary = await currentT3Boundary(input, node, route.walletCodeHash, true);
        if (!boundary)
            return null;
        const read = (boc: string) => {
            const c = replayCell(boc);
            if (c.isExotic)
                throw Error('Exotic reserve');
            const s = c.beginParse();
            if (route.walletStorage === 'stablecoin')
                s.loadUint(4);
            const balance = s.loadCoins(), o = s.loadAddress().toRawString(), master = s.loadAddress().toRawString();
            s.endParse();
            if (o !== owner || master !== route.root)
                throw Error('Reserve identity mismatch');
            return balance;
        };
        if (read(boundary.after.state.dataBoc!) - (boundary.before.state.dataBoc ? read(boundary.before.state.dataBoc) : 0n) !== delta)
            return null;
        return boundary;
    }
    catch {
        return null;
    }
}
/** The external log is only a candidate. Its exact leaf must be in the authenticated
 * post-transaction tree, using the rightmost frontier or an original input witness. */
export function currentT3ReceiptCommitted(receipt: ReturnType<typeof t3Receipt>, node: Node, boundary: NonNullable<Awaited<ReturnType<typeof currentT3HubBoundary>>>) {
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

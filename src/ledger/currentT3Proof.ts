import { replayCell } from '../data/replayCell';
import { isDeepStrictEqual } from 'node:util';
import { Address, Cell, beginCell, storeStateInit } from '@ton/core';
import { decodeOriginalTransaction } from '../data/transactionEvidence';
import type { LedgerStateSnapshot } from './archive';
import type { Node, ProjectionInput } from './project';
import { canonicalLedgerHash, canonicalLedgerAddress } from './normalize';
import { bodyCell } from './wire';
import { readCurrentT3RecordState, readT3Hub, readCurrentT3Wallet, t3WalletRecordAddress } from './currentT3State';
import type { t3Attempt } from './currentT3Wire';
import type { LedgerT3RedemptionBinding } from './bindings';
import { verifyOrderTransaction } from '../orders/evidence';
import { verifyCurrentT3Transaction } from './currentDlmmPhysical';
import { verifyCurrentPerpsTransaction } from './currentPerpsProof';
import { verifyCurrentOptionTransaction } from './currentOptionsProof';
import { verifyLaunchpadTransaction } from './currentLaunchpadProof';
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
    return checkBoundary(node, before, after, verifyOrderTransaction).physical;
}

// Keep the same evidence object from the original boundary check through the
// product decoder. Each verifier guards its own cache against field changes.
// The caller selects a product, never a verifier or a preverified transaction.
export function currentT3ProjectionBoundary(node: Node, before: LedgerStateSnapshot, after: LedgerStateSnapshot,
    product: 'dlmm' | 'perps' | 'options' | 'launchpad') {
    const verify = product === 'dlmm' ? verifyCurrentT3Transaction
        : product === 'perps' ? verifyCurrentPerpsTransaction
        : product === 'options' ? verifyCurrentOptionTransaction
        : product === 'launchpad' ? verifyLaunchpadTransaction : undefined;
    if (!verify) throw Error('unknown_projection_product');
    const { evidence, physical } = checkBoundary(node, before, after, verify);
    return { evidence, hash: physical.hash };
}

export function currentT3MarketBoundary(node: Node, before: LedgerStateSnapshot, after: LedgerStateSnapshot) {
    return currentT3ProjectionBoundary(node, before, after, 'dlmm');
}

function checkBoundary(node: Node, before: LedgerStateSnapshot, after: LedgerStateSnapshot, verify: typeof verifyOrderTransaction) {
    if (!authenticT3Node(node) || !before.state.shardAccountBoc || !after.state.shardAccountBoc)
        throw Error('original_state_boundary_unavailable');
    if (!Number.isSafeInteger(before.seqno) || before.seqno < 0 || !Number.isSafeInteger(after.seqno) || after.seqno < before.seqno)
        throw Error('state_boundary_seqno_mismatch');
    const evidence = { account: node.account, transactionBoc: node.raw.rawBoc!, beforeShardAccountBoc: before.state.shardAccountBoc, afterShardAccountBoc: after.state.shardAccountBoc };
    const physical = verify(evidence);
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
    return { evidence, physical };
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

/** Authenticate the record that instructed this wallet to retry, including a holder-authorized redirect. */
export async function currentT3RecordRetry(input: ProjectionInput, record: Node, wallet: Node,
    recordHash: string, attempt: ReturnType<typeof t3Attempt>) {
    try {
        const boundary = await currentT3Boundary(input, record, recordHash);
        if (!boundary || attempt.sentAt !== record.raw.utime || BigInt(record.raw.lt) <= attempt.originLt)
            return false;
        const before = readCurrentT3RecordState(boundary.before.state.dataBoc!), after = readCurrentT3RecordState(boundary.after.state.dataBoc!);
        if (t3WalletRecordAddress(Address.parse(wallet.account), attempt.id, attempt.originLt, replayCell(boundary.before.state.codeBoc!)) !== record.account ||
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
        const before = readT3Hub(boundary.before.state.dataBoc!), after = readT3Hub(boundary.after.state.dataBoc!);
        currentT3BoundaryConfig(before, after, binding);
        for (const s of [before, after])
            if (s.walletCodeHash !== binding.walletCodeHash || s.proofCodeHash !== binding.proofCodeHash || s.recordCodeHash !== binding.hubRecordHash || s.governance !== binding.governance || binding.reserveRoutes.some(r => { const slot = s.slots.get(r.slot), p = s.policies.get(r.slot); return !slot || !p || slot.master !== r.root || (slot.wallet !== r.vault && !(r.slot === 2 && slot.wallet === null)) || p.scale !== r.scale || p.codeHash !== r.walletCodeHash; }))
                return null;
        return { ...boundary, beforeState: before, afterState: after };
    }
    catch {
        return null;
    }
}
/** One T3 wallet transaction moving owner's balance by exactly delta, between authenticated states of the canonical
 * wallet code (a frozen wallet's prior state is its committed StateInit). */
export async function currentT3WalletDelta(input: ProjectionInput, node: Node, binding: LedgerT3RedemptionBinding, owner: string, delta: bigint) {
    try {
        const boundary = await currentT3Boundary(input, node, binding.walletCodeHash, true, true);
        if (!boundary)
            return null;
        const a = readCurrentT3Wallet(boundary.after.state.dataBoc!), b = boundary.before.state.dataBoc ? readCurrentT3Wallet(boundary.before.state.dataBoc) : boundary.frozenData ? readCurrentT3Wallet(boundary.frozenData) : null;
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

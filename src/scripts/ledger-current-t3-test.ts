import assert from 'node:assert/strict';
import { Address, beginCell, Cell, loadShardAccount } from '@ton/core';
import { currentT3Fixture, currentT3MintFixture, currentT3SelfSendFixture } from './support/currentT3Fixture';
import { currentT3HubBoundary, currentT3ReceiptCommitted, currentT3WalletDelta } from '../ledger/currentT3Proof';
import { t3ReceiptLog, t3PathRoot, t3Attempt, t3SameRequest } from '../ledger/currentT3Wire';
import { CurrentT3ReceiptReplay, currentT3ReceiptWitness, reconstructCurrentT3WalletClaims } from '../ledger/currentT3Receipts';
import { projectOwnerLedger, type Node, type ProjectionInput } from '../ledger/project';
import { readCurrentRecordT3Wallet } from '../ledger/currentT3State';
import { bodyCell, tokenWire } from '../ledger/wire';
import { assertPhysicalMovementEvidence } from './support/ledgerMovementEvidence';
import type { LedgerT3RedemptionBinding } from '../ledger/bindings';
import type { LedgerStateSnapshot } from '../ledger/archive';
import type { RawTransaction } from '../data/dataSource';
import type { LedgerMovement } from '../ledger/types';
/** The hub's receipt replay over a complete history, settled at its current state. */
async function replayReceipts(input: { binding: LedgerT3RedemptionBinding; transactions: RawTransaction[]; currentState: LedgerStateSnapshot; stateAt: ProjectionInput['stateAt']; signal?: AbortSignal }) {
    const replay = new CurrentT3ReceiptReplay(input.binding);
    await replay.extend(input.transactions, input.stateAt, input.currentState.seqno, input.signal);
    return { replay, hub: replay.settle(input.currentState) };
}
async function main() {
    let commitments = 0, negative = 0;
    for (const name of ['case-01.json', 'case-02.json']) {
        const f = currentT3Fixture(name), input = { stateAt: f.stateAt } as ProjectionInput;
        for (const row of f.hubRows) {
            const node: Node = { account: row.account, raw: row.raw, id: row.raw.lt };
            const boundary = await currentT3HubBoundary(input, node, f.binding);
            assert(boundary, 'captured hub before/after binding');
            for (const receipt of node.raw.outMessages.map(t3ReceiptLog).filter((r): r is NonNullable<typeof r> => !!r)) {
                assert(currentT3ReceiptCommitted(receipt, node, boundary), 'receipt must match authenticated tree');
                commitments++;
                const altered = { ...receipt, cell: beginCell().storeUint(receipt.key, 64).storeRef(Cell.EMPTY).endCell() };
                assert.equal(currentT3ReceiptCommitted(altered, node, boundary), false);
                negative++;
            }
            assert.equal(await currentT3HubBoundary(input, { ...node, raw: { ...node.raw, totalFeesRaw: '999' } }, f.binding), null, 'changed decoded summary cannot authenticate original tx');
            negative++;
            assert.equal(await currentT3HubBoundary(input, node, { ...f.binding, hubCodeHash: '0'.repeat(64) }), null);
            negative++;
            assert.equal(await currentT3HubBoundary({ stateAt: async (a, l, h) => { const s = await f.stateAt(a, l, h); return s ? { ...s, state: { ...s.state, balance: String(BigInt(s.state.balance) + 1n) } } : null; } } as ProjectionInput, node, f.binding), null, 'snapshot fields must match original ShardAccount');
            negative++;
        }
        const last = f.hubRows.at(-1)!, currentState = await f.stateAt(f.hub, last.raw.lt, last.raw.hash);
        assert(currentState);
        await assert.rejects(replayReceipts({ binding: f.binding, transactions: f.hubRows.map((r: any) => r.raw), currentState, stateAt: f.stateAt }), /history_start_missing/);
        negative++;
    }
    const entries = new Map([1n, 8n, 99n].map(key => [key, beginCell().storeUint(key, 64).storeRef(beginCell().storeUint(key, 64).endCell()).endCell()]));
    for (const [key, cell] of entries) {
        const w = currentT3ReceiptWitness(entries, key);
        assert.equal(t3PathRoot(key, cell, w.proof), w.root);
    }
    const prior = currentT3ReceiptWitness(entries, 8n).root;
    entries.set(8n, beginCell().storeUint(8, 64).storeRef(beginCell().storeUint(123, 64).endCell()).endCell());
    assert.notEqual(currentT3ReceiptWitness(entries, 8n).root, prior);
    const owner = Address.parse('0:' + '1'.repeat(64)), other = Address.parse('0:' + '2'.repeat(64));
    const attempt = (burn: boolean, recipient: Address, amount = 100n) => t3Attempt(beginCell().storeUint(0, 64).storeUint(1000, 64).storeUint(0, 64).storeRef(beginCell().storeAddress(owner).storeAddress(recipient).storeBit(burn).storeCoins(amount).storeRef(beginCell().storeUint(7, 64).storeAddress(owner).storeCoins(0).storeRef(Cell.EMPTY).storeMaybeRef(null).endCell()).endCell()).endCell());
    assert(t3SameRequest(attempt(false, owner), attempt(false, other)), 'native transfer retry may redirect without a second debit');
    assert(!t3SameRequest(attempt(true, owner), attempt(true, other)), 'native burn retry cannot redirect its terms');
    assert(!t3SameRequest(attempt(false, owner), attempt(false, other, 99n)), 'redirect cannot change atomic amount');
    let nativeTransactions = 0, hubTrees = 0, walletHistories = 0, injectedWalletGaps = 0, failureWitnesses = 0;
    for (let index = 1; index <= 6; index++) {
        const f = currentT3Fixture(`case-${String(index).padStart(2, '0')}.json`, 'recovery'), last = f.hubRows.at(-1)!;
        nativeTransactions += f.rows.length;
        const currentState = (await f.stateAt(f.hub, last.raw.lt, last.raw.hash))!;
        const source = { binding: f.binding, transactions: f.hubRows.map((r: any) => r.raw), currentState, stateAt: f.stateAt };
        if (index === 1) {
            let reads = 0;
            const controller = new AbortController();
            setImmediate(() => controller.abort());
            await assert.rejects(replayReceipts({ ...source, signal: controller.signal, stateAt: async (a, l, h) => { reads++; return f.stateAt(a, l, h); } }), { name: 'AbortError' });
            assert.equal(reads, 0, 'cancellation during cooperative yield precedes archive work');
        }
        const { replay, hub } = await replayReceipts(source);
        for (let slot = 0; slot < 4; slot++) {
            hubTrees++;
            for (const candidate of replay.candidates(slot)) {
                const witness = Cell.fromBase64(candidate.witnessBoc).beginParse(), record = witness.loadRef(), proof = witness.loadRef();
                witness.endParse();
                assert.equal(t3PathRoot(BigInt(candidate.key), record, proof), hub.trees[slot].root);
            }
        }
        // Resumed in two parts, the replay reaches the same trees.
        const split = Math.floor(source.transactions.length / 2), resumed = new CurrentT3ReceiptReplay(f.binding);
        await resumed.extend(source.transactions.slice(0, split), f.stateAt, currentState.seqno);
        await assert.rejects(resumed.extend(source.transactions.slice(split + 1), f.stateAt, currentState.seqno), /history_gap/, 'a resumed replay refuses a skipped transaction');
        const again = new CurrentT3ReceiptReplay(f.binding);
        await again.extend(source.transactions.slice(0, split), f.stateAt, currentState.seqno);
        await again.extend(source.transactions.slice(split), f.stateAt, currentState.seqno);
        again.settle(currentState);
        for (let slot = 0; slot < 4; slot++) assert.deepEqual(again.candidates(slot), replay.candidates(slot));
        await assert.rejects(replayReceipts({ ...source, transactions: source.transactions.filter((_: any, i: number) => i !== 1) }));
        await assert.rejects(replayReceipts({ ...source, currentState: { ...currentState, seqno: -1 } }));
        const walletAccounts = new Set<string>(f.rows.filter((r: any) => r.row.after.codeBoc && Cell.fromBase64(r.row.after.codeBoc).hash().toString('hex') === f.binding.walletCodeHash).map((r: any) => r.account));
        for (const wallet of walletAccounts) {
            const rows = f.rows.filter((r: any) => r.account === wallet), last = rows.at(-1)!, state = readCurrentRecordT3Wallet(last.row.after.dataBoc);
            if (index === 1)
                await assert.rejects(reconstructCurrentT3WalletClaims({ binding: f.binding, wallet, owner: state.owner, transactions: rows.map((r: any) => r.raw), currentState: (await f.stateAt(wallet, last.raw.lt, last.raw.hash))!, stateAt: f.stateAt, signal: AbortSignal.abort() }), { name: 'AbortError' });
            const claims = await reconstructCurrentT3WalletClaims({ binding: f.binding, wallet, owner: state.owner, transactions: rows.map((r: any) => r.raw), currentState: (await f.stateAt(wallet, last.raw.lt, last.raw.hash))!, stateAt: f.stateAt });
            if ([...f.ambiguousStates].some(k => k.startsWith(wallet + ':'))) {
                assert.equal(claims.status, 'unavailable', 'injected GRAM drain is not continuous physical history');
                injectedWalletGaps++;
                continue;
            }
            assert.equal(claims.status, 'ok', JSON.stringify(claims));
            walletHistories++;
            if (claims.status === 'ok') {
                for (const claim of claims.records)
                    assert.equal(t3PathRoot(BigInt(claim.id), Cell.fromBase64(claim.recordBoc), Cell.fromBase64(claim.proofBoc)).toString(16).padStart(64, '0'), claims.root);
                // The wallet failure journal uses leaf/node domains 1/2, not
                // the claim tree's 3/4. Authenticate the complete returned
                // witness independently before a client can mark a claim.
                for (const failure of claims.failures) {
                    const evidence = Cell.fromBase64(failure.evidenceBoc), s = evidence.beginParse();
                    assert.equal(s.loadAddress().toRawString(), wallet);
                    assert.equal(s.loadRef().hash().toString('hex'), failure.attemptHash);
                    s.endParse();
                    let hash = beginCell().storeUint(1, 8).storeRef(evidence).endCell().hash();
                    let path = Cell.fromBase64(failure.proofBoc).beginParse();
                    const key = BigInt(failure.index);
                    for (let depth = 0; depth < 64; depth++) {
                        const sibling = path.loadBuffer(32), tail = path.loadMaybeRef();
                        path.endParse();
                        assert.equal(tail === null, depth === 63);
                        hash = ((key >> BigInt(depth)) & 1n) === 0n
                            ? beginCell().storeUint(2, 8).storeBuffer(hash).storeBuffer(sibling).endCell().hash()
                            : beginCell().storeUint(2, 8).storeBuffer(sibling).storeBuffer(hash).endCell().hash();
                        if (tail) path = tail.beginParse();
                    }
                    assert.equal(hash.toString('hex'), claims.failureRoot);
                    failureWitnesses++;
                }
                if (index === 1 && claims.records.length) {
                    const source = { binding: f.binding, wallet, owner: state.owner, transactions: rows.map((r: any) => r.raw), currentState: (await f.stateAt(wallet, last.raw.lt, last.raw.hash))!, stateAt: f.stateAt };
                    for (const transactions of [source.transactions.slice(1), source.transactions.slice(0, -1), source.transactions.map((r: any, i: number) => i === 0 ? { ...r, totalFeesRaw: '999' } : r)])
                        assert.equal((await reconstructCurrentT3WalletClaims({ ...source, transactions })).status, 'unavailable', 'missing or changed original history cannot produce a recovery claim');
                    assert.equal((await reconstructCurrentT3WalletClaims({ ...source, owner: other.toRawString() })).status, 'unavailable', 'a claim is bound to the canonical owner wallet');
                    assert.equal((await reconstructCurrentT3WalletClaims({ ...source, binding: { ...f.binding, proofCodeHash: '0'.repeat(64) } })).status, 'unavailable', 'recovery code is part of the immutable wallet identity');
                }
            }
        }
    }
    assert.equal(nativeTransactions, 886);
    assert.equal(injectedWalletGaps, 2);
    assert(failureWitnesses > 0, 'original native traces exercise failure-journal proof paths');
    let t3Debits = 0;
    for (let index = 3; index <= 6; index++) {
        const f = currentT3MintFixture(`case-0${index}.json`), projection = await projectOwnerLedger(f.input), settled = projection.events.filter(e => e.settlement?.protocol === 't3' && e.settlement.status === 'confirmed');
        t3Debits += assertPhysicalMovementEvidence(`case-0${index}.json`, f.input, projection.events).t3Debits;
        if (index <= 4) {
            const redeemed = settled.filter(e => e.settlement?.t3?.stage === 'redeemed');
            assert.equal(redeemed.length, 1);
            assert.deepEqual(redeemed[0].settlement!.t3!.deliveredRaw, ['500000', '500000', '0']);
            assert.equal(redeemed[0].movements.filter(m => m.purpose === 't3_burn').length, 1, 'payout retries cannot debit T3 twice');
        }
        else {
            assert.equal(settled.filter(e => e.settlement?.t3?.stage === 'minted').length, 3, 'prior mint and authenticated later retry retain separate physical credit');
            // The one transaction that unfreezes the rent-frozen recipient wallet with its committed StateInit.
            const thawed = f.rows.filter((r: any) => loadShardAccount(Cell.fromBase64(r.row.before.originalShardAccount).beginParse()).account?.storage.state.type === 'frozen'
                && loadShardAccount(Cell.fromBase64(r.row.after.originalShardAccount).beginParse()).account?.storage.state.type === 'active');
            assert.equal(thawed.length, 1);
            const r = thawed[0], owner = readCurrentRecordT3Wallet(r.row.after.dataBoc).owner;
            const restored = await currentT3WalletDelta(f.input, { account: r.account, raw: r.raw, id: r.raw.lt }, f.binding, owner, 0n);
            assert(restored?.frozenData, 'frozen account must restore the exact committed current StateInit');
            assert.equal(restored.beforeState!.balance, restored.afterState.balance, 'unfreeze is not a mint');
        }
    }
    const f = currentT3MintFixture(), projected = await projectOwnerLedger(f.input), settled = projected.events.filter(e => e.settlement?.protocol === 't3' && e.settlement.status === 'confirmed');
    // A plain send, the redeemed burn and the later cancelled burn: each debit
    // names its original outgoing message; mint credits name each transaction once.
    const evidence = assertPhysicalMovementEvidence('case-01.json', f.input, projected.events);
    assert.equal(evidence.t3Debits, 3);
    t3Debits += evidence.t3Debits;
    assert.equal(settled.filter(e => e.settlement?.t3?.stage === 'minted').length, 2, 'pair and direct mint remain separate operations');
    for (const event of settled.filter(e => e.settlement?.t3?.receipt?.slot !== 3 && e.settlement?.t3?.receipt)) {
        const receipt = event.settlement!.t3!.receipt!, request = receipt.request;
        const original = f.rows.find((r: any) => r.account === request.sourceWallet && bodyCell(r.raw.inMessage)?.hash().toString('hex') === request.bodyHash);
        assert(original);
        const wire = tokenWire(original.raw.inMessage);
        assert.equal(wire?.amountRaw, request.amountRaw);
        assert.equal(wire?.queryId, request.queryId);
        assert.equal(f.input.wallets.get(original.account)?.master, f.binding.reserveRoutes[receipt.slot].root, 'pair request identity belongs to its own receipt slot');
    }
    for (const stage of ['redeemed', 'refunded', 'cancelled'])
        assert.equal(settled.filter(e => e.settlement?.t3?.stage === stage).length, 1, stage);
    assert.equal(settled.filter(e => e.kind === 'transfer').length, 1);
    const ownT3 = [...f.input.wallets.values()].find(a => a.owner === f.input.owner && a.master === f.hub)!;
    const finalWallet = f.rows.filter((r: any) => r.account === ownT3.wallet).at(-1)!;
    const t3Net = projected.events.flatMap(e => e.movements).filter(m => m.asset.master === f.hub).reduce((n, m) => n + (m.direction === 'in' ? 1n : -1n) * BigInt(m.amountRaw), 0n);
    assert.equal(t3Net, readCurrentRecordT3Wallet(finalWallet.row.after.dataBoc).balance, 'original debits, delivered credits and cancellation restore conserve physical T3');
    const cancel = settled.find(e => e.settlement?.t3?.stage === 'cancelled')!.settlement!.t3!.walletRecovery!;
    assert.notEqual(cancel.requestBodyHash, cancel.recoveryBodyHash);
    // A send to oneself, plain and as the JETTON_SNAPSHOT_REQUEST a sweep probe sends
    // (sandbox capture: no recorded producer case has one). The wallet dispatches the
    // delivery to itself in one transaction and receives it in the next. The debit
    // names the first and its outgoing message, the credit only the second: two
    // identities at one wallet, each counted once, and the balance does not move.
    const self = currentT3SelfSendFixture(), selfProjection = await projectOwnerLedger(self.input);
    const selfEvidence = assertPhysicalMovementEvidence('self-send', self.input, selfProjection.events);
    assert.equal(selfEvidence.t3SelfSends, 2, 'both sends to oneself are checked');
    t3Debits += selfEvidence.t3Debits;
    for (const send of self.provenance.sends) {
        const at = (lt: string) => (m: LedgerMovement) => m.asset.wallet === self.provenance.wallet && (m.evidence.transactions ?? []).some(r => r.lt === lt);
        const events = selfProjection.events.filter(e => e.movements.some(at(send.dispatchLt)) || e.movements.some(at(send.receiveLt)));
        assert.equal(events.length, 1, `${send.label}: one event`);
        const [event] = events, t3 = event.movements.filter(m => m.asset.master === self.hub);
        assert.equal(event.kind, 'transfer');
        assert.equal(event.settlement?.protocol, 't3');
        assert.equal(event.settlement?.status, 'confirmed', `${send.label}: ${event.issues}`);
        assert.deepEqual(t3.map(m => [m.direction, m.amountRaw, m.source, m.destination]), [['out', send.amountRaw, self.provenance.owner, self.provenance.owner], ['in', send.amountRaw, self.provenance.owner, self.provenance.owner]], `${send.label}: one debit and one credit`);
        const [debit, credit] = t3;
        assert.deepEqual(debit.evidence.transactions!.map(r => r.lt), [send.dispatchLt], `${send.label}: the debit names the dispatching transaction`);
        assert.deepEqual(credit.evidence.transactions!.map(r => r.lt), [send.receiveLt], `${send.label}: the credit names only the receiving transaction`);
    }
    const selfWallet = self.rows.filter((r: any) => r.account === self.provenance.wallet).at(-1)!;
    const selfNet = selfProjection.events.flatMap(e => e.movements).filter(m => m.asset.master === self.hub).reduce((n, m) => n + (m.direction === 'in' ? 1n : -1n) * BigInt(m.amountRaw), 0n);
    assert.equal(selfNet, readCurrentRecordT3Wallet(selfWallet.row.after.dataBoc).balance, 'sends to oneself conserve the physical T3 balance');
    const missing = currentT3MintFixture(), wallet = [...missing.input.wallets.values()].find(a => a.owner === missing.input.owner && a.master === missing.hub)!;
    missing.input.chains.get(wallet.wallet!)!.transactions = [];
    const incomplete = await projectOwnerLedger(missing.input);
    assert(!incomplete.events.some(e => e.settlement?.t3?.stage === 'minted' && e.settlement.status === 'confirmed'), 'receipt status without physical mint credit cannot settle');
    const missingArchive = currentT3MintFixture(), stateAt = missingArchive.input.stateAt;
    missingArchive.input.stateAt = async (a, l, h) => a === missingArchive.config.vaults[0] ? null : stateAt(a, l, h);
    assert(!(await projectOwnerLedger(missingArchive.input)).events.some(e => e.settlement?.t3?.stage === 'minted' && e.settlement.status === 'confirmed'), 'missing reserve boundary cannot certify collateral');
    console.log(`current T3 native: ${nativeTransactions} original transactions, ${hubTrees} reconstructed hub trees, ${walletHistories} wallet histories, ${failureWitnesses} independent failure witnesses, ${injectedWalletGaps} explicit injected-state gaps, ${t3Debits} T3 debits bound to their original outgoing message, ${selfEvidence.t3SelfSends} sends to oneself with distinct debit and credit transactions; physical mint/pair/transfer/redeem/refund/cancel and negative evidence checks passed`);
    console.log(`current T3: ${commitments} authenticated G14 receipt commitments, ${negative} negative boundaries, sparse witness/update checks passed; exact original 1.5 source/artifact closure and both producer receipts/logs verified; historical TypeScript producer/compiler-binary locks are not claimed`);
}
void main().catch(e => { console.error(e); process.exitCode = 1; });

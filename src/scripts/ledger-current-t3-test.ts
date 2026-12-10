import assert from 'node:assert/strict';
import { Address, beginCell, Cell, loadShardAccount } from '@ton/core';
import { currentT3Fixture, currentT3MintFixture, currentT3SelfSendFixture } from './support/currentT3Fixture';
import { currentT3HubBoundary, currentT3WalletDelta } from '../ledger/currentT3Proof';
import { t3Attempt, t3SameRequest } from '../ledger/currentT3Wire';
import { projectOwnerLedger, type Node, type ProjectionInput } from '../ledger/project';
import { readCurrentT3RecordState, readCurrentT3Wallet, readT3HubRecord, t3HubRecordAddress, t3WalletRecordAddress } from '../ledger/currentT3State';
import { bodyCell, tokenWire } from '../ledger/wire';
import { assertPhysicalMovementEvidence } from './support/ledgerMovementEvidence';
import type { LedgerMovement } from '../ledger/types';
const codeHash = (boc?: string) => boc ? Cell.fromBase64(boc).hash().toString('hex') : null;
async function main() {
    let hubTransactions = 0, negative = 0;
    for (const name of ['case-01.json', 'case-02.json']) {
        const f = currentT3Fixture(name), input = { stateAt: f.stateAt } as ProjectionInput;
        for (const row of f.hubRows) {
            const node: Node = { account: row.account, raw: row.raw, id: row.raw.lt };
            if (!row.raw.success) continue;
            assert(await currentT3HubBoundary(input, node, f.binding), 'captured hub before/after binding');
            hubTransactions++;
            assert.equal(await currentT3HubBoundary(input, { ...node, raw: { ...node.raw, totalFeesRaw: '999' } }, f.binding), null, 'changed decoded summary cannot authenticate original tx');
            assert.equal(await currentT3HubBoundary(input, node, { ...f.binding, hubCodeHash: '0'.repeat(64) }), null);
            assert.equal(await currentT3HubBoundary(input, node, { ...f.binding, hubRecordHash: '0'.repeat(64) }), null, 'the hub deploys exactly the pinned T3HubRecord');
            assert.equal(await currentT3HubBoundary({ stateAt: async (a, l, h) => { const s = await f.stateAt(a, l, h); return s ? { ...s, state: { ...s.state, balance: String(BigInt(s.state.balance) + 1n) } } : null; } } as ProjectionInput, node, f.binding), null, 'snapshot fields must match original ShardAccount');
            negative += 4;
        }
    }
    const owner = Address.parse('0:' + '1'.repeat(64)), other = Address.parse('0:' + '2'.repeat(64));
    const attempt = (burn: boolean, recipient: Address, amount = 100n) => t3Attempt(beginCell().storeUint(0, 64).storeUint(1000, 64).storeUint(0, 64).storeUint(1700000000, 32).storeRef(beginCell().storeAddress(owner).storeAddress(recipient).storeBit(burn).storeCoins(amount).storeRef(beginCell().storeUint(7, 64).storeAddress(owner).storeCoins(0).storeRef(Cell.EMPTY).storeMaybeRef(null).endCell()).endCell()).endCell());
    assert(t3SameRequest(attempt(false, owner), attempt(false, other)), 'native transfer retry may redirect without a second debit');
    assert(!t3SameRequest(attempt(true, owner), attempt(true, other)), 'native burn retry cannot redirect its terms');
    assert(!t3SameRequest(attempt(false, owner), attempt(false, other, 99n)), 'redirect cannot change atomic amount');
    // Every failed leg and pending credit lives in its own record: a T3HubRecord at the hub's address for its slot,
    // key and leg, a T3WalletRecord at the wallet's for its transfer; each runs exactly the pinned code.
    let nativeTransactions = 0, hubRecords = 0, walletRecords = 0;
    for (let index = 1; index <= 6; index++) {
        const f = currentT3Fixture(`case-${String(index).padStart(2, '0')}.json`, 'recovery');
        nativeTransactions += f.rows.length;
        const latest = new Map<string, any>();
        for (const r of f.rows) if (r.row.after.codeBoc) latest.set(r.account, r);
        for (const [account, r] of latest) {
            const code = Cell.fromBase64(r.row.after.codeBoc), hash = code.hash().toString('hex');
            if (hash === f.binding.hubRecordHash) {
                const state = readT3HubRecord(r.row.after.dataBoc);
                assert.equal(state.hub, f.hub);
                assert.equal(t3HubRecordAddress(Address.parse(f.hub), state.slot, state.key, state.leg, code), account, 'hub record address is its slot, key and leg');
                hubRecords++;
            }
            if (hash === f.binding.walletRecordHash) {
                const state = readCurrentT3RecordState(r.row.after.dataBoc);
                assert.equal(t3WalletRecordAddress(Address.parse(state.wallet), state.id, state.originLt, code), account, 'wallet record address is its transfer');
                assert.equal(codeHash(latest.get(state.wallet)?.row.after.codeBoc), f.binding.walletCodeHash, 'a wallet record belongs to a canonical T3 wallet');
                walletRecords++;
            }
        }
    }
    assert(hubRecords > 0 && walletRecords > 0, 'original native traces exercise both record kinds');
    let t3Debits = 0;
    for (let index = 3; index <= 6; index++) {
        const f = currentT3MintFixture(`case-0${index}.json`), projection = await projectOwnerLedger(f.input), settled = projection.events.filter(e => e.settlement?.protocol === 't3' && e.settlement.status === 'confirmed');
        t3Debits += assertPhysicalMovementEvidence(`case-0${index}.json`, f.input, projection.events).t3Debits;
        if (index <= 4) {
            const redeemed = settled.filter(e => e.settlement?.t3?.stage === 'redeemed');
            assert.equal(redeemed.length, 1);
            assert.deepEqual(redeemed[0].settlement!.t3!.deliveredRaw, ['500000', '500000', '0']);
            assert.equal(redeemed[0].settlement!.t3!.identity!.slot, 3, 'a redemption is keyed by slot 3');
            assert.equal(redeemed[0].movements.filter(m => m.purpose === 't3_burn').length, 1, 'payout retries cannot debit T3 twice');
        }
        else {
            assert.equal(settled.filter(e => e.settlement?.t3?.stage === 'minted').length, 3, 'prior mint and authenticated later retry retain separate physical credit');
            // The one transaction that unfreezes the rent-frozen recipient wallet with its committed StateInit.
            const thawed = f.rows.filter((r: any) => loadShardAccount(Cell.fromBase64(r.row.before.originalShardAccount).beginParse()).account?.storage.state.type === 'frozen'
                && loadShardAccount(Cell.fromBase64(r.row.after.originalShardAccount).beginParse()).account?.storage.state.type === 'active');
            assert.equal(thawed.length, 1);
            const r = thawed[0], holder = readCurrentT3Wallet(r.row.after.dataBoc).owner;
            const restored = await currentT3WalletDelta(f.input, { account: r.account, raw: r.raw, id: r.raw.lt }, f.binding, holder, 0n);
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
    for (const event of settled.filter(e => e.settlement?.t3?.identity && e.settlement.t3.identity.slot !== 3)) {
        const identity = event.settlement!.t3!.identity!, request = identity.request;
        const original = f.rows.find((r: any) => r.account === request.sourceWallet && bodyCell(r.raw.inMessage)?.hash().toString('hex') === request.bodyHash);
        assert(original);
        const wire = tokenWire(original.raw.inMessage);
        assert.equal(wire?.amountRaw, request.amountRaw);
        assert.equal(wire?.queryId, request.queryId);
        assert.equal(f.input.wallets.get(original.account)?.master, f.binding.reserveRoutes[identity.slot].root, 'pair request identity belongs to its own deposit slot');
        const vault = f.rows.find((r: any) => r.account === f.binding.reserveRoutes[identity.slot].vault && r.raw.lt === identity.key);
        assert(vault, 'a deposit is keyed by its vault transaction');
    }
    for (const stage of ['redeemed', 'refunded', 'cancelled'])
        assert.equal(settled.filter(e => e.settlement?.t3?.stage === stage).length, 1, stage);
    assert.equal(settled.filter(e => e.kind === 'transfer').length, 1);
    const ownT3 = [...f.input.wallets.values()].find(a => a.owner === f.input.owner && a.master === f.hub)!;
    const finalWallet = f.rows.filter((r: any) => r.account === ownT3.wallet).at(-1)!;
    const t3Net = projected.events.flatMap(e => e.movements).filter(m => m.asset.master === f.hub).reduce((n, m) => n + (m.direction === 'in' ? 1n : -1n) * BigInt(m.amountRaw), 0n);
    assert.equal(t3Net, readCurrentT3Wallet(finalWallet.row.after.dataBoc).balance, 'original debits, delivered credits and cancellation restore conserve physical T3');
    const cancel = settled.find(e => e.settlement?.t3?.stage === 'cancelled')!.settlement!.t3!.walletRecovery!;
    assert.notEqual(cancel.requestBodyHash, cancel.recoveryBodyHash);
    const record = f.rows.filter((r: any) => r.account === cancel.record).at(-1);
    assert.equal(codeHash(record?.row.after.codeBoc), f.binding.walletRecordHash, 'the restore came from the burn\'s T3WalletRecord');
    assert.equal(t3WalletRecordAddress(Address.parse(cancel.wallet), BigInt(cancel.id), BigInt(cancel.originLt), Cell.fromBase64(record.row.after.codeBoc)), cancel.record);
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
    assert.equal(selfNet, readCurrentT3Wallet(selfWallet.row.after.dataBoc).balance, 'sends to oneself conserve the physical T3 balance');
    const missing = currentT3MintFixture(), wallet = [...missing.input.wallets.values()].find(a => a.owner === missing.input.owner && a.master === missing.hub)!;
    missing.input.chains.get(wallet.wallet!)!.transactions = [];
    const incomplete = await projectOwnerLedger(missing.input);
    assert(!incomplete.events.some(e => e.settlement?.t3?.stage === 'minted' && e.settlement.status === 'confirmed'), 'an execution without the physical mint credit cannot settle');
    const missingArchive = currentT3MintFixture(), stateAt = missingArchive.input.stateAt;
    missingArchive.input.stateAt = async (a, l, h) => a === missingArchive.config.vaults[0] ? null : stateAt(a, l, h);
    assert(!(await projectOwnerLedger(missingArchive.input)).events.some(e => e.settlement?.t3?.stage === 'minted' && e.settlement.status === 'confirmed'), 'missing reserve boundary cannot certify collateral');
    assert.equal(nativeTransactions, 886);
    console.log(`current T3 native: ${nativeTransactions} original transactions, ${hubRecords} hub records and ${walletRecords} wallet records at their canonical addresses, ${t3Debits} T3 debits bound to their original outgoing message, ${selfEvidence.t3SelfSends} sends to oneself with distinct debit and credit transactions`);
    console.log(`current T3: ${hubTransactions} authenticated hub transactions, ${negative} negative boundaries; exact original 1.5 source/artifact closure and producer receipts/logs verified`);
}
void main().catch(e => { console.error(e); process.exitCode = 1; });

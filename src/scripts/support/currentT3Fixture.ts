import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { decodeOriginalTransaction } from '../../data/transactionEvidence';
import { verifyOrderTransaction } from '../../orders/evidence';
import { readCurrentT3Hub, readCurrentT3Wallet } from '../../ledger/currentT3State';
import { t3ReceiptLog } from '../../ledger/currentT3Wire';
import type { ProjectionInput, LedgerChain } from '../../ledger/project';
import type { LedgerAsset } from '../../ledger/types';
import type { RawMessage, RawTransaction } from '../../data/dataSource';
import { loadOpcodes } from '../../utils/opcodes';
import type { LedgerT3RedemptionBinding } from '../../ledger/bindings';
import type { LedgerStateSnapshot } from '../../ledger/archive';
import { canonicalLedgerHash } from '../../ledger/normalize';
import { assertCurrentCaptureProducer, readCurrentCaptureManifest } from '../current-capture-build';
const sha = (v: Buffer) => createHash('sha256').update(v).digest('hex');
const producers = {
    hub: { producer: 'hub', suite: 'tests/system/ReleaseUserSmoke.spec.ts', tests: 2,
        receiptSha256: '0577c184c6cfca85241ae6afd87899b68cb3fa7ffa5f98a111130b8c323ff99a',
        bindingSha256: '2038b4079f1ed6f5d100f86084da506e040f78d6eb9c5e83b360b046d2bc0633' },
    recovery: { producer: 't3Recovery', suite: 'tests/system/T3RecoveryCapture.spec.ts', tests: 6,
        receiptSha256: 'd2972101ed8aed151a5d5c3c042aa717dd80de3b7845cf22d854dcb49228207e',
        bindingSha256: 'c8936458ad5e5fa9042f9f389ddd3f42db69b27ffdb6c96ff27b815285991efc' },
} as const;
/** Every row authenticates against its own original before/after ShardAccount. */
function authenticatedT3Rows(captured: any) {
    const states = new Map<string, LedgerStateSnapshot>(), ambiguousStates = new Set<string>(), afterStates = new Set<string>();
    const key = (account: string, lt: string, hash: string) => `${account}:${lt}:${canonicalLedgerHash(hash)}`;
    const rows = captured.transactions.map((row: any) => {
        const verified = verifyOrderTransaction({ account: row.account, transactionBoc: row.boc, beforeShardAccountBoc: row.before.originalShardAccount, afterShardAccountBoc: row.after.originalShardAccount });
        assert.equal(verified.hash, row.hash);
        assert.equal(verified.tx.lt.toString(), row.lt);
        for (const [side, shard] of [['before', verified.before], ['after', verified.after]] as const) {
            const saved = row[side], active = shard.account?.storage.state;
            const code = active?.type === 'active' ? active.state.code?.toBoc().toString('base64') : undefined, data = active?.type === 'active' ? active.state.data?.toBoc().toString('base64') : undefined;
            assert.equal(code, saved.codeBoc ?? undefined);
            assert.equal(data, saved.dataBoc ?? undefined);
            const snapshot: LedgerStateSnapshot = { seqno: 1, state: { accountState: active?.type === 'active' ? 'active' : active?.type === 'frozen' ? 'frozen' : 'uninitialized', balance: String(saved.balance ?? 0), shardAccountBoc: saved.originalShardAccount, codeBoc: code, dataBoc: data, lastTxLt: saved.lastTxLt, lastTxHash: saved.lastTxHash } };
            const k = key(row.account, saved.lastTxLt, saved.lastTxHash), old = states.get(k);
            if (old && JSON.stringify(old) !== JSON.stringify(snapshot))
                ambiguousStates.add(k);
            // A transaction's own committed after-state remains authoritative.
            // A later synthetic before-state cannot rewrite that historical row;
            // verification of the later transaction fails at its exact boundary.
            if (side === 'after' || !afterStates.has(k))
                states.set(k, snapshot);
            if (side === 'after')
                afterStates.add(k);
        }
        return { account: row.account, raw: decodeOriginalTransaction(Cell.fromBase64(row.boc), Address.parse(row.account)), row };
    });
    return { rows, states, ambiguousStates, key, stateAt: async (account: string, lt: string, hash: string) => states.get(key(account, lt, hash)) ?? null };
}
/** The hub's binding from its last captured state. A reserve uses only explicitly
 * qualified wallet code: the vendored stablecoin, or Jetton v2.1 where the build has it. */
function capturedT3Hub(rows: any[], hubCodeHash: string, jettonV21: { walletCodeHash?: string; minterCodeHash: () => string; walletCode: () => Cell } | null) {
    const hubRows = rows.filter((r: any) => r.row.after.codeBoc && Cell.fromBase64(r.row.after.codeBoc).hash().toString('hex') === hubCodeHash), hub = hubRows[0].account;
    const state = readCurrentT3Hub(hubRows.at(-1)!.row.after.dataBoc), v21 = jettonV21?.walletCodeHash;
    const stablecoinWallet = Cell.fromBoc(readFileSync(join(__dirname, '../fixtures/current-t3/stablecoin/JettonWallet.code.boc')))[0];
    const stablecoinMaster = Cell.fromBoc(readFileSync(join(__dirname, '../fixtures/current-t3/stablecoin/JettonMinter.code.boc')))[0];
    const t3Binding: LedgerT3RedemptionBinding = { network: 'localnet', hub, root: hub, governance: state.governance, hubCodeHash, walletCodeHash: state.walletCodeHash, proofCodeHash: state.proofCodeHash, configHash: state.configHash, immutableConfigHash: state.immutableConfigHash, activity: state.activity,
        reserveRoutes: [0, 1, 2].map(slot => {
            const profile = state.slots.get(slot)!, policy = state.policies.get(slot)!;
            const walletStorage = policy.codeHash === v21 ? 'jetton-v21' : policy.codeHash === stablecoinWallet.hash().toString('hex') ? 'stablecoin' : null;
            assert(walletStorage, 'capture reserve uses an explicitly qualified wallet code');
            const masterCodeHash = walletStorage === 'stablecoin' ? stablecoinMaster.hash().toString('hex') : jettonV21!.minterCodeHash();
            const masterRows = rows.filter((r: any) => r.account === profile.master && r.row.after.codeBoc);
            for (const row of masterRows)
                assert.equal(Cell.fromBase64(row.row.after.codeBoc).hash().toString('hex'), masterCodeHash, 'captured reserve master code');
            assert(profile.wallet || walletStorage === 'jetton-v21', 'capture must retain a configured stablecoin vault');
            return { slot, root: profile.master, vault: profile.wallet ?? contractAddress(0, { code: jettonV21!.walletCode(), data: beginCell().storeCoins(0).storeAddress(Address.parse(hub)).storeAddress(Address.parse(profile.master)).endCell() }).toRawString(), masterCodeHash, walletCodeHash: policy.codeHash, decimals: 9 - Math.log10(policy.scale), walletStorage, scale: policy.scale, lockExit: policy.lockExit, balanceExit: policy.balanceExit, profile };
        }) };
    return { hubRows, hub, state, binding: t3Binding };
}
export function currentT3Fixture(name = 'case-01.json', directory = 'hub') {
    assert(directory === 'hub' || directory === 'recovery', 'Unknown current T3 producer');
    const root = join(__dirname, '../fixtures/current-t3', directory), bytes = (name: string) => readFileSync(join(root, name));
    const closure = join(root, '../source-closure'), inventoryBytes = readFileSync(join(closure, 'inventory.json'));
    assert.equal(sha(inventoryBytes), '6724df1803f4110099359f0e4b1ae1632b430d5459f2859f633f6baa13135a1a');
    const inventory = JSON.parse(inventoryBytes.toString());
    for (const entry of inventory.files) {
        const original = readFileSync(join(closure, entry.file));
        assert.equal(original.length, entry.bytes);
        assert.equal(sha(original), entry.sha256, `${entry.file}: original T3 source/artifact bytes`);
    }
    const snapshot = readCurrentCaptureManifest({ nativeRoot: join(closure, 'source'),
        manifestPath: join(closure, 'manifest.json'), artifactRoot: join(closure, 'artifacts'),
        expectedManifestSha256: '6bb464a564e249395aa511787607592de529f260bd6e36c18a774eed2d273d7a' });
    const { binding } = assertCurrentCaptureProducer(snapshot, { ...producers[directory], directory: root, log: bytes('producer.log') });
    assert(Object.hasOwn(binding.captures, name), 'T3 case must belong to the authenticated original producer');
    const captured = JSON.parse(bytes(name).toString()), { rows, states, ambiguousStates, key, stateAt } = authenticatedT3Rows(captured);
    const { hubRows, hub, state, binding: t3Binding } = capturedT3Hub(rows, binding.targets.T3Hub.codeHash, { walletCodeHash: binding.targets.JettonV21Wallet?.codeHash,
        minterCodeHash: () => binding.targets.JettonV21Minter.codeHash, walletCode: () => Cell.fromBoc(bytes('compiler/JettonV21Wallet.boc'))[0] });
    return { captured, rows, hubRows, hub, state, binding: t3Binding, states, ambiguousStates, key, stateAt };
}
/** Financial rows are original native captures. The tx helper adds only empty
 * publication-refresh triggers and cannot qualify a product settlement. Sandbox
 * setup balance injections stay explicit unavailable archive boundaries. */
export function currentT3MintFixture(name = 'case-01.json') {
    const f = currentT3Fixture(name, 'recovery');
    const receipt = f.hubRows.flatMap((r: any) => r.raw.outMessages.map(t3ReceiptLog)).find((r: any) => r?.kind === 'credit' && r.mint);
    assert(receipt?.kind === 'credit');
    return currentT3LedgerFixture(f, receipt.credit.owner);
}
/** idx-t3b sandbox capture of T3 sends to oneself (not a contracts-repo producer, so it
 * has no producer receipt): after the t3Recovery world's pair mint, the owner sends T3 to
 * itself plainly and with JETTON_SNAPSHOT_REQUEST, recorded from the world's first
 * treasury with each account's original before/after ShardAccount like the producers'
 * rows. provenance.json pins the file, the contracts commit and build, the T3 code that
 * ran and the producing script. */
export function currentT3SelfSendFixture() {
    const root = join(__dirname, '../fixtures/current-t3/self-send'), provenance = JSON.parse(readFileSync(join(root, 'provenance.json'), 'utf8'));
    const bytes = brotliDecompressSync(readFileSync(join(root, provenance.file)));
    assert.equal(sha(bytes), provenance.sha256, 'the recorded capture');
    const captured = JSON.parse(bytes.toString());
    for (const field of ['contracts', 'buildHash', 'sandboxVersion', 'owner', 'hub', 'wallet'] as const)
        assert.equal(captured.producer[field], provenance[field], `capture ${field}`);
    assert.deepEqual(captured.producer.targets, provenance.targets);
    const { rows, states, ambiguousStates, key, stateAt } = authenticatedT3Rows(captured);
    // Sandbox treasuries are topped up between transactions; the T3 hub and wallet are not.
    assert(![...ambiguousStates].some(k => k.startsWith(`${provenance.hub}:`) || k.startsWith(`${provenance.wallet}:`)), 'one committed T3 state per boundary');
    // Every account's history is complete: its rows link from its first transaction.
    const previous = new Map<string, any>();
    for (const r of rows) {
        const before = previous.get(r.account);
        assert.equal(r.raw.prevTransactionLt, before?.raw.lt ?? '0', `${r.account}: linked history`);
        if (before) assert.equal(canonicalLedgerHash(r.raw.prevTransactionHash!), canonicalLedgerHash(before.raw.hash), `${r.account}: linked history`);
        previous.set(r.account, r);
    }
    const hub = capturedT3Hub(rows, provenance.targets.T3Hub, null);
    assert.equal(hub.hub, provenance.hub);
    assert.equal(hub.binding.walletCodeHash, provenance.targets.T3Wallet);
    assert.equal(hub.binding.proofCodeHash, provenance.targets.T3RecoveryProof);
    return { ...currentT3LedgerFixture({ captured, rows, ...hub, states, ambiguousStates, key, stateAt }, provenance.owner), provenance };
}
/** The owner's ledger input over every captured account's complete history. */
function currentT3LedgerFixture(f: ReturnType<typeof currentT3Fixture>, owner: string) {
    const wallets = new Map<string, LedgerAsset>(), latest = new Map<string, any>();
    for (const r of f.rows)
        latest.set(r.account, r);
    for (const [account, row] of latest) {
        const boc = row.row.after.codeBoc, data = row.row.after.dataBoc;
        if (!boc || !data)
            continue;
        const codeHash = Cell.fromBase64(boc).hash().toString('hex');
        if (codeHash === f.binding.walletCodeHash) {
            const state = readCurrentT3Wallet(data);
            assert.equal(state.master, f.hub);
            wallets.set(account, { kind: 'jetton', id: `localnet:jetton:${f.hub}`, master: f.hub, owner: state.owner, wallet: account, decimals: 9, symbol: 'T3' });
            continue;
        }
        const route = f.binding.reserveRoutes.find(r => r.walletCodeHash === codeHash);
        if (!route)
            continue;
        const s = Cell.fromBase64(data).beginParse();
        if (route.walletStorage === 'stablecoin')
            s.loadUint(4);
        s.loadCoins();
        const walletOwner = s.loadAddress().toRawString(), master = s.loadAddress().toRawString();
        s.endParse();
        const reserve = f.binding.reserveRoutes.find(r => r.root === master && r.walletCodeHash === codeHash);
        assert(reserve);
        wallets.set(account, { kind: 'jetton', id: `localnet:jetton:${master}`, master, owner: walletOwner, wallet: account, decimals: reserve.decimals, symbol: ['USDT', 'USDC', 'KUSD'][reserve.slot] });
    }
    const chains = new Map<string, LedgerChain>();
    for (const r of f.rows) {
        let chain = chains.get(r.account);
        if (!chain) {
            chain = { account: r.account, generation: null, historyComplete: true, atBoundary: true, role: r.account === owner ? 'owner' : wallets.get(r.account)?.owner === owner ? 'owned_jetton_wallet' : 'counterparty', transactions: [] };
            chains.set(r.account, chain);
        }
        chain.transactions.push(r.raw);
    }
    for (const chain of chains.values()) {
        chain.transactions.sort((a, b) => BigInt(a.lt) < BigInt(b.lt) ? -1 : 1);
        chain.headLt = chain.transactions.at(-1)!.lt;
        chain.headHash = chain.transactions.at(-1)!.hash;
    }
    const config = { address: f.hub, root: f.hub, codeHash: f.binding.hubCodeHash, redemptionBinding: f.binding, reserveRoots: f.binding.reserveRoutes.map(r => r.root), vaults: f.binding.reserveRoutes.map(r => r.vault) };
    const input: ProjectionInput = { network: 'localnet', owner, chains, wallets, pools: new Map(), t3Hubs: new Map([[f.hub, config]]), opcodes: loadOpcodes(), stateAt: f.stateAt };
    let nextLt = f.rows.reduce((n: bigint, r: any) => BigInt(r.raw.lt) > n ? BigInt(r.raw.lt) : n, 0n), nextTime = f.rows.reduce((n: number, r: any) => Math.max(n, r.raw.utime), 0);
    const tx = (account: string, inMessage?: RawMessage, outMessages: RawMessage[] = []): RawTransaction => {
        assert(!inMessage && !outMessages.length, 'refresh trigger cannot invent financial messages');
        const chain = chains.get(account);
        assert(chain, 'create the explicit test account chain first');
        const previous = chain.transactions.at(-1);
        nextLt++;
        nextTime++;
        const raw: RawTransaction = { lt: String(nextLt), hash: createHash('sha256').update(`nonfinancial-refresh:${nextLt}`).digest('base64'), prevTransactionLt: previous?.lt ?? '0', prevTransactionHash: previous?.hash ?? Buffer.alloc(32).toString('base64'), utime: nextTime, success: true, status: 'success', totalFeesRaw: '7', outMessages: [] };
        chain.transactions.push(raw);
        chain.headLt = raw.lt;
        chain.headHash = raw.hash;
        return raw;
    };
    return { ...f, input, config, tx };
}

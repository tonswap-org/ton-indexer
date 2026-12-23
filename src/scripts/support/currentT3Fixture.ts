import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { decodeOriginalTransaction } from '../../data/transactionEvidence';
import { verifyOrderTransaction } from '../../orders/evidence';
import { readT3Hub, readCurrentT3Wallet } from '../../ledger/currentT3State';
import { T3_WALLET_DELIVERY, t3Attempt, t3Mint } from '../../ledger/currentT3Wire';
import type { ProjectionInput, LedgerChain } from '../../ledger/project';
import type { LedgerAsset } from '../../ledger/types';
import type { RawMessage, RawTransaction } from '../../data/dataSource';
import { loadOpcodes } from '../../utils/opcodes';
import type { LedgerT3RedemptionBinding } from '../../ledger/bindings';
import type { LedgerStateSnapshot } from '../../ledger/archive';
import { canonicalLedgerHash } from '../../ledger/normalize';
import { assertCurrentCaptureProducer, currentCaptureFile, readCurrentCaptureManifest } from '../current-capture-build';
const sha = (v: Buffer) => createHash('sha256').update(v).digest('hex');
const producers = {
    hub: { producer: 'hub', suite: 'tests/system/ReleaseUserSmoke.spec.ts', tests: 2,
        receiptSha256: '6f4c41246badb3a876cf80acceb68c165ffec64b66633f7eed09aa9d30aaa031',
        bindingSha256: 'ebf3dfbfde4b032ac7d5b54d527ae95336535c57e0b718411ee50011a21dd9f4' },
    recovery: { producer: 't3Recovery', suite: 'tests/system/T3RecoveryCapture.spec.ts', tests: 6,
        receiptSha256: 'cd79cf8d3c9346026dadad59613dfd1a1e7c6497673f344761731cce2fcd9587',
        bindingSha256: '3e69f17a98ebc7103f72393fe3b02eff89291167bb544c2cb423a1d1e0857af7' },
    'self-send': { producer: 't3SelfSend', suite: 'tests/system/T3SelfSendCapture.spec.ts', tests: 2,
        receiptSha256: 'da04127aa885891ae1bc1a97d08046fd4b656ade158b25dd4df67102871da618',
        bindingSha256: '231a800e932f1200e22439b477e121024e00bfaa535f558af60576f715bccdc1' },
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
function capturedT3Hub(rows: any[], hubCodeHash: string, records: { hub: string; wallet: string }, jettonV21: { walletCodeHash?: string; minterCodeHash: () => string; walletCode: () => Cell } | null) {
    const hubRows = rows.filter((r: any) => r.row.after.codeBoc && Cell.fromBase64(r.row.after.codeBoc).hash().toString('hex') === hubCodeHash), hub = hubRows[0].account;
    // The hub config names the T3HubRecord code it deploys; T3WalletRecord code is embedded in the wallet code.
    const state = readT3Hub(hubRows.at(-1)!.row.after.dataBoc), v21 = jettonV21?.walletCodeHash;
    assert.equal(state.recordCodeHash, records.hub, 'the captured hub deploys the built T3HubRecord');
    const stablecoinWallet = Cell.fromBoc(readFileSync(join(__dirname, '../fixtures/current-t3/stablecoin/JettonWallet.code.boc')))[0];
    const stablecoinMaster = Cell.fromBoc(readFileSync(join(__dirname, '../fixtures/current-t3/stablecoin/JettonMinter.code.boc')))[0];
    const t3Binding: LedgerT3RedemptionBinding = { network: 'localnet', hub, root: hub, governance: state.governance, hubCodeHash, walletRecordHash: records.wallet, hubRecordHash: state.recordCodeHash, walletCodeHash: state.walletCodeHash, proofCodeHash: state.proofCodeHash, configHash: state.configHash, immutableConfigHash: state.immutableConfigHash, activity: state.activity,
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
export function currentT3Fixture(name = 'case-01.json', directory: keyof typeof producers = 'hub') {
    assert(Object.hasOwn(producers, directory), 'Unknown current T3 producer');
    const root = join(__dirname, '../fixtures/current-t3', directory), bytes = (name: string) => readFileSync(join(root, name));
    const closure = join(root, '../source-closure'), inventoryBytes = readFileSync(join(closure, 'inventory.json'));
    assert.equal(sha(inventoryBytes), 'de6b51b80358a72842f03cf69b09bf7efe6959c54779ee69838a0ec172942c2f');
    const inventory = JSON.parse(inventoryBytes.toString());
    for (const entry of inventory.files) {
        const original = readFileSync(join(closure, entry.file));
        assert.equal(original.length, entry.bytes);
        assert.equal(sha(original), entry.sha256, `${entry.file}: original T3 source/artifact bytes`);
    }
    const snapshot = readCurrentCaptureManifest({ nativeRoot: join(closure, 'source'),
        manifestPath: join(closure, 'manifest.json'), artifactRoot: join(closure, 'artifacts'),
        expectedManifestSha256: 'd99230fd36a9c3b1b2aabd7eb1c83327d28e64a54b2b56e61806144b2a926cc3' });
    const { binding } = assertCurrentCaptureProducer(snapshot, { ...producers[directory], directory: root, log: bytes('producer.log') });
    // Producers bind the targets they deploy; the records are pinned by the build's authenticated manifest.
    for (const role of ['T3Hub', 'T3Wallet', 'T3HubRecord'] as const)
        if (binding.targets[role]) assert.equal(binding.targets[role].codeHash, snapshot.manifest.targets[role].codeHash, `${role}: producer and build manifest`);
    assert(Object.hasOwn(binding.captures, name), 'T3 case must belong to the authenticated original producer');
    const captured = JSON.parse(currentCaptureFile(root, name).toString()), { rows, states, ambiguousStates, key, stateAt } = authenticatedT3Rows(captured);
    const { hubRows, hub, state, binding: t3Binding } = capturedT3Hub(rows, binding.targets.T3Hub.codeHash, { hub: snapshot.manifest.targets.T3HubRecord.codeHash, wallet: snapshot.manifest.targets.T3WalletRecord.codeHash }, { walletCodeHash: binding.targets.JettonV21Wallet?.codeHash,
        minterCodeHash: () => binding.targets.JettonV21Minter.codeHash, walletCode: () => Cell.fromBoc(bytes('compiler/JettonV21Wallet.boc'))[0] });
    return { captured, rows, hubRows, hub, state, binding: t3Binding, states, ambiguousStates, key, stateAt };
}
/** Financial rows are original native captures. The tx helper adds only empty
 * publication-refresh triggers and cannot qualify a product settlement. Sandbox
 * setup balance injections stay explicit unavailable archive boundaries. */
export function currentT3MintFixture(name = 'case-01.json') {
    const f = currentT3Fixture(name, 'recovery');
    // The owner is the holder of the wallet the hub first mints to.
    const mint = f.hubRows.flatMap((r: any) => r.raw.outMessages.filter((m: RawMessage) => t3Mint(m))).at(0);
    assert(mint?.destination, 'the hub mints T3');
    const minted = Address.parse(mint.destination).toRawString(), wallet = f.rows.filter((r: any) => r.account === minted && r.row.after.dataBoc).at(-1);
    assert(wallet, 'the minted wallet is captured');
    return currentT3LedgerFixture(f, readCurrentT3Wallet(wallet.row.after.dataBoc).owner);
}
/** T3 sends to oneself from the contracts producer `t3SelfSend` (tests/system/T3SelfSendCapture.spec.ts; case-01 the
 * default fee profile, case-02 x6): after the pair mint, the owner sends T3 to itself plainly and as a
 * JETTON_SNAPSHOT_REQUEST transfer. The case is authenticated by its producer receipt and build binding like every
 * other current T3 case; every account's history in it is complete. The sends are read from the authenticated rows:
 * each owner T3_WALLET transfer request to the owner itself and the same wallet's T3_WALLET_DELIVERY of that attempt. */
export function currentT3SelfSendFixture(name = 'case-01.json') {
    const f = currentT3Fixture(name, 'self-send');
    // Sandbox treasuries are topped up between transactions; the T3 hub and wallets are not.
    assert(![...f.ambiguousStates].some(k => k.startsWith(`${f.hub}:`)), 'one committed T3 hub state per boundary');
    // Every account's history is complete: its rows link from its first transaction.
    const previous = new Map<string, any>();
    for (const r of f.rows) {
        const before = previous.get(r.account);
        assert.equal(r.raw.prevTransactionLt, before?.raw.lt ?? '0', `${r.account}: linked history`);
        if (before) assert.equal(canonicalLedgerHash(r.raw.prevTransactionHash!), canonicalLedgerHash(before.raw.hash), `${r.account}: linked history`);
        previous.set(r.account, r);
    }
    const TEP74_TRANSFER = 0x0f8a7ea5, inbound = (r: any) => { const m = verifyOrderTransaction({ account: r.account, transactionBoc: r.row.boc, beforeShardAccountBoc: r.row.before.originalShardAccount, afterShardAccountBoc: r.row.after.originalShardAccount }).tx.inMessage;
        return m?.info.type === 'internal' && m.body.bits.length >= 32 ? { src: m.info.src.toRawString(), body: m.body } : null; };
    const walletOf = (r: any) => r.row.after.codeBoc && Cell.fromBase64(r.row.after.codeBoc).hash().toString('hex') === f.binding.walletCodeHash ? readCurrentT3Wallet(r.row.after.dataBoc) : null;
    const sends: { label: string; queryId: string; amountRaw: string; dispatchLt: string; receiveLt: string }[] = [];
    let owner: string | undefined, wallet: string | undefined;
    for (const r of f.rows) {
        const state = walletOf(r), m = inbound(r);
        if (!state || !m || m.src !== state.owner) continue;
        const s = m.body.beginParse();
        if (s.loadUint(32) !== TEP74_TRANSFER) continue;
        const queryId = s.loadUintBig(64), amount = s.loadCoins(), destination = s.loadAddress().toRawString(); s.loadMaybeAddress();
        const custom = s.loadMaybeRef();
        if (destination !== m.src) continue;
        assert(owner === undefined || owner === m.src, 'one owner sends to itself'); owner = m.src;
        assert(wallet === undefined || wallet === r.account, 'one owner wallet'); wallet = r.account;
        const delivery = f.rows.filter((d: any) => d.account === r.account && (() => { const x = inbound(d); return x && x.src === r.account && x.body.beginParse().preloadUint(32) === T3_WALLET_DELIVERY
            && t3Attempt(x.body.refs[0]).originLt === BigInt(r.raw.lt); })());
        assert.equal(delivery.length, 1, `${queryId}: the same wallet receives its own delivery once`);
        sends.push({ label: custom ? 'snapshot-request' : 'self-transfer', queryId: String(queryId), amountRaw: String(amount), dispatchLt: String(r.raw.lt), receiveLt: String(delivery[0].raw.lt) });
    }
    assert.deepEqual(sends.map(x => x.label), ['self-transfer', 'snapshot-request'], 'a plain send to oneself and a snapshot request');
    return { ...currentT3LedgerFixture(f, owner!), provenance: { owner: owner!, wallet: wallet!, hub: f.hub, sends } };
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

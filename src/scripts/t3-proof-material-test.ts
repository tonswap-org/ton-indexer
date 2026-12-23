import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { beginCell, Cell, Dictionary, loadShardAccount, loadTransaction, storeShardAccount } from '@ton/core';
import { proofBlock, proofMasterchain } from './support/fakeLiteEngine';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';
import { buildRuntimeManifestBundle } from '../config/releaseManifest';
import { registerRoutes } from '../api/routes';
import { buildOpenApi } from '../api/openapi';
import { replayHistoricalAccount } from '../data/historicalReplay';
import { validateRecoveryProofAnchor, validateRecoveryProofHistory } from '../data/t3ProofBundle';
import { collectT3ProofMaterial, directTrustLeft, lastHundredth, readT3ProofMaterialRequest, T3ProofMaterialError, type T3ProofMaterialRequest } from '../runtime/t3ProofMaterial';
import { ProductEvidenceError } from '../runtime/productEvidence';
import type { AccountStateResponse, ChainHead, ChainSource, RecoveryProofAnchor, RecoveryProofHistory } from '../data/dataSource';
import type { IndexerService } from '../indexerService';

// A real account and transaction (perps-intermediate-state, see its provenance.json) under synthetic, linked block proofs.
const dir = join(__dirname, 'fixtures/perps-intermediate-state');
const cell = (name: string) => Cell.fromBoc(readFileSync(join(dir, name)))[0];
const predecessor = cell('predecessor.boc'), shardBlock = cell('shard-block.boc'), config = cell('config.boc'), txCell = cell('tx-8218000007.boc');
const tx = loadTransaction(txCell.beginParse()), prior = loadShardAccount(predecessor.beginParse()), address = prior.account!.addr, raw = address.toRawString();
const lt = tx.lt.toString(), hash = txCell.hash().toString('hex');
const ran = beginCell().store(storeShardAccount({ account: prior.account, lastTransactionLt: tx.lt, lastTransactionHash: BigInt('0x' + hash) })).endCell();
const accountCode = prior.account!.storage.state.type === 'active' ? prior.account!.storage.state.state.code!.hash().toString('hex') : '';
const now = Math.floor(Date.now() / 1000);

function anchorAt(seqno: number, utime: number, shardAccount: Cell) {
  const accounts = Dictionary.empty(Dictionary.Keys.BigUint(256), { serialize(c: Cell, b: ReturnType<typeof beginCell>) { b.storeUint(0, 5).storeCoins(0).storeBit(false).storeSlice(c.beginParse()); }, parse(s: any) { return s.asCell(); } })
    .set(BigInt('0x' + address.hash.toString('hex')), shardAccount);
  const shard = proofBlock(seqno - 30, utime, 0, { accounts: beginCell().storeDict(accounts).storeUint(0, 5).storeCoins(0).storeBit(false).endCell() });
  const master = proofMasterchain(seqno, utime, shard);
  const head: ChainHead = { workchain: -1, shard: master.id.shard, seqno, utime, rootHashHex: master.id.rootHash.toString('hex'), fileHashHex: master.id.fileHash.toString('hex') };
  const anchor: RecoveryProofAnchor = { account: raw, head, shardBlock: { workchain: 0, shard: shard.id.shard, seqno: shard.id.seqno, rootHashHex: shard.id.rootHash.toString('hex'), fileHashHex: shard.id.fileHash.toString('hex') },
    masterchainProofBoc: master.proof.toString('base64'), accountProofBoc: shard.proof.toString('base64'), accountBoc: shardAccount.refs[0].toBoc().toString('base64'), shardAccountBoc: shardAccount.toBoc().toString('base64') };
  return { head, master, anchor };
}
/** A newer masterchain block whose prev_blocks holds `old`: the native historical proof of `old`. */
function historyOf(old: ReturnType<typeof anchorAt>, seqno: number): { head: ChainHead; history: RecoveryProofHistory } {
  const leaf = Dictionary.empty(Dictionary.Keys.Uint(32), { serialize(_: number, b: ReturnType<typeof beginCell>) { b.storeBit(false).storeUint(0, 64).storeBit(false).storeUint(0, 64).storeUint(old.head.seqno, 32).storeBuffer(old.master.id.rootHash).storeBuffer(old.master.id.fileHash); }, parse() { return 0; } }).set(old.head.seqno, 0);
  const e = old.master.state.refs[3].beginParse(); e.loadUint(16); const hashes = e.loadMaybeRef(); e.loadUintBig(256); const cfg = e.loadRef();
  const info = beginCell().storeUint(0, 16).storeUint(0, 32).storeUint(0, 32).storeBit(false).storeDict(leaf).endCell();
  const extras = beginCell().storeUint(0xcc26, 16).storeMaybeRef(hashes).storeUint(0, 256).storeRef(cfg).storeRef(info).storeCoins(0).storeBit(false).endCell();
  const block = proofBlock(seqno, old.head.utime + 1, -1, { extras });
  const head: ChainHead = { ...old.head, seqno, utime: old.head.utime + 1, rootHashHex: block.id.rootHash.toString('hex'), fileHashHex: block.id.fileHash.toString('hex') };
  return { head, history: { head, anchor: old.head, blockBoc: block.cell.toBoc().toString('base64'), stateBoc: block.state.toBoc().toString('base64') } };
}
const fakeHead = (seqno: number, utime = now): ChainHead => ({ workchain: -1, shard: '-9223372036854775808', seqno, utime, rootHashHex: seqno.toString(16).padStart(64, '0'), fileHashHex: 'ee'.repeat(32) });

type World = { current: ChainHead; heads: Map<number, ChainHead>; anchors: Map<number, RecoveryProofAnchor>; histories: Map<number, RecoveryProofHistory>;
  ranAt: number; transactions?: () => any[]; replay?: () => Promise<AccountStateResponse>; calls: string[] };
function fakeSource(w: World): ChainSource {
  const pointer = (seqno: number) => seqno >= w.ranAt ? { lastTxLt: lt, lastTxHash: txCell.hash().toString('base64') }
    : { lastTxLt: prior.lastTransactionLt.toString(), lastTxHash: Buffer.from(prior.lastTransactionHash.toString(16).padStart(64, '0'), 'hex').toString('base64') };
  return {
    network: 'testnet',
    async head() { return w.current; },
    async getMasterchainHeadAtSeqno(seqno: number) { w.calls.push(`head@${seqno}`); const h = w.heads.get(seqno); if (!h) throw Error(`no head ${seqno}`); return h; },
    async getTransactions(account: string, limit: number, ltArg: string, hashArg: string) {
      w.calls.push('tx'); assert.equal(account, raw); assert.equal(limit, 1); assert.equal(ltArg, lt); assert.equal(hashArg, txCell.hash().toString('base64'));
      return w.transactions ? w.transactions() : [{ rawBoc: txCell.toBoc().toString('base64'), lt, hash: hashArg }];
    },
    async getRecoveryProofAnchor(account: string, options: { at?: ChainHead }) {
      w.calls.push(`anchor@${options.at!.seqno}`); const a = w.anchors.get(options.at!.seqno); if (!a || account !== raw) throw Error('no anchor'); return a;
    },
    async getRecoveryProofHistory(anchor: ChainHead, options: { at?: ChainHead }) {
      w.calls.push(`history@${options.at!.seqno}`); const h = w.histories.get(options.at!.seqno); if (!h || h.anchor.seqno !== anchor.seqno) throw Error('no history'); return h;
    },
    async getAccountStateAtSeqno(account: string, seqno: number) {
      assert.equal(account, raw); return { accountState: 'active', balance: '1', ...pointer(seqno) } as AccountStateResponse;
    },
    async getAccountStateAtTransaction(account: string, cursor: { lt: string; hash: string }, seqno: number) {
      w.calls.push(`replay@${seqno}`); assert.equal(account, raw); assert.equal(seqno, w.ranAt);
      return w.replay ? w.replay() : replayHistoricalAccount({ address, cursor, predecessor, steps: [{ transaction: txCell, block: shardBlock, config }] });
    },
  } as unknown as ChainSource;
}
const request = (over: Partial<T3ProofMaterialRequest['accounts'][number]> = {}, anchor: ChainHead | null = null): T3ProofMaterialRequest =>
  ({ hub: raw, anchor, accounts: [{ account: raw, lt, hash, states: false, ...over }] });
const status = (status: number, text?: RegExp) => (e: any) => e instanceof ProductEvidenceError && e.status === status && (!text || text.test(e.message));
let checks = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); checks++; console.log(`PASS ${name}`); };

async function main() {
  const base = runtimeManifestFixture();
  // The fixture account stands in for each kind of release T3 account: the hub, or an account with a T3 template's code.
  const asHub = runtimeManifestFixture({ contracts: { ...base.contracts, T3Hub: { ...base.contracts.T3Hub!, address: raw } } });
  const asWallet = runtimeManifestFixture({ templates: { ...base.templates, T3Wallet: accountCode } });
  const hub = base.contracts.T3Hub!.address;

  await check('trust windows: last 16 blocks, or last 16 multiples of 100', () => {
    assert.equal(lastHundredth(1650), 1600); assert.equal(lastHundredth(1600), 1600); assert.equal(lastHundredth(99), 0);
    assert.equal(directTrustLeft(1600, 1650), 1550); assert.equal(directTrustLeft(1600, 3199), 1); assert.equal(directTrustLeft(1600, 3200), 0);
    assert.equal(directTrustLeft(1650, 1660), 6); assert.equal(directTrustLeft(1650, 1700), 0);
  });

  await check('request: exact keys, raw basechain accounts, at most two accounts and one with states, this release\'s hub', () => {
    const ok = { hub: raw, anchor: null, accounts: [{ account: raw, lt, hash, states: true }] };
    assert.deepEqual(readT3ProofMaterialRequest(ok, asHub), ok);
    const other = `0:${'11'.repeat(32)}`, entry = ok.accounts[0];
    for (const bad of [{ ...ok, extra: 1 }, { ...ok, hub: address.toString() }, { ...ok, accounts: [] }, { ...ok, accounts: [entry, { ...entry, account: other, states: false }, { ...entry, account: `0:${'22'.repeat(32)}`, states: false }] },
      { ...ok, accounts: [entry, { ...entry, account: other }] }, { ...ok, accounts: [entry, { ...entry, states: false }] }, { ...ok, accounts: [{ ...entry, account: `-1:${'11'.repeat(32)}` }] },
      { ...ok, accounts: [{ ...entry, lt: '0' }] }, { ...ok, accounts: [{ ...entry, lt: '18446744073709551616' }] }, { ...ok, accounts: [{ ...entry, hash: hash.toUpperCase() }] },
      { ...ok, accounts: [{ ...entry, states: 1 }] }, { ...ok, accounts: [{ ...entry, extra: 1 }] }, { ...ok, anchor: { seqno: 1 } }])
      assert.throws(() => readT3ProofMaterialRequest(bad, asHub), status(400), JSON.stringify(bad).slice(0, 120));
    assert.throws(() => readT3ProofMaterialRequest({ ...ok, hub }, asHub), status(409, /another release/));
  });

  const a1600 = anchorAt(1600, now - 300, ran), current = fakeHead(1650);
  const world = (over: Partial<World> = {}): World => ({ current, heads: new Map([[1600, a1600.head]]), anchors: new Map([[1600, a1600.anchor]]), histories: new Map(), ranAt: 1590, calls: [], ...over });

  await check('no anchor: the newest multiple of 100 anchors every account; a source carries its replayed states', async () => {
    const w = world(), m = await collectT3ProofMaterial(asHub, fakeSource(w), request({ states: true }));
    assert.equal(m.schema, 'tonswap-t3-proof-material-v1'); assert.equal(m.manifestHash, asHub.manifestHash); assert.deepEqual(m.asOf, current); assert.deepEqual(m.anchor, a1600.head);
    assert.equal(m.accounts.length, 1); const [x] = m.accounts;
    assert.equal(x.account, raw); assert.equal(x.bundle, validateRecoveryProofAnchor(a1600.anchor).bundle.toBoc().toString('base64')); assert.equal(x.history, null);
    const before = Cell.fromBase64(x.states!.before), after = Cell.fromBase64(x.states!.after);
    assert(before.equals(predecessor.refs[0])); assert(before.hash().equals(tx.stateUpdate.oldHash)); assert(after.hash().equals(tx.stateUpdate.newHash));
    assert(w.calls.includes('head@1600') && w.calls.includes('anchor@1600') && w.calls.includes('replay@1590'));
  });

  await check('a transaction after the last multiple of 100 anchors at the current head', async () => {
    const early = anchorAt(1600, now - 300, predecessor), head = anchorAt(1650, now, ran);
    const w = world({ current: head.head, heads: new Map([[1600, early.head]]), anchors: new Map([[1600, early.anchor], [1650, head.anchor]]), ranAt: 1620 });
    const m = await collectT3ProofMaterial(asHub, fakeSource(w), request());
    assert.deepEqual(m.anchor, head.head); assert.equal(m.accounts[0].history, null);
    assert.deepEqual(w.calls.filter(c => c.startsWith('anchor')), ['anchor@1600', 'anchor@1650']);
  });

  await check('a given anchor is reused; with under 600 blocks of direct trust left it is proved through the newest multiple of 100', async () => {
    const fresh = await collectT3ProofMaterial(asHub, fakeSource(world({ current: fakeHead(1700) })), request({}, a1600.head));
    assert.deepEqual(fresh.anchor, a1600.head); assert.equal(fresh.accounts[0].history, null);
    const later = historyOf(a1600, 3100), w = world({ current: fakeHead(3150), heads: new Map([[1600, a1600.head], [3100, later.head]]), histories: new Map([[3100, later.history]]) });
    const m = await collectT3ProofMaterial(asHub, fakeSource(w), request({}, a1600.head));
    assert.deepEqual(m.anchor, a1600.head); assert.equal(m.accounts[0].bundle, fresh.accounts[0].bundle);
    assert.deepEqual(m.accounts[0].history, { seqno: 1600, proof: validateRecoveryProofHistory(later.history).toBoc().toString('base64') });
    assert(w.calls.includes('history@3100'));
  });

  await check('refusals: an anchor before the transaction, a foreign account, an anchor off the current chain', async () => {
    const early = anchorAt(1600, now - 300, predecessor);
    await assert.rejects(collectT3ProofMaterial(asHub, fakeSource(world({ heads: new Map([[1600, early.head]]), anchors: new Map([[1600, early.anchor]]) })), request({}, early.head)), status(400, /has not run transaction/));
    const foreign = runtimeManifestFixture();
    await assert.rejects(collectT3ProofMaterial(foreign, fakeSource(world()), { ...request(), hub }), status(400, /not a T3 account of this release/));
    const wallet = await collectT3ProofMaterial(asWallet, fakeSource(world()), { ...request(), hub });
    assert.equal(wallet.accounts[0].account, raw);
    await assert.rejects(collectT3ProofMaterial(asHub, fakeSource(world()), request({}, { ...current, seqno: 1651 })), status(400, /not on the current masterchain/));
  });

  await check('unavailable: a missing transaction, a replay of another transaction, an archive without the state', async () => {
    await assert.rejects(collectT3ProofMaterial(asHub, fakeSource(world({ transactions: () => [] })), request()), status(503, /unavailable/));
    const other = cell('tx-8218000012.boc');
    await assert.rejects(collectT3ProofMaterial(asHub, fakeSource(world({ replay: async () => ({ replayBoundary: { transactionBoc: other.toBoc().toString('base64'),
      beforeShardAccountBoc: predecessor.toBoc().toString('base64'), afterShardAccountBoc: predecessor.toBoc().toString('base64') } } as any) })), request({ states: true })), status(503, /not at transaction/));
    await assert.rejects(collectT3ProofMaterial(asHub, fakeSource(world({ ranAt: 5000 })), request({ states: true })), status(503));
  });

  await check('route: shared runtime, no cache, release header, 16 KiB bound, typed failures, service-info and OpenAPI', async () => {
    const bundle = buildRuntimeManifestBundle(base), url = '/api/indexer/v1/t3/proof-material';
    const body = { hub, anchor: null, accounts: [{ account: raw, lt, hash, states: true }] };
    let reads = 0, fail: Error | null = null;
    const app = Fastify();
    registerRoutes(app, { network: 'testnet' }, {} as IndexerService, undefined, undefined, undefined, undefined, bundle.contracts, bundle.metadata,
      { source: {} as any, orders: { page: async () => { throw Error(); }, t3ProofMaterial: async (p, signal) => {
        reads++; assert(signal); assert.deepEqual(p, body); if (fail) throw fail;
        return { schema: 'tonswap-t3-proof-material-v1', releaseId: base.releaseId, manifestHash: base.manifestHash } as any;
      } } });
    try {
      for (let i = 0; i < 2; i++) {
        const r = await app.inject({ method: 'POST', url, payload: body });
        assert.equal(r.statusCode, 200, r.body); assert.equal(r.headers['cache-control'], 'no-store'); assert.equal(r.headers['x-tonswap-release'], base.manifestHash);
      }
      assert.equal((await app.inject({ method: 'POST', url: url + '?x=1', payload: body })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url, payload: { ...body, extra: 1 } })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url, payload: { ...body, hub: raw } })).statusCode, 409);
      assert.equal((await app.inject({ method: 'POST', url, headers: { 'x-tonswap-release': 'f'.repeat(64) }, payload: body })).statusCode, 409);
      assert.equal((await app.inject({ method: 'POST', url, payload: { ...body, padding: 'a'.repeat(16 * 1024) } })).statusCode, 413);
      fail = new T3ProofMaterialError(400, 'bad_request', 'At the anchor x has not run transaction y yet.');
      const refused = await app.inject({ method: 'POST', url, payload: body });
      assert.equal(refused.statusCode, 400); assert.match(refused.body, /has not run transaction/);
      fail = new ProductEvidenceError(503, 'upstream_unavailable');
      assert.equal((await app.inject({ method: 'POST', url, payload: body })).statusCode, 503); assert.equal(reads, 4);
      assert.equal((await app.inject('/api/indexer/v1/service-info')).json().endpoints.t3ProofMaterial, url);
      assert((buildOpenApi({ network: 'testnet' } as any) as any).paths[url]);
    } finally { await app.close(); }
  });
  console.log(`PASS T3 proof material: anchors, trust windows, historical proofs, replayed states, release binding and route (${checks} groups)`);
}
main().catch(e => { console.error(e); process.exitCode = 1; });

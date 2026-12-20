import assert from 'node:assert/strict';
import { Address, beginCell } from '@ton/core';
import Fastify from 'fastify';
import { registerRoutes } from '../api/routes';
import { loadConfig } from '../config';
import type { ChainSource } from '../data/dataSource';
import { fakeChainSource } from './support/fakeChainSource';
import { FakeLiteEngine, headProof, isHeadProofRequest, masterAnswer, proofBlock, proofMasterchain } from './support/fakeLiteEngine';
import { constantGetterCode, getterWorld } from './support/getterWorld';
import { encodeBlockProof, signedChain, testValidator, TEST_CHAIN, TEST_TRUST } from './support/signedChain';

import { assertFreshReadBatch, FRESH_READ_CONCURRENCY, type FreshReadBatch, type FreshReadCall } from '../data/freshRead';
import { createLiteChainSource } from '../data/liteClientSource';
import { IndexerService } from '../indexerService';
import { MemoryStore } from '../store/memoryStore';
import { loadOpcodes } from '../utils/opcodes';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';
import { holdWallClock } from './support/testClock';

// The wall clock is held: whether reads share the one-second process head, and whether a head is still within the
// 30-second freshness bound, is then decided by these reads and not by how fast a loaded host runs them.
const clock = holdWallClock();
const currentTime = Math.floor(clock.now() / 1_000);
const address = `0:${'1'.repeat(64)}`;
const cell = beginCell().storeUint(7, 8).endCell();
const boc = cell.toBoc().toString('base64');
const calls: FreshReadCall[] = [{ kind: 'account', address },
  { kind: 'getter', address, method: 'get_wallet_data', args: [] }];
const logger = { info() {}, debug() {}, error() {}, warn() {} };
const state = (balance = '101') => ({ balance, accountState: 'active' as const, codeBoc: boc, dataBoc: boc });
const batch = (queriedAt = Date.now()): FreshReadBatch => ({ network: 'testnet',
  readContext: { source: 'proven', queriedAt, head: { workchain: -1, shard: '-9223372036854775808', seqno: 101,
    rootHashHex: 'a'.repeat(64), fileHashHex: 'b'.repeat(64) } },
  results: [{ kind: 'account', address, state: state() }, { kind: 'getter', address, exitCode: 0, stack: [] }] });
const stub = (readBatch?: () => Promise<FreshReadBatch>): ChainSource => fakeChainSource({ network: 'testnet',
  ...(readBatch ? { read: async () => { const batch = await readBatch();
    return { head: { ...batch.readContext.head, utime: currentTime + 1 }, results: batch.results }; } } : {}) });
const makeService = (source: ChainSource) => {
  const config = { ...loadConfig(), network: 'testnet' as const };
  const store = new MemoryStore(config);
  store.setBalance(address, { ...state('999999999'), address, updatedAt: Date.now() });
  return new IndexerService(config, store, source, loadOpcodes(), []);
};

async function liteCases() {
  let wrongBlock = false;
  // The getter's contract answers with the block's sequence number and a denial (exit code 17).
  const world = getterWorld({ accounts: [{ address: Address.parse(address), code: constantGetterCode([{ type: 'int', value: 101n }], 17), balance: 0n }],
    seqno: 101, utime: currentTime + 1, shardSeqno: 80, shardUtime: currentTime });
  const { master } = world;
  const engine = new FakeLiteEngine(async request => {
    if (request.kind === 'liteServer.getAccountState' && wrongBlock) return { ...world.answer(request) as object, id: proofBlock(100, currentTime, -1).id };
    const answer = world.answer(request);
    if (answer === undefined) throw Error(`unexpected wire request ${request.kind}`);
    return answer;
  });
  const create = (peer: FakeLiteEngine) => createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger,
    peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }], engineFactory: () => peer });
  const source = create(engine);
  try {
    const first = await source.read(calls);
    assert.equal(first.head.seqno, 101);
    assert.equal(first.head.utime, currentTime + 1, 'Canonical block time is retained separately from request time');
    assert.equal(first.results[0].kind === 'account' && first.results[0].state.balance, '0');
    assert.equal(first.results[1].kind === 'getter' && first.results[1].stack[0].type === 'int' && first.results[1].stack[0].value, 101n);
    assert.equal(first.results[1].kind === 'getter' && first.results[1].exitCode, 17, 'VM denial is a result, never transport fallback');
    const concurrent = await Promise.all([source.read(calls), source.read(calls)]);
    assert.deepEqual(concurrent.map(value => value.head.seqno), [101, 101]);
    assert.equal(engine.requests.filter(row => row.request.kind === 'liteServer.getMasterchainInfoExt').length, 1,
      'The mandated one-second process head is shared; every account/getter is pinned to that exact block');
    wrongBlock = true;
    await assert.rejects(source.read([calls[0]]));
    await assert.rejects(source.read([calls[1]]));
  } finally { await source.close(); }
  // A server of another network answers everything, but its head is signed by validators the trusted key block
  // does not name; and a server that claims a head and proves nothing. Neither is read from.
  const elsewhere = signedChain({ validators: ['w', 'x', 'y', 'z'].map(name => testValidator(name)) });
  for (const prove of [async () => encodeBlockProof({ complete: true, from: elsewhere.keyBlock.id, to: master.id, steps: [elsewhere.link(master)] }),
    async () => encodeBlockProof({ complete: true, from: TEST_CHAIN.keyBlock.id, to: master.id, steps: [TEST_CHAIN.link(master, elsewhere.members)] }),
    async () => { throw Error('head unavailable'); }]) {
    wrongBlock = false;
    const foreign = new FakeLiteEngine(async request => isHeadProofRequest(request) ? (request.targetBlock ? prove() : headProof(request)) : engine.handler(request, {}));
    foreign.provesHeads = false;
    const unavailable = create(foreign);
    try {
      await assert.rejects(unavailable.read(calls));
      assert.equal(foreign.requests.filter(row => row.request.kind === 'liteServer.getMasterchainInfoExt').length, 1);
      assert.equal(foreign.requests.filter(row => ['liteServer.getAccountState', 'liteServer.runSmcMethod'].includes(row.request.kind)).length, 0,
        'Nothing is read at a head that is not proven');
    } finally { await unavailable.close(); }
  }
}

/** At a pinned head the application can run 16 calls, subject to capacity on the available peer connections. */
async function batchRoundTrips(peerCount: number) {
  const shard = proofBlock(80, currentTime), master = proofMasterchain(101, currentTime, shard);
  const outstanding: Array<() => void> = [];
  const engineFactory = () => new FakeLiteEngine(async request => {
    await new Promise<void>(release => outstanding.push(release));
    if (request.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(master);
    if (request.kind === 'liteServer.getAccountState') return { id: request.id, shardblk: shard.id, state: Buffer.alloc(0), proof: shard.proof, shardProof: master.proof };
    throw Error(`unexpected wire request ${request.kind}`);
  });
  const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger,
    peers: Array.from({ length: peerCount }, (_, i) => ({ host: '127.0.0.1', port: i + 1, publicKey: Buffer.alloc(32, i) })), engineFactory });
  try {
    for (const size of [13, FRESH_READ_CONCURRENCY + 1]) {
      const batch: FreshReadCall[] = Array.from({ length: size }, (_, index) => index % 4 === 0 ? { kind: 'account', address: `0:${(index + 1).toString(16).padStart(64, '0')}` }
        // Each getter of another (absent) account: one proven account query, answered without the configuration.
        : { kind: 'getter', address: `0:${(index + 1).toString(16).padStart(64, '0')}`, method: `read_${index}`, args: [] });
      let settled = false;
      const reading = source.read(batch, { lane: 'fresh' });
      void reading.finally(() => { settled = true; });
      const rounds: number[] = [];
      while (!settled) {
        await new Promise(resolve => setImmediate(resolve));
        const round = outstanding.splice(0);
        if (round.length) { rounds.push(round.length); round.forEach(release => release()); }
      }
      assert.equal((await reading).results.length, size);
      const width = Math.min(FRESH_READ_CONCURRENCY, 4 * peerCount);
      const waves = Array.from({ length: Math.ceil(size / width) }, (_, i) => Math.min(width, size - i * width));
      if (size === 13) assert.deepEqual(rounds, [1, ...waves], 'the first wave authenticates the head');
      else assert.deepEqual(rounds, rounds[0] === 1 ? [1, ...waves] : waves, 'the head can be reused within its freshness window');
    }
  } finally { await source.close(); }
}

async function serviceCases() {
  const service = makeService(stub(async () => batch()));
  const fresh = await service.readFresh(calls);
  assert.equal(fresh.results[0].kind === 'account' && fresh.results[0].balance_raw, '101', 'Persisted balance cannot approve fresh readiness');
  await assert.rejects(makeService(stub()).readFresh(calls), 'Missing fresh capability cannot enter ordinary getters');
  assert.throws(() => assertFreshReadBatch(batch(Date.now() - 1000), calls, 'testnet', Date.now()), 'Old captured metadata cannot be called fresh');
  await assert.rejects(makeService(fakeChainSource({ ...stub(async () => batch()), network: 'mainnet' })).readFresh(calls));
  assert.throws(() => assertFreshReadBatch({ ...batch(), network: 'mainnet' }, calls, 'testnet', Date.now()));
  const incomplete = batch();
  if (incomplete.results[0].kind === 'account') incomplete.results[0].state.codeBoc = null;
  await assert.rejects(makeService(stub(async () => incomplete)).readFresh(calls));
  for (const pointer of [{ lastTxLt: '', lastTxHash: '' }, { lastTxLt: '0' },
    { lastTxLt: '1', lastTxHash: Buffer.alloc(32).toString('base64') }]) {
    const malformed = batch();
    if (malformed.results[0].kind === 'account') Object.assign(malformed.results[0].state, pointer);
    await assert.rejects(makeService(stub(async () => malformed)).readFresh(calls), 'Falsey or partial pointers cannot pass normalized fresh validation');
  }
  await assert.rejects(service.readFresh([{ kind: 'getter', address, method: 'open_order_preflight', args: [] }]));

  const differentOrder = batch(); differentOrder.results.reverse();
  assert.throws(() => assertFreshReadBatch(differentOrder, calls, 'testnet', Date.now()));
}

async function routeCases() {
  const runtime = runtimeManifestFixture();
  const metadata = { runtime, releaseId: runtime.releaseId, manifestHash: runtime.manifestHash, registryHash: '' };
  const app = Fastify({ logger: false });
  registerRoutes(app, { network: 'testnet' }, makeService(stub(async () => batch())), undefined, undefined, undefined, undefined, {}, metadata);
  const body = { calls: [{ kind: 'account', address: Address.parse(address).toString() }, { kind: 'getter', address, method: 'get_wallet_data', stack: [] }] };
  try {
    const response = await app.inject({ method: 'POST', url: '/api/indexer/v1/readFresh', payload: body });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.match(String(response.headers['server-timing']), /^read;dur=\d+\.\d, app;dur=\d+\.\d$/, 'the read phase and the whole in-process time are reported');
    assert.deepEqual(response.json().release, { releaseId: runtime.releaseId, manifestHash: runtime.manifestHash });
    assert.equal(response.json().results[0].address, address);
    assert.equal(response.json().results[0].balance_raw, '101');
    assert.equal(response.json().results[0].code_boc, boc);
    for (const payload of [{ calls: [] }, { calls: Array(33).fill(body.calls[0]) }, { ...body, fresh: false },
      { calls: [{ kind: 'getter', address, method: 'open_order_preflight', stack: [] }] },
      { calls: [{ kind: 'getter', address, method: 'valid', stack: [['unsupported', null]] }] }]) {
      const refused = await app.inject({ method: 'POST', url: '/api/indexer/v1/readFresh', payload });
      assert.equal(refused.statusCode, 400); assert.match(String(refused.headers['server-timing']), /^app;dur=\d+\.\d$/);
    }
  } finally { await app.close(); }
  const wrong = Fastify({ logger: false });
  registerRoutes(wrong, { network: 'mainnet' }, makeService(stub(async () => { throw Error('wrong manifest must fail before source'); })),
    undefined, undefined, undefined, undefined, {}, metadata);
  try {
    const response = await wrong.inject({ method: 'POST', url: '/api/indexer/v1/readFresh', payload: body });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().code, 'upstream_unavailable');
  } finally { await wrong.close(); }
}

/** A read larger than one request continues at the block its first request was answered at (`pin`). Only that
 * exact block, proven by the source and still current, is served; nothing else is read for a pin. */
async function pinnedCases() {
  const world = getterWorld({ accounts: [{ address: Address.parse(address), code: constantGetterCode([{ type: 'int', value: 101n }], 0), balance: 0n }],
    seqno: 101, utime: currentTime + 1, shardSeqno: 80, shardUtime: currentTime });
  const engine = new FakeLiteEngine(async request => {
    const answer = world.answer(request);
    if (answer === undefined) throw Error(`unexpected wire request ${request.kind}`);
    return answer;
  });
  const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger,
    peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }], engineFactory: () => engine });
  const block = (head: { workchain: number; shard: string; seqno: number; rootHashHex: string; fileHashHex: string }) =>
    ({ workchain: head.workchain, shard: head.shard, seqno: head.seqno, rootHashHex: head.rootHashHex, fileHashHex: head.fileHashHex });
  try {
    const first = await source.read([calls[0]], { lane: 'fresh' });
    const heads = engine.requests.filter(row => row.request.kind === 'liteServer.getMasterchainInfoExt').length;
    const rest = await source.read([calls[1]], { lane: 'fresh', pin: block(first.head) });
    assert.deepEqual(rest.head, first.head, 'the rest of the read is answered at the first request\'s block');
    assert.equal(rest.results[0].kind === 'getter' && rest.results[0].stack[0].type === 'int' && rest.results[0].stack[0].value, 101n);
    assert.equal(engine.requests.filter(row => row.request.kind === 'liteServer.getMasterchainInfoExt').length, heads, 'a pinned read asks for no other head');
    const asked = engine.requests.length;
    for (const pin of [{ ...block(first.head), rootHashHex: 'c'.repeat(64) }, { ...block(first.head), fileHashHex: 'c'.repeat(64) },
      { ...block(first.head), seqno: first.head.seqno + 65 }, { ...block(first.head), seqno: first.head.seqno - 65 }])
      await assert.rejects(source.read(calls, { lane: 'fresh', pin }), 'another or a distant block is refused');
    assert.equal(engine.requests.filter(row => ['liteServer.getAccountState', 'liteServer.runSmcMethod'].includes(row.request.kind)).length,
      engine.requests.slice(0, asked).filter(row => ['liteServer.getAccountState', 'liteServer.runSmcMethod'].includes(row.request.kind)).length,
      'nothing is read for a refused pin');
    assert.equal(engine.requests.slice(asked).filter(row => row.request.kind !== 'liteServer.getMasterchainInfoExt').length, 0,
      'a block further than the window from the head costs no lite query');
  } finally { await source.close(); }
  // A block that stopped being current is refused even when the source stands on it.
  const old = getterWorld({ accounts: [{ address: Address.parse(address), code: constantGetterCode([], 0), balance: 0n }],
    seqno: 101, utime: currentTime - 40, shardSeqno: 80, shardUtime: currentTime - 41 });
  const stale = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger, peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }],
    engineFactory: () => new FakeLiteEngine(async request => { const answer = old.answer(request); if (answer === undefined) throw Error(`unexpected wire request ${request.kind}`); return answer; }) });
  try { await assert.rejects(stale.read([calls[0]], { lane: 'fresh', pin: block(old.head) }), 'a pinned block older than a current read allows is refused'); }
  finally { await stale.close(); }

  // The service passes the pin on and accepts only an answer at exactly that block.
  const pin = { workchain: -1, shard: '-9223372036854775808', seqno: 101, rootHashHex: 'a'.repeat(64), fileHashHex: 'b'.repeat(64) };
  const seen: unknown[] = [];
  const pinned = (answerAt: typeof pin) => makeService(fakeChainSource({ network: 'testnet', read: async (_calls, options) => {
    seen.push(options?.pin); return { head: { ...answerAt, utime: currentTime }, results: batch().results }; } }));
  const answered = await pinned(pin).readFresh(calls, { at: pin });
  assert.deepEqual(seen.at(-1), pin); assert.equal(answered.readContext.head.seqno, 101);
  await assert.rejects(pinned({ ...pin, seqno: 102 }).readFresh(calls, { at: pin }), 'an answer at another block is refused');
  await assert.rejects(pinned({ ...pin, rootHashHex: 'c'.repeat(64) }).readFresh(calls, { at: pin }));
  await pinned(pin).readFresh(calls); assert.equal(seen.at(-1), undefined, 'an ordinary read names no block');

  // The route takes exactly `{ seqno, rootHashHex, fileHashHex }` and nothing else for `at`.
  const runtime = runtimeManifestFixture();
  const metadata = { runtime, releaseId: runtime.releaseId, manifestHash: runtime.manifestHash, registryHash: '' };
  const app = Fastify({ logger: false });
  registerRoutes(app, { network: 'testnet' }, pinned(pin), undefined, undefined, undefined, undefined, {}, metadata);
  const body = { calls: [{ kind: 'account', address }, { kind: 'getter', address, method: 'get_wallet_data', stack: [] }] };
  const at = { seqno: 101, rootHashHex: 'a'.repeat(64), fileHashHex: 'b'.repeat(64) };
  try {
    const response = await app.inject({ method: 'POST', url: '/api/indexer/v1/readFresh', payload: { ...body, at } });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(seen.at(-1), pin); assert.equal(response.json().readContext.head.rootHashHex, at.rootHashHex);
    const before = seen.length;
    for (const value of [null, {}, { ...at, seqno: 0 }, { ...at, seqno: '101' }, { ...at, seqno: 2 ** 32 }, { ...at, rootHashHex: 'A'.repeat(64) },
      { ...at, fileHashHex: '0'.repeat(64) }, { ...at, workchain: -1 }, { seqno: 101, rootHashHex: at.rootHashHex }]) {
      const refused = await app.inject({ method: 'POST', url: '/api/indexer/v1/readFresh', payload: { ...body, at: value } });
      assert.equal(refused.statusCode, 400, JSON.stringify(value)); assert.equal(refused.json().code, 'invalid_fresh_read');
    }
    assert.equal(seen.length, before, 'a malformed block reads nothing');
  } finally { await app.close(); }
}

async function main() {
  try {
    await liteCases(); await batchRoundTrips(1); await batchRoundTrips(4); await serviceCases(); await routeCases(); await pinnedCases();
  } finally { clock.release(); }
  console.log('fresh same-head account/getter reads ok');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

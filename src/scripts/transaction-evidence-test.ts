import { FakeLiteEngine, merkleProof } from './support/fakeLiteEngine';
import { TEST_TRUST } from './support/signedChain';
import { fixtureChainSource, type FixtureChainSource } from './support/chainFixture';
import assert from 'node:assert/strict';
import { Address, Cell, beginCell, loadTransaction, storeShardIdent } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import fastify from 'fastify';
import { ChainReadError, RawTransaction, TransactionNotHeldError } from '../data/dataSource';
import { LiteServerAnswerError } from '../data/boundedLiteEngine';
import { RateLimiter } from '../api/rateLimit';
import { decodeOriginalTransaction, assertOriginalTransactionPage, readOriginalTransactionEvidence, originalTransactionToToncenter } from '../data/transactionEvidence';
import { createLiteChainSource } from '../data/liteClientSource';
import { IndexerService } from '../indexerService';
import { MemoryStore } from '../store/memoryStore';
import { loadConfig } from '../config';
import { loadOpcodes } from '../utils/opcodes';
import { registerRoutes } from '../api/routes';
import { runtimeMetadataFixture } from './fixtures/runtimeManifest';

export async function runTransactionEvidenceTests() {
  let checks = 0;
  const test = async (name: string, fn: () => unknown | Promise<unknown>) => {
    await fn(); checks++; console.log('PASS transaction evidence:', name);
  };
  const chain = await Blockchain.create();
  const owner = await chain.treasury('original-evidence-owner', { balance: 10n ** 25n });
  const recipient = await chain.treasury('original-evidence-recipient');
  for (let index = 0; index < 54; index++) {
    await owner.send({ to: recipient.address, value: index === 0 ? 9007199254740993125n : 10000000n,
      body: beginCell().storeUint(0x11112222, 32).storeUint(index, 64).endCell() });
  }
  const emitted = await chain.getTransactions(owner.address, { limit: 100 });
  const page = emitted.map((tx) => decodeOriginalTransaction(tx.raw, owner.address));
  assert.ok(page.length > 50);
  const head = page[0];
  const cursor = { lt: head.lt, hash: head.hash };
  let calls: Array<{ lt: string; hash: string; limit: number }> = [];
  let accountReads = 0;
  const makeSource = (read = async (_address: string, limit: number, lt?: string, hash?: string) => {
    calls.push({ lt: lt!, hash: hash!, limit });
    const start = page.findIndex((row) => row.lt === lt && row.hash === hash);
    return start < 0 ? [] : page.slice(start, start + Math.min(limit, 7));
  }): FixtureChainSource => (fixtureChainSource({
    network: 'testnet', getTransactions: read,
    async getAccountState() { accountReads++; return { balance: '0', accountState: 'active', lastTxLt: head.lt, lastTxHash: head.hash }; },
    async head() { return { seqno: 1 }; }, async runGetMethod() { return null; },
    async walletBalance() { return null; }, async jettonMetadata() { return null; }, async close() {},
  }));
  await test('50 original transactions span provider pages, linked from the actual account head', async () => {
    const read = await readOriginalTransactionEvidence(makeSource(), owner.address.toRawString(), 50);
    assert.equal(accountReads, 1); assert.equal(read.length, 50); assert.equal(calls.length, 8);
    assert.deepEqual(read.map((tx) => tx.hash), page.slice(0, 50).map((tx) => tx.hash));
    read.forEach((row, index) => assert.equal(row.rawBoc, emitted[index].raw.toBoc().toString('base64')));
    calls.slice(1).forEach((call, index) => assert.equal(call.hash, page[(index + 1) * 7].hash));
  });
  await test('explicit inclusive cursors bypass current head and accept canonical numeric aliases', async () => {
    const before = accountReads;
    const read = await readOriginalTransactionEvidence(makeSource(), owner.address.toString(), 3, { lt: `00${page[9].lt}`, hash: page[9].hash });
    assert.deepEqual(read.map((row) => row.hash), page.slice(9, 12).map((row) => row.hash)); assert.equal(accountReads, before);
  });
  await test('an authentic genesis predecessor ends a short full-history response', async () => {
    const last = page[page.length - 1]; assert.equal(last.prevTransactionLt, '0');
    const read = await readOriginalTransactionEvidence(makeSource(), owner.address.toRawString(), 50, last);
    assert.equal(read.length, 1);
  });
  await test('missing original BOC fails even when every summary claims success', async () => {
    await assert.rejects(readOriginalTransactionEvidence(makeSource(async () => [{ ...head, rawBoc: undefined }]), owner.address.toRawString(), 1, cursor), /Original transaction BOC/);
  });
  await test('wrong account, workchain endpoint, malformed BOC, trailing cell data and false metadata fail', () => {
    assert.throws(() => decodeOriginalTransaction(emitted[0].raw, recipient.address), /different account/);
    assert.throws(() => decodeOriginalTransaction(emitted[0].raw, new Address(-1, owner.address.hash)), /destination|source/);
    assert.throws(() => assertOriginalTransactionPage([{ ...head, rawBoc: 'invalid' }], owner.address, cursor));
    const trailing = beginCell().storeSlice(emitted[0].raw.beginParse()).storeUint(1, 1).endCell();
    assert.throws(() => decodeOriginalTransaction(trailing, owner.address));
    for (const change of [{ lt: (BigInt(head.lt) + 1n).toString() }, { hash: Buffer.alloc(32, 7).toString('base64') }, { prevTransactionLt: '1' }, { prevTransactionHash: Buffer.alloc(32, 8).toString('base64') }]) {
      assert.throws(() => assertOriginalTransactionPage([{ ...head, ...change }], owner.address, cursor), /metadata/);
    }
  });
  await test('empty, disconnected, reordered, duplicated and cursor-excluding pages fail closed', async () => {
    for (const wrong of [[], [page[1]], [page[0], page[2]], [page[1], page[0]], [page[0], page[0]]]) {
      await assert.rejects(readOriginalTransactionEvidence(makeSource(async () => wrong), owner.address.toRawString(), 2, cursor), /exact cursor-inclusive linked/);
    }
    let n = 0;
    await assert.rejects(readOriginalTransactionEvidence(makeSource(async () => ++n === 1 ? [head] : [head]), owner.address.toRawString(), 2, cursor), /exact cursor-inclusive linked/);
    assert.equal(n, 2);
  });
  await test('oversized pages, missing head anchors, and invalid limits are rejected', async () => {
    await assert.rejects(readOriginalTransactionEvidence(makeSource(async () => page.slice(0, 2)), owner.address.toRawString(), 1, cursor), /exceeded/);
    for (const state of [{ balance: '0', accountState: 'active' as const }, { balance: '0', lastTxLt: head.lt }]) {
      await assert.rejects(readOriginalTransactionEvidence({ ...makeSource(), async getAccountState() { return state; } }, owner.address.toRawString(), 1), /anchor/);
    }
    for (const limit of [0, 51, 1.5]) await assert.rejects(readOriginalTransactionEvidence(makeSource(), owner.address.toRawString(), limit, cursor), /limit/);
    await assert.rejects(readOriginalTransactionEvidence(makeSource(), owner.address.toRawString(), 1, cursor, { signal: AbortSignal.abort(new Error('deadline exceeded')) }), /deadline/);
  });
  await test('an account with no transaction history returns an empty result without source scanning', async () => {
    const source = { ...makeSource(async () => { throw Error('must not scan'); }), async getAccountState() { return { balance: '0', accountState: 'uninitialized' as const }; } };
    assert.deepEqual(await readOriginalTransactionEvidence(source, recipient.address.toRawString(), 50), []);
  });
  await test('zero history pointers require an uninitialized account', async () => {
    for (const lastTxHash of [Buffer.alloc(32).toString('base64'), '0'.repeat(64)]) {
      for (const accountState of ['active', 'frozen', 'uninitialized'] as const) {
        const source = { ...makeSource(async () => { throw Error('unexpected transaction scan'); }),
          async getAccountState() { return { balance: '0', accountState, lastTxLt: '0', lastTxHash }; } };
        const read = readOriginalTransactionEvidence(source, recipient.address.toRawString(), 1);
        if (accountState === 'uninitialized') assert.deepEqual(await read, []);
        else await assert.rejects(read, /anchor/);
      }
    }
  });
  await test('actual phase outcomes replace false source status; atomic fields retain exact precision', () => {
    const actual = assertOriginalTransactionPage([{ ...head, status: 'failed', success: false, utime: 0 }], owner.address, cursor)[0];
    assert.equal(actual.status, 'success'); assert.equal(actual.utime, emitted[0].now);
    const high = page.find((row) => row.outMessages.some((message) => message.value === '9007199254740993125'))!;
    assert.ok(high); const mapped = originalTransactionToToncenter(high);
    assert.equal(mapped.out_msgs.find((message) => message.value === '9007199254740993125')?.value, '9007199254740993125');
    assert.equal(mapped.data, high.rawBoc); assert.equal(mapped.description.compute_ph?.success, true);
  });
  await test('non-bouncing native funding is credited despite skipped execution on an uninitialized account', async () => {
    const uninitialized = Address.parseRaw(`0:${'7'.repeat(64)}`);
    const result = await owner.send({ to: uninitialized, value: 10000000n, bounce: false });
    const failed = result.transactions.find((tx) => tx.address === BigInt(`0x${uninitialized.hash.toString('hex')}`))!;
    const decoded = decodeOriginalTransaction(failed.raw, uninitialized);
    const mapped = originalTransactionToToncenter(decoded);
    assert.equal(decoded.status, 'success'); assert.equal(mapped.description.compute_ph?.type, 'skipped');
    assert.equal(mapped.description.action, undefined);
    assert.equal(mapped.description.aborted, 'aborted' in failed.description ? failed.description.aborted : undefined);
  });
  await test('Lite source retains the original provider cell and binds its block workchain', async () => {
    let wrong = false;
    const engine = new FakeLiteEngine(async request => {
      assert.equal(request.kind, 'liteServer.getTransactions');
      assert.equal(request.account.workchain, owner.address.workChain);
      assert.ok(request.account.id.equals(owner.address.hash));
      assert.equal(request.lt, head.lt); assert.equal(request.hash.toString('base64'), head.hash);
      return { ids: [{ workchain: wrong ? -1 : 0 }], transactions: emitted[0].raw.toBoc() };
    });
    const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger: { info() {}, debug() {}, warn() {}, error() {} },
      peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }], engineFactory: () => engine });
    try {
      const read = await source.getTransactions(owner.address.toRawString(), 1, head.lt, head.hash);
      assert.equal(read[0].rawBoc, head.rawBoc);
      wrong = true;
      await assert.rejects(source.getTransactions(owner.address.toRawString(), 1, head.lt, head.hash),
        (error: any) => error.code === 'upstream_unavailable' && /workchain/.test(error.cause?.message));
    } finally { await source.close(); }
  });
  // Fake lite servers answering an exact read the way validator/impl/liteserver.cpp does (messages verbatim).
  const missing = { lt: (BigInt(head.lt) + 1n).toString(), hash: Buffer.alloc(32, 9).toString('base64') };
  type Peer = 'located' | 'mismatch' | 'pruned' | 'lagging' | 'restarted' | 'endsAt' | 'foreign' | 'unbound' | 'timeout' | 'unreachable' | 'held';
  const lookups: any[] = [];
  /** A header of a block of the account's (unsplit) shard with range [startLt, endLt), bound to its id by its root hash;
   * `foreign`: of the half shard that does not contain the account; `unbound`: its id names another root hash. */
  const blockHeader = (startLt: bigint, endLt: bigint, variant?: 'foreign' | 'unbound') => {
    const other = BigInt(owner.address.hash[0] >> 7 ^ 1);
    const shard = variant === 'foreign' ? { workchainId: 0, shardPrefixBits: 1, shardPrefix: other << 63n } : { workchainId: 0, shardPrefixBits: 0, shardPrefix: 0n };
    const info = beginCell().storeUint(0x9bc7a987, 32).storeUint(0, 32).storeUint(128, 8).storeUint(0, 8).storeUint(7, 32).storeUint(0, 32)
      .store(storeShardIdent(shard)).storeUint(1_700_000_000, 32).storeUint(startLt, 64).storeUint(endLt, 64).endCell();
    const block = beginCell().storeUint(0x11ef55aa, 32).storeInt(-3, 32).storeRef(info).endCell();
    return { kind: 'liteServer.blockHeader', mode: 0, headerProof: merkleProof(block).toBoc(),
      id: { kind: 'tonNode.blockIdExt', workchain: 0, seqno: 7, fileHash: Buffer.alloc(32, 1),
        shard: BigInt.asIntN(64, shard.shardPrefix | 1n << BigInt(63 - shard.shardPrefixBits)).toString(),
        rootHash: variant === 'unbound' ? Buffer.alloc(32, 2) : block.hash() } };
  };
  const peer = (kind: Peer) => new FakeLiteEngine(async request => {
    if (kind === 'unreachable') throw new Error('Liteserver disconnected');
    if (request.kind === 'liteServer.lookupBlock') {
      lookups.push(request);
      const at = BigInt(request.lt);
      // restarted: a pruned peer after a restart picks its oldest retained block, which starts after an older lt.
      // endsAt: the block whose end lt equals lt is an exact match of the search, and does not hold lt.
      return kind === 'restarted' ? blockHeader(at + 1_000_000n, at + 2_000_000n)
        : kind === 'endsAt' ? blockHeader(at - 1_000_000n, at)
          : blockHeader(at - 5n, at + 5n, kind === 'foreign' || kind === 'unbound' ? kind : undefined);
    }
    assert.equal(request.kind, 'liteServer.getTransactions');
    if (kind === 'held') return { ids: [{ workchain: 0 }], transactions: emitted[0].raw.toBoc() };
    if (kind === 'mismatch') throw new LiteServerAnswerError(-400, 'transaction hash mismatch');
    if (kind === 'pruned') throw new LiteServerAnswerError(-400, 'cannot compute block with specified transaction: lt not in db');
    if (kind === 'lagging') throw new LiteServerAnswerError(-400, 'cannot compute block with specified transaction: ltdb: block not found (possibly out of sync: shard_client_seqno=9 ls_seqno=9)');
    if (kind === 'timeout') throw new LiteServerAnswerError(-503, 'timeout');
    throw new LiteServerAnswerError(-400, 'cannot locate transaction in block with specified logical time');
  });
  /** `keys`: each entry's public key byte; by default every entry is its own server. */
  const pool = (kinds: Peer[], keys = kinds.map((_, index) => index + 1)) => {
    const engines = kinds.map(peer);
    return { engines, source: createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger: { info() {}, debug() {}, warn() {}, error() {} },
      peers: kinds.map((_, index) => ({ host: '127.0.0.1', port: index + 1, publicKey: Buffer.alloc(32, keys[index]) })), engineFactory: entry => engines[entry.port - 1] }) };
  };
  const outcome = async (kinds: Peer[], cursor = missing, options: { definiteAbsence?: boolean } = { definiteAbsence: true }, keys?: number[]) => {
    const { source } = pool(kinds, keys);
    try { return await source.getTransactions(owner.address.toRawString(), 1, cursor.lt, cursor.hash, options); }
    catch (error) { return error; } finally { await source.close(); }
  };
  const notHeld = (value: unknown) => value instanceof TransactionNotHeldError && value.cursor.lt === missing.lt && value.cursor.hash === missing.hash;
  const unavailable = (value: unknown) => value instanceof ChainReadError && value.code === 'upstream_unavailable';
  await test('an exact id is not held only when every lite server that answered located its block, and at least two did', async () => {
    // Located: a header of the account's shard covering lt after "cannot locate", or another transaction at exactly lt.
    // An unreachable peer is left out.
    for (const kinds of [['located', 'located', 'mismatch'], ['mismatch', 'mismatch', 'located'], ['located', 'mismatch', 'unreachable']] as Peer[][]) {
      assert.ok(notHeld(await outcome(kinds)), kinds.join());
    }
    // lookupBlock searches the account's 60-bit shard, the same blocks getTransactions searches by the account prefix.
    const prefix = BigInt.asIntN(64, (owner.address.hash.readBigUInt64BE(0) & ~0xfn) | 0x8n).toString();
    assert.ok(lookups.length && lookups.every(request => request.mode === 2 && request.lt === missing.lt
      && request.id.workchain === 0 && request.id.shard === prefix));
    // One pruned, lagging, restarted-pruned, block-ending-at-lt, other-shard, unbound-header or timed-out answer keeps it
    // unavailable (503 as before), and so does one definite answer without a second: one lying peer cannot make an id
    // not held.
    for (const kinds of [...(['pruned', 'lagging', 'restarted', 'endsAt', 'foreign', 'unbound', 'timeout'] as Peer[]).map(other => ['located', 'mismatch', other]),
      ['located', 'unreachable', 'unreachable'], ['located', 'pruned', 'pruned'], ['mismatch']] as Peer[][]) {
      assert.ok(unavailable(await outcome(kinds)), kinds.join());
    }
    // A peer that holds it wins over peers that say otherwise: in the read itself, or past its three attempts in the census
    // (there each peer that said "cannot locate" is asked again and looked up, and the fourth peer is asked once).
    for (const [kinds, requests] of [[['located', 'mismatch', 'held'], [1, 1, 1]], [['located', 'located', 'mismatch', 'held'], [3, 3, 2, 1]]] as [Peer[], number[]][]) {
      const { source, engines } = pool(kinds);
      try {
        const rows = await source.getTransactions(owner.address.toRawString(), 1, cursor.lt, cursor.hash, { definiteAbsence: true });
        assert.ok(rows.length === 1 && rows[0].hash === head.hash && rows[0].rawBoc === head.rawBoc, kinds.join());
        assert.deepEqual(engines.map(engine => engine.requests.length), requests, kinds.join());
      } finally { await source.close(); }
    }
    // Every other reader of exact history (no definiteAbsence) is unchanged: no census, a ChainReadError.
    const before = lookups.length, plain = pool(['located', 'located', 'mismatch']);
    try {
      assert.ok(unavailable(await plain.source.getTransactions(owner.address.toRawString(), 1, missing.lt, missing.hash).catch(error => error)));
      assert.equal(lookups.length, before);
      assert.deepEqual(plain.engines.map(engine => engine.requests.length), [1, 1, 1]);
    } finally { await plain.source.close(); }
    // An answer is not a peer fault: after a not-held census every answering peer stays healthy, its circuit closed.
    const answering = pool(['located', 'located', 'mismatch']);
    try {
      assert.ok(notHeld(await answering.source.getTransactions(owner.address.toRawString(), 1, missing.lt, missing.hash, { definiteAbsence: true }).catch(error => error)));
      assert.ok(answering.source.health().peers.every(row => !row.open && row.failures === 0));
    } finally { await answering.source.close(); }
  });
  await test('two configured entries with one public key are one server: one vote toward not held', async () => {
    // The same lite server under its host name and its address, or two ports of one proxy, keeps its key; the pool
    // removes only exact host:port:key repeats. One lying server listed twice cannot make an id not held.
    assert.ok(unavailable(await outcome(['located', 'mismatch'], missing, { definiteAbsence: true }, [1, 1])));
    assert.ok(unavailable(await outcome(['located', 'located', 'unreachable'], missing, { definiteAbsence: true }, [1, 1, 2])));
    // Two servers still decide, whichever entries they answer through.
    assert.ok(notHeld(await outcome(['located', 'located', 'mismatch'], missing, { definiteAbsence: true }, [1, 1, 2])));
    assert.ok(unavailable(await outcome(['located', 'located', 'pruned'], missing, { definiteAbsence: true }, [1, 2, 2])));
  });
  await test('at most four exact-transaction censuses run at once; a refused read past them keeps its 503', async () => {
    // A census costs up to 2N lite queries for one request the rate limiter counts once, on the workers' lane.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const engines = [0, 1, 2].map(() => new FakeLiteEngine(async request => {
      if (request.kind === 'liteServer.lookupBlock') { await gate; const at = BigInt(request.lt); return blockHeader(at - 5n, at + 5n); }
      throw new LiteServerAnswerError(-400, 'cannot locate transaction in block with specified logical time');
    }));
    const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger: { info() {}, debug() {}, warn() {}, error() {} },
      peers: engines.map((_, index) => ({ host: '127.0.0.1', port: index + 1, publicKey: Buffer.alloc(32, index + 1) })), engineFactory: entry => engines[entry.port - 1] });
    const lookupsOf = () => engines.reduce((sum, engine) => sum + engine.requests.filter(row => row.request.kind === 'liteServer.lookupBlock').length, 0);
    const read = () => source.getTransactions(owner.address.toRawString(), 1, missing.lt, missing.hash, { definiteAbsence: true })
      .then(() => 'held', error => notHeld(error) ? 'not_held' : unavailable(error) ? 'unavailable' : error);
    try {
      const reads = Array.from({ length: 6 }, read);
      for (let tick = 0; tick < 400 && lookupsOf() < 12; tick++) await new Promise(resolve => setTimeout(resolve, 5));
      await new Promise(resolve => setTimeout(resolve, 50));
      release();
      const outcomes = await Promise.all(reads);
      assert.deepEqual([outcomes.filter(row => row === 'not_held').length, outcomes.filter(row => row === 'unavailable').length], [4, 2], String(outcomes));
      assert.equal(lookupsOf(), 12);
      // The bound is released when a census ends: the next refused read gets its census.
      assert.equal(await read(), 'not_held');
    } finally { await source.close(); }
  });
  await test('both routes answer a definite 404 transaction_not_held without a retry hint; the rate limiter counts it as one request', async () => {
    const defaults = loadConfig();
    const config = { ...defaults, network: 'testnet' as const, initialHistoryTimeoutMs: 10000, rateLimitEnabled: true,
      rateLimitBuckets: Object.fromEntries(Object.keys(defaults.rateLimitBuckets).map(key => [key, { max: 3, windowMs: 60000 }])) as typeof defaults.rateLimitBuckets };
    const metadata = runtimeMetadataFixture(), headers = { 'x-tonswap-release': metadata.manifestHash! };
    const url = `/api/indexer/v1/accounts/${owner.address.toRawString()}/original-transactions`;
    const rpc = { method: 'getTransactions', params: { address: owner.address.toRawString(), limit: 1, lt: missing.lt, hash: missing.hash } };
    const serve = async (kinds: Peer[], run: (app: ReturnType<typeof fastify>) => Promise<void>) => {
      const { source } = pool(kinds);
      const app = fastify({ logger: false });
      registerRoutes(app, config, new IndexerService(config, new MemoryStore(config), source, loadOpcodes(), []), undefined, undefined, undefined, new RateLimiter(config), {}, metadata);
      await app.ready();
      try { await run(app); } finally { await app.close(); await source.close(); }
    };
    await serve(['located', 'located', 'mismatch'], async app => {
      for (const remaining of ['2', '1', '0']) {
        const rest = await app.inject({ method: 'GET', url, query: { limit: '1', ...missing }, headers });
        assert.equal(rest.statusCode, 404, rest.body);
        assert.deepEqual(rest.json(), { error: 'The chain does not hold this transaction.', code: 'transaction_not_held' });
        assert.equal(rest.headers['cache-control'], 'no-store'); assert.equal(rest.headers['retry-after'], undefined);
        assert.equal(rest.headers['x-ratelimit-remaining'], remaining);
      }
      const limited = await app.inject({ method: 'GET', url, query: { limit: '1', ...missing }, headers });
      assert.equal(limited.statusCode, 429); assert.equal(limited.json().code, 'rate_limited');
      for (const path of ['/jsonRPC', '/api/v2/jsonRPC']) {
        const answer = await app.inject({ method: 'POST', url: path, payload: { id: 'missing', jsonrpc: '2.0', ...rpc } });
        assert.equal(answer.statusCode, 404, answer.body);
        assert.deepEqual(answer.json(), { id: 'missing', jsonrpc: '2.0', ok: false, code: 404, error: 'transaction_not_held' });
        assert.equal(answer.headers['cache-control'], 'no-store'); assert.equal(answer.headers['retry-after'], undefined);
      }
    });
    // Every other failure keeps its status: one pruned peer leaves both routes at 503 with a retry hint.
    await serve(['located', 'mismatch', 'pruned'], async app => {
      const rest = await app.inject({ method: 'GET', url, query: { limit: '1', ...missing }, headers });
      assert.equal(rest.statusCode, 503); assert.equal(rest.json().code, 'upstream_unavailable'); assert.equal(rest.headers['retry-after'], '2');
      const answer = await app.inject({ method: 'POST', url: '/jsonRPC', payload: { id: 2, ...rpc } });
      assert.equal(answer.statusCode, 503); assert.deepEqual(answer.json(), { id: 2, jsonrpc: '2.0', ok: false, code: 503, error: 'upstream_unavailable' });
    });
  });
  await test('RPC and release-bound REST routes return original BOCs without reading summary caches', async () => {
    const config = { ...loadConfig(), network: 'testnet' as const, initialHistoryTimeoutMs: 10000 };
    const service = new IndexerService(config, new MemoryStore(config), makeSource(), loadOpcodes(), []);
    service.getTransactions = async () => { throw Error('summary cache is not evidence'); };
    service.getTransactionsByCursor = async () => { throw Error('summary cursor is not evidence'); };
    const metadata = runtimeMetadataFixture();
    const app = fastify({ logger: false }); registerRoutes(app, config, service, undefined, undefined, undefined, undefined, {}, metadata); await app.ready();
    try {
      for (const url of ['/jsonRPC', '/api/v2/jsonRPC']) {
        const response = await app.inject({ method: 'POST', url, payload: { id: 'original', jsonrpc: '2.0', method: 'getTransactions', params: { address: owner.address.toRawString(), limit: 999 } } });
        const body = response.json(); assert.equal(body.id, 'original'); assert.equal(body.ok, true); assert.equal(body.result.length, 50);
        body.result.forEach((row: any, index: number) => {
          const cell = Cell.fromBase64(row.data); const tx = loadTransaction(cell.beginParse());
          assert.ok(cell.equals(emitted[index].raw)); assert.equal(tx.lt.toString(), row.transaction_id.lt); assert.equal(tx.hash().toString('base64'), row.transaction_id.hash);
        });
      }
      const queriesBeforeInvalid = calls.length;
      const headsBeforeInvalid = accountReads;
      for (const badCursor of [{ lt: '', hash: '' }, { lt: 12 }, { lt: '0', hash: head.hash },
        { lt: (1n << 64n).toString(), hash: head.hash }]) {
        const response = await app.inject({ method: 'POST', url: '/jsonRPC',
          payload: { method: 'getTransactions', params: { address: owner.address.toRawString(), ...badCursor } } });
        assert.equal(response.statusCode, 400);
        assert.equal(response.json().ok, false);
      }
      assert.equal(accountReads, headsBeforeInvalid);
      assert.equal(calls.length, queriesBeforeInvalid);
      const url = `/api/indexer/v1/accounts/${owner.address.toRawString()}/original-transactions`;
      const headers = { 'x-tonswap-release': metadata.manifestHash! };
      const start = page[15];
      const query = { limit: '8', lt: start.lt, hash: start.hash };
      const result = await app.inject({ method: 'GET', url, query, headers });
      assert.equal(result.statusCode, 200);
      assert.equal(result.headers['x-tonswap-release'], metadata.manifestHash);
      assert.equal(result.headers['cache-control'], 'no-store');
      assert.deepEqual(result.json().map((tx: { data: string }) => tx.data), page.slice(15, 23).map(tx => tx.rawBoc));
      const first = await app.inject({ method: 'GET', url, query: { limit: '1' }, headers });
      assert.equal(first.json()[0].data, head.rawBoc);
      const wrongRelease = await app.inject({ method: 'GET', url, query, headers: { 'x-tonswap-release': 'b'.repeat(64) } });
      assert.equal(wrongRelease.statusCode, 409);
      const invalidQueries: Record<string, string>[] = [{ lt: start.lt }, { hash: start.hash },
        { lt: start.lt, hash: '?' }, { lt: (1n << 64n).toString(), hash: start.hash }, { limit: '51' }];
      for (const invalid of invalidQueries) {
        const rejected = await app.inject({ method: 'GET', url, query: { limit: '1', ...invalid }, headers });
        assert.equal(rejected.statusCode, 400);
      }
    } finally { await app.close(); }
  });
  await test('HTTP evidence failure cannot return ok:true summary rows', async () => {
    const config = loadConfig();
    const service = new IndexerService(config, new MemoryStore(config), makeSource(async () => [{ ...head, rawBoc: undefined }]), loadOpcodes(), []);
    const app = fastify({ logger: false }); registerRoutes(app, config, service); await app.ready();
    try {
      const response = await app.inject({ method: 'POST', url: '/jsonRPC', payload: { id: 1, method: 'getTransactions', params: { address: owner.address.toRawString(), lt: head.lt, hash: head.hash } } });
      assert.equal(response.json().ok, false); assert.equal(response.json().result, undefined);
    } finally { await app.close(); }
  });
  console.log(`${checks} original transaction evidence checks passed (authentic local sandbox transactions; no live-chain success claim).`);
}

if (require.main === module) runTransactionEvidenceTests().catch((error) => { console.error(error); process.exitCode = 1; });

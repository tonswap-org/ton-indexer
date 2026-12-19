import assert from 'node:assert/strict';
import test from 'node:test';
import { Address } from '@ton/core';
import Fastify from 'fastify';
import { registerRoutes } from '../api/routes';
import { loadConfig } from '../config';
import { createLiteChainSource } from '../data/liteClientSource';
import { IndexerService } from '../indexerService';
import { MemoryStore } from '../store/memoryStore';
import { loadOpcodes } from '../utils/opcodes';
import { FakeLiteEngine, masterAnswer } from './support/fakeLiteEngine';
import { constantGetterCode, getterWorld } from './support/getterWorld';
import { TEST_TRUST } from './support/signedChain';

const address = '0:' + 'a'.repeat(64);
const methods = ['getAddressInformation', 'getAddressBalance', 'runGetMethod'];
async function atMount(url: string, run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const f = fixture(url), now = Date.now;
  Date.now = () => f.clock.now;
  try { await run(f); } finally { Date.now = now; await f.close(); }
}

function fixture(url: string) {
  const clock = { now: Date.now() };
  const start = Math.floor(clock.now / 1000);
  // The account's get-method answers with the sequence number of the block whose state it runs on.
  const blocks = [100, 101].map((n, i) => {
    const time = start + 2 * i;
    return { time, ...getterWorld({ seqno: n, utime: time, shardSeqno: n - 20, shardUtime: time - 8,
      accounts: [{ address: Address.parse(address), code: constantGetterCode([{ type: 'int', value: BigInt(n) }]), balance: 0n }] }) };
  });
  let tip = 0, staleReply = false, wrongFile = false, readElapsedMs = 0;
  let badHeader: 'identity' | 'proof' | undefined;
  const reads: number[] = [], pruned = new Set<number>();
  const peer = new FakeLiteEngine(async req => {
    if (req.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(blocks[tip].master);
    const requested = blocks.find(b => b.master.id.seqno === req.id.seqno);
    if (!requested) throw Error('block unavailable');
    const b = staleReply ? blocks[0] : requested;
    if (req.kind === 'liteServer.lookupBlock') return {
      id: badHeader === 'identity' ? blocks[tip].master.id : b.master.id,
      headerProof: badHeader === 'proof' ? blocks[tip].master.headerProof : b.master.headerProof,
    };
    // The account state read is the read at a block (get-methods run on it); the configuration proof is per key-block epoch.
    if (req.kind === 'liteServer.getAccountState') { reads.push(req.id.seqno); clock.now += readElapsedMs; }
    if (pruned.has(req.id.seqno)) throw Error('block state pruned');
    const answer = b.answer({ ...req, id: b.master.id }) as object | undefined;
    if (answer === undefined) throw Error('unexpected query ' + req.kind);
    return wrongFile ? { ...answer, id: { ...b.master.id, fileHash: Buffer.alloc(32, 42) } } : answer;
  });
  const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }],
    logger: { info() {}, debug() {}, error() {}, warn() {} }, engineFactory: () => peer });
  const app = Fastify(), config = loadConfig();
  registerRoutes(app, config, new IndexerService(config, new MemoryStore(config), source, loadOpcodes(), []),
    undefined, undefined, undefined, undefined, undefined, undefined, { source });
  const call = (method: string, seqno?: unknown) => app.inject({ method: 'POST', url, payload: { id: 17, method,
    params: { address, ...(method === 'runGetMethod' ? { method: 'seqno', stack: [] } : {}), ...(seqno === undefined ? {} : { seqno }) } } });
  const check = (res: Awaited<ReturnType<typeof call>>, index: number, method: string) => {
    assert.equal(res.statusCode, 200, res.body);
    const { result } = res.json(), { master: { id }, time } = blocks[index];
    assert.deepEqual(result.block_id, { '@type': 'ton.blockIdExt', workchain: -1, shard: id.shard, seqno: id.seqno,
      root_hash: id.rootHash.toString('base64'), file_hash: id.fileHash.toString('base64') });
    assert.equal(result.sync_utime, time);
    assert.equal(res.headers['cache-control'], 'no-store');
    if (method === 'runGetMethod') assert.deepEqual(result.stack, [['num', String(id.seqno)]]);
    else {
      assert.equal(result.balance, '0');
      if (method === 'getAddressInformation') assert.equal(result.shard_utime, time - 8);
    }
  };
  return { clock, call, check, reads, advance() { tip = 1; clock.now += 2000; }, serveOld() { staleReply = true; },
    prune(seqno: number) { pruned.add(seqno); }, corruptFileHash() { wrongFile = true; },
    setReadElapsed(ms: number) { readElapsedMs = ms; },
    corruptHeader(kind: 'identity' | 'proof') { badHeader = kind; },
    close: async () => { await app.close(); await source.close(); } };
}

for (const url of ['/jsonRPC', '/api/v2/jsonRPC']) {
  test(url + ' selects one complete block across a moving head', () => atMount(url, async f => {
    const first = await f.call('runGetMethod');
    f.advance();
    const latest = await f.call('getAddressInformation');
    const pinned = await Promise.all(methods.map(m => f.call(m, 100)));
    assert.deepEqual(f.reads.slice(0, 2), [100, 101]);
    assert(f.reads.length >= 4 && f.reads.slice(2).every(seqno => seqno === 100));
    f.check(first, 0, 'runGetMethod'); f.check(latest, 1, 'getAddressInformation');
    pinned.forEach((r, i) => f.check(r, 0, methods[i]));
    const mixed = await Promise.all([100, 101].map(seqno => f.call('runGetMethod', seqno)));
    mixed.forEach((answer, index) => f.check(answer, index, 'runGetMethod'));
    f.check(await f.call('runGetMethod'), 1, 'runGetMethod');
  }));
  test(url + ' refuses an unavailable sequence before executing at the tip', () => atMount(url, async f => {
    for (const method of methods) for (const seqno of [99, 102]) {
      const res = await f.call(method, seqno);
      assert.equal(res.statusCode, 503, res.body); assert.equal(res.json().result, undefined);
      assert.equal(res.headers['cache-control'], 'no-store');
    }
    assert.deepEqual(f.reads, []);
  }));
  for (const method of methods) test(url + ' refuses a pruned block after a successful ' + method, () => atMount(url, async f => {
    f.advance();
    f.check(await f.call(method, 100), 0, method);
    f.prune(100);
    const answer = await f.call(method, 100);
    assert.equal(answer.statusCode, 503, answer.body); assert.equal(answer.json().result, undefined);
    assert(f.reads.length > 1 && f.reads.every(seqno => seqno === 100));
  }));
  test(url + ' refuses stale account and getter replies', () => atMount(url, async f => {
    for (const m of methods) assert.equal((await f.call(m)).statusCode, 200);
    f.advance(); f.serveOld();
    for (const m of methods) {
      const res = await f.call(m, 101); assert.equal(res.statusCode, 503, res.body); assert.equal(res.json().result, undefined);
    }
    assert.equal(f.reads.filter(seqno => seqno === 101).length, methods.length);
  }));
  test(url + ' refuses a reply with the right seqno and root but a different file hash', () => atMount(url, async f => {
    f.corruptFileHash();
    for (const method of methods) {
      const answer = await f.call(method, 100);
      assert.equal(answer.statusCode, 503, answer.body); assert.equal(answer.json().result, undefined);
    }
  }));
  test(url + ' refuses a substituted historical header identity', () => atMount(url, async f => {
    f.advance(); f.corruptHeader('identity');
    for (const method of methods) {
      const answer = await f.call(method, 100);
      assert.equal(answer.statusCode, 503, answer.body); assert.equal(answer.json().result, undefined);
    }
    assert.deepEqual(f.reads, []);
  }));
  // The block and its time come from the proof that it is an ancestor of the head, never from the header a
  // lookup answers with: another block's header there changes nothing.
  test(url + ' takes nothing from a substituted historical header proof', () => atMount(url, async f => {
    f.advance(); f.corruptHeader('proof');
    for (const method of methods) f.check(await f.call(method, 100), 0, method);
  }));
  test(url + ' an expired block cannot be served out of the one-second head cache', () => atMount(url, async f => {
    f.clock.now = Math.floor(f.clock.now / 1000) * 1000 + 30_900;
    assert.equal((await f.call('runGetMethod')).statusCode, 200);
    f.clock.now += 200;
    for (const method of methods) {
      const answer = await f.call(method);
      assert.equal(answer.statusCode, 503, answer.body); assert.equal(answer.json().result, undefined);
    }
  }));
  test(url + ' checks unpinned freshness at completion and permits an explicit old block', () => atMount(url, async f => {
    f.clock.now = Math.floor(f.clock.now / 1000) * 1000 + 30_900;
    f.setReadElapsed(200);
    const answer = await f.call('runGetMethod');
    assert.equal(answer.statusCode, 503, answer.body); assert.equal(answer.json().result, undefined);
    f.advance();
    f.check(await f.call('runGetMethod', 100), 0, 'runGetMethod');
  }));
  test(url + ' refuses malformed selectors before a chain read', () => atMount(url, async f => {
    for (const m of methods) for (const seqno of [null, '100', 0, -1, 1.5, 0x100000000, {}]) {
      const res = await f.call(m, seqno); assert.equal(res.statusCode, 400, res.body); assert.equal(res.json().result, undefined);
    }
    assert.deepEqual(f.reads, []);
  }));
  test(url + ' methods without block selection refuse an explicit selector', () => atMount(url, async f => {
    for (const method of ['getMasterchainInfo', 'getTransactions', 'sendBoc', 'sendBocReturnHash']) {
      const answer = await f.call(method, 99);
      assert.equal(answer.statusCode, 400, answer.body); assert.equal(answer.json().result, undefined);
    }
    assert.deepEqual(f.reads, []);
  }));
}

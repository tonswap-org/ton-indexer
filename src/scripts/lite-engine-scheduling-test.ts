import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { TLFunction } from 'ton-tl';
import { BoundedLiteEngine, BoundedLiteQueryError, LiteServerAnswerError, answeredUnavailable } from '../data/boundedLiteEngine';
import { createLiteChainSource } from '../data/liteClientSource';
import { FakeLiteEngine, masterAnswer, proofBlock, proofMasterchain } from './support/fakeLiteEngine';
import { startOnHeldClock } from './support/testClock';
import { TEST_TRUST } from './support/signedChain';

const method: TLFunction<{ kind?: string }, number> = { encodeRequest() {}, decodeResponse: r => r.readInt32() };
const history = { kind: 'liteServer.getTransactions' };

async function refusalAfterTransportFailure() {
  const peer = new FakeLiteEngine(async () => { throw Error('socket reset'); });
  const engine = new BoundedLiteEngine([peer], { timeoutMs: 500, attemptTimeoutMs: 100, maxAttempts: 1 });
  try {
    // Each query must reach the peer, so each starts on a held clock: a host stall longer than the 500 ms budget
    // before the first request rightly ends a query without asking.
    await assert.rejects(startOnHeldClock(() => engine.query(method, history)), BoundedLiteQueryError);
    peer.handler = async () => { throw new LiteServerAnswerError(-400, 'lt not in db'); };
    await assert.rejects(startOnHeldClock(() => engine.query(method, history)), answeredUnavailable);
    assert.equal(engine.health()[0].failures, 1, 'an error answer preserves existing transport debt');
    peer.handler = async () => 1;
    assert.equal(await startOnHeldClock(() => engine.query(method, history)), 1);
    assert.equal(engine.health()[0].failures, 0, 'a served request restores health');
  } finally { engine.close(); }
}

async function censusBudget() {
  // A census asks its peer once, so that request gets the whole query budget and not one attempt's. The check reads
  // the budget handed to the peer: an answer timed between the attempt and query budgets raced the host, since a
  // stall between the engine's reading of the deadline and of the time left before it left less than the answer's
  // time. The query starts on a held clock (the cases running beside this one keep the host's time). The peer
  // refuses its first probe at once and never answers the later ones, so their short deadlines expire whatever the
  // host's speed.
  let answers = true;
  const peer = new FakeLiteEngine(async () => {
    if (!answers) return new Promise(() => {});
    throw new LiteServerAnswerError(-400, 'transaction hash mismatch');
  });
  const engine = new BoundedLiteEngine([peer], { timeoutMs: 400, attemptTimeoutMs: 50, maxAttempts: 3 });
  try {
    await assert.rejects(startOnHeldClock(() => engine.query(method, history, { peer: 0 })), answeredUnavailable,
      'the selected peer returns its own answer');
    assert.equal(peer.requests[0].options.timeout, 400, 'the selected peer has the whole census budget to answer');
    answers = false;
    for (let i = 0; i < 2; i++) {
      await assert.rejects(engine.query(method, history, { peer: 0, timeout: 25 }),
        err => err instanceof BoundedLiteQueryError && err.timedOut);
    }
    assert.equal(peer.requests.length, 3, 'each census issues exactly one wire attempt per probe');
    assert.equal(engine.health()[0].failures, 0, 'census deadlines do not debit the shared breaker');
    assert.equal(engine.health()[0].open, false);
  } finally { engine.close(); }
}

async function concurrentAdmission() {
  const peers = Array.from({ length: 4 }, () => new FakeLiteEngine(async () => { await delay(20); return 9; }));
  const engine = new BoundedLiteEngine(peers);
  try {
    const results = await Promise.all(Array.from({ length: 32 }, () => engine.query(method, {})));
    assert.deepEqual(results, Array(32).fill(9));
    assert.deepEqual(peers.map(p => p.maximumActive), [4, 4, 4, 4],
      'two simultaneous 16-call batches fit bounded peer lanes');
    assert.equal(peers.reduce((n, p) => n + p.requests.length, 0), 32);
    assert(engine.health().every(p => !p.open && p.failures === 0));
  } finally { engine.close(); }
}

async function queuedReadOnCircuitReentry() {
  let release!: () => void;
  const busy = new Promise<void>(resolve => { release = resolve; });
  const a = new FakeLiteEngine(async () => { await busy; return 1; });
  const b = new FakeLiteEngine(async () => { throw Error('socket reset'); });
  a.ready = false;
  const engine = new BoundedLiteEngine([a, b], { maxAttempts: 1, timeoutMs: 6_000, attemptTimeoutMs: 5_000 });
  const active: Promise<number>[] = [];
  try {
    for (let i = 0; i < 2; i++) await assert.rejects(engine.query(method, history), BoundedLiteQueryError);
    assert(engine.health()[1].open);
    b.handler = async () => 2;
    a.ready = true; a.emit('ready');
    for (let i = 0; i < 4; i++) active.push(engine.query(method, history, { peer: 0 }));
    assert.equal(a.active, 4);
    assert.equal(await engine.query(method, history, { timeout: 4_500 }), 2);
    assert.equal(a.active, 4);
    assert.equal(b.requests.length, 3, 'one half-open probe serves the queued caller');
  } finally { release(); await Promise.allSettled(active); engine.close(); }
}

async function waitingForCapacity() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const peer = new FakeLiteEngine(async () => { await gate; return 5; });
  const engine = new BoundedLiteEngine([peer]);
  const abort = new AbortController();
  try {
    const active = Promise.all(Array.from({ length: 4 }, () => engine.query(method, {})));
    const stopped = assert.rejects(engine.query(method, {}, { signal: abort.signal }), error => error === abort.signal.reason);
    const expired = assert.rejects(engine.query(method, {}, { timeout: 50 }),
      error => error instanceof BoundedLiteQueryError && error.timedOut && error.attempts.length === 0);
    const send = engine.query(method, { kind: 'liteServer.sendMessage' });
    const waiting = Promise.all(Array.from({ length: 29 }, () => engine.query(method, {})));
    await assert.rejects(engine.query(method, {}), error => error instanceof BoundedLiteQueryError && !error.timedOut && !error.attempts.length);
    abort.abort();
    await Promise.all([stopped, expired]);
    assert.equal(peer.requests.length, 4, 'a cancelled or expired waiter never reaches the wire');
    release();
    await Promise.all([active, send, waiting]);
    assert.equal(peer.maximumActive, 4);
    assert.equal(peer.requests.length, 34);
    assert.equal(peer.requests.filter(x => x.request.kind === 'liteServer.sendMessage').length, 1);
    assert.equal(engine.health()[0].failures, 0);
  } finally { release(); abort.abort(); engine.close(); }
}

async function hedgeCapacity() {
  const peers = Array.from({ length: 6 }, () => new FakeLiteEngine(async () => new Promise(() => {})));
  const engine = new BoundedLiteEngine(peers);
  const abort = new AbortController();
  const work = Promise.allSettled(Array.from({ length: 12 }, () => engine.query(method, {}, { signal: abort.signal })));
  try {
    await delay(900);
    assert.equal(peers.reduce((n, p) => n + p.requests.length, 0), 12 + 8, 'at most eight global hedges');
    assert(peers.every(p => p.maximumActive <= 4), 'hedges reserve peer capacity too');
  } finally { abort.abort(); await work; engine.close(); }
  assert(peers.every(p => p.active === 0));
}

async function retryCapacity() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const failed = new FakeLiteEngine(async () => { throw Error('connection reset'); });
  const healthy = new FakeLiteEngine(async () => { await gate; return 3; });
  const engine = new BoundedLiteEngine([failed, healthy]);
  try {
    const held = Promise.all(Array.from({ length: 4 }, () => engine.query(method, {}, { peer: 1 })));
    const retry = engine.query(method, {});
    await delay(20);
    assert.equal(failed.requests.length, 1);
    assert.equal(healthy.requests.length, 4, 'the retry waits for the healthy peer to have capacity');
    release();
    assert.equal(await retry, 3); await held;
    assert.equal(healthy.maximumActive, 4);
    assert.equal(healthy.requests.length, 5);
  } finally { release(); engine.close(); }
}

async function freshLaneWhileSharedIsFull() {
  const shard = proofBlock(80, 1700000100), mc = proofMasterchain(100, 1700000101, shard);
  const at = { workchain: -1, shard: mc.id.shard, seqno: mc.id.seqno, rootHashHex: mc.id.rootHash.toString('hex'),
    fileHashHex: mc.id.fileHash.toString('hex'), utime: 1700000101 };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const lanes: FakeLiteEngine[] = [];
  const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger: { info() {}, debug() {}, warn() {}, error() {} },
    peers: [{ host: 'unused', port: 1000, publicKey: Buffer.alloc(32, 1) }], engineFactory() {
      const shared = lanes.length === 0;
      const lane = new FakeLiteEngine(async req => {
        if (req.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(mc);
        if (shared) await gate;
        return { id: req.id, shardblk: shard.id, state: Buffer.alloc(0), proof: shard.proof, shardProof: mc.proof };
      });
      lanes.push(lane);
      return lane;
    } });
  // Get-methods of sixteen (absent) accounts: each one proven account read.
  const calls = Array.from({ length: 16 }, (_, i) => ({ kind: 'getter' as const, address: '0:' + (i + 1).toString(16).padStart(64, '0'), method: 'sample' + i, args: [] }));
  const background = source.read(calls, { at });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(lanes[0].active, 4);
    assert.equal((await source.read(calls, { lane: 'fresh', at })).results.length, 16);
    assert.deepEqual(lanes.map(p => p.maximumActive), [4, 4]);
    assert.equal(lanes[0].active, 4, 'fresh work completes while all four shared slots remain occupied');
  } finally { release(); try { await background; } finally { await source.close(); } }
}

export async function liteEngineSchedulingTests() {
  const cases = [refusalAfterTransportFailure, censusBudget, concurrentAdmission, waitingForCapacity, queuedReadOnCircuitReentry,
    hedgeCapacity, retryCapacity, freshLaneWhileSharedIsFull];
  const results = await Promise.allSettled(cases.map(test => test()));
  for (const [i, r] of results.entries()) console.log(cases[i].name, r.status === 'fulfilled' ? 'passed' : r.reason);
  assert(results.every(r => r.status === 'fulfilled'), 'wire scheduling regressions failed');
}
if (require.main === module) liteEngineSchedulingTests().catch(error => { console.error(error); process.exitCode = 1; });

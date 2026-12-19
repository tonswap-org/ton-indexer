import assert from 'node:assert/strict';
import { Blockchain } from '@ton/sandbox';
import { Functions } from 'ton-lite-client/dist/schema';
import { ChainReadError, TransactionNotHeldError } from '../data/dataSource';
import { createLiteChainSource } from '../data/liteClientSource';
import { BoundedLiteEngine, BoundedLiteQueryError, LiteServerAnswerError } from '../data/boundedLiteEngine';
import { FakeLiteEngine } from './support/fakeLiteEngine';
import { TEST_TRUST } from './support/signedChain';

export async function exactReadAdmissionTest() {
  const chain = await Blockchain.create();
  const owner = await chain.treasury('exact-read-admission');
  const [tx] = await chain.getTransactions(owner.address, { limit: 1 });
  const held = { ids: [{ workchain: 0 }], transactions: tx.raw.toBoc() };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const engine = new FakeLiteEngine(async request => {
    assert.equal(request.kind, 'liteServer.getTransactions');
    await gate;
    return held;
  });
  const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST,
    peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32, 1) }],
    logger: { info() {}, debug() {}, warn() {}, error() {} }, engineFactory: () => engine });
  const read = (definiteAbsence: boolean, signal?: AbortSignal) => source.getTransactions(owner.address.toRawString(),
    1, String(tx.lt), tx.raw.hash().toString('base64'), { definiteAbsence, signal });
  const code = (name: string) => (error: unknown) => error instanceof ChainReadError && error.code === name;
  try {
    const abort = new AbortController();
    const cancelled = assert.rejects(read(true, abort.signal), code('upstream_timeout'));
    const admitted = Promise.all([read(true), read(true), read(true)]);
    const excess = Promise.allSettled([read(true), read(true)]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(engine.requests.length, 4, 'only four initial exact reads reach a peer');
    assert((await excess).every(r => r.status === 'rejected' && code('upstream_unavailable')(r.reason)));
    const ordinary = read(false);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(engine.requests.length, 4, 'ordinary history waits for capacity on the same peer');
    abort.abort();
    await cancelled;
    const replacement = read(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(engine.requests.length, 5, 'an ordinary history read takes the freed wire slot');
    release();
    for (const page of [...await admitted, await ordinary, await replacement, await read(true)])
      assert.equal(page[0].rawBoc, tx.raw.toBoc().toString('base64'));
    engine.handler = async () => { throw new LiteServerAnswerError(-400, 'lt not in db'); };
    for (let i = 0; i < 6; i++) {
      const before: number = engine.requests.length;
      await assert.rejects(read(true), code('upstream_unavailable'));
      assert.equal(engine.requests.length, before + 2, 'unavailable census releases its slot for the next caller');
    }
  } finally { release(); await source.close(); }
  await targetedCapacityDeadline();
  await expiredCensusVote(owner.address.toRawString(), String(tx.lt), tx.raw.hash(), held);
  await disconnectedPeersAtQueueLimit(owner.address.toRawString(), String(tx.lt));
  console.log('Exact reads release their admission slots after success, abort and unavailable history. An unsent census vote stays unknown at either deadline.');
}

async function disconnectedPeersAtQueueLimit(address: string, lt: string) {
  const peers = Array.from({ length: 36 }, (_, i) => {
    const peer = new FakeLiteEngine(async () => { throw new LiteServerAnswerError(-400, 'transaction hash mismatch'); });
    if (i >= 3) peer.close();
    return peer;
  });
  let census: Record<string, unknown> | undefined;
  const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST,
    peers: peers.map((_, i) => ({ host: '127.0.0.1', port: i + 1, publicKey: Buffer.alloc(32, i + 1) })),
    logger: { info(message, fields) { if (message === 'exact transaction census') census = fields; },
      warn() {}, debug() {}, error() {} }, engineFactory: peer => peers[peer.port - 1] });
  try {
    await assert.rejects(source.getTransactions(address, 1, lt, Buffer.alloc(32).toString('base64'), { definiteAbsence: true }), TransactionNotHeldError);
    assert.equal(census?.unknown, 0);
    assert.equal(census?.unreachable, 33);
  } finally { await source.close(); }
}

async function expiredCensusVote(address: string, lt: string, original: Buffer, held: { ids: { workchain: number }[]; transactions: Buffer }) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const deadline = new AbortController();
  const missing = Buffer.from(original);
  missing[0] ^= 1;
  let mismatches = 0, unsent = 0;
  const peers = Array.from({ length: 4 }, (_, index) => {
    const peer = new FakeLiteEngine(async request => {
      if (index === 3) { assert(request.hash.equals(original)); await gate; return held; }
      // Three initial refusals start the census. At the fourth refusal its
      // votes are in flight and its fourth peer is queued behind four reads.
      if (++mismatches === 4) setImmediate(() => deadline.abort(new ChainReadError('upstream_timeout')));
      throw new LiteServerAnswerError(-400, 'transaction hash mismatch');
    });
    peer.ready = index === 3;
    return peer;
  });
  const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST,
    peers: peers.map((_, i) => ({ host: '127.0.0.1', port: i + 1, publicKey: Buffer.alloc(32, i + 1) })),
    logger: { info(message, fields) { if (message === 'exact transaction census') unsent = Number(fields?.unknown); },
      warn() {}, debug() {}, error() {} }, engineFactory: peer => peers[peer.port - 1] });
  const background = Array.from({ length: 4 }, () => source.getTransactions(address, 1, lt, original.toString('base64')));
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(peers[3].active, 4);
    for (const peer of peers.slice(0, 3)) { peer.ready = true; peer.emit('ready'); }
    await assert.rejects(source.getTransactions(address, 1, lt, missing.toString('base64'),
      { definiteAbsence: true, signal: deadline.signal }), (error: unknown) => error instanceof ChainReadError && error.code === 'upstream_unavailable');
    assert.equal(mismatches, 6);
    assert.equal(unsent, 1, 'the census deadline omitted a reachable peer waiting for local capacity');
    assert.equal(peers[3].requests.length, 4);
  } finally { release(); await Promise.allSettled(background); await source.close(); }
}

/** Either the probe budget or its enclosing census can expire before the wire slot opens. */
async function targetedCapacityDeadline() {
  const peer = new FakeLiteEngine();
  const engine = new BoundedLiteEngine([peer]);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  peer.handler = async () => { await held; return { now: 1 }; };
  const ask = (options: { timeout?: number; signal?: AbortSignal }) => engine.query(
    Functions.liteServer_getTime, { kind: 'liteServer.getTime' }, { peer: 0, ...options });
  const occupied = Array.from({ length: 4 }, () => ask({}));
  try {
    assert.equal(peer.active, 4);
    const omitted = (error: unknown) => error instanceof BoundedLiteQueryError && error.attempts.length === 0
      && 'capacityLimited' in error && error.capacityLimited === true;
    await assert.rejects(ask({ timeout: 30 }), omitted, 'expiry in the local queue must leave the peer vote unknown');
    await assert.rejects(ask({ signal: AbortSignal.timeout(30) }), omitted, 'the enclosing census can expire first');
    assert.equal(peer.requests.length, 4);
  } finally { release(); await Promise.allSettled(occupied); engine.close(); }
}
if (require.main === module) exactReadAdmissionTest().catch(error => { console.error(error); process.exitCode = 1; });

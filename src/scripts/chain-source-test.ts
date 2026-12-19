import assert from 'node:assert/strict';
import { Address, beginCell, type TupleItem } from '@ton/core';
import { setTimeout as delay } from 'node:timers/promises';
import { createLiteChainSource } from '../data/liteClientSource';
import { ChainReadError, type ChainHead } from '../data/dataSource';
import { HeadTracker } from '../data/headTracker';
import { FakeLiteEngine, masterAnswer, proofBlock, provenBlock } from './support/fakeLiteEngine';
import { getterWorld } from './support/getterWorld';
import { TEST_TRUST } from './support/signedChain';

const currentTime = 1_700_000_100;
const logger = { info() {}, debug() {}, error() {}, warn() {} };
const address = `0:${'a'.repeat(64)}`;
// The account's get-methods all refuse (exit code 3001) with their arguments, as a tuple, for the exception argument:
// DROP the method id, DEPTH TUPLEVAR, 3001 THROWARGANY.
const deniedCode = beginCell().storeBuffer(Buffer.from('30686f80810bb9f2f1', 'hex')).endCell();
const world = getterWorld({ accounts: [{ address: Address.parse(address), code: deniedCode, balance: 0n }],
  seqno: 100, utime: currentTime, shardSeqno: 80, shardUtime: currentTime - 1 });
const mc = world.master, at = world.head;
function answer(req: any): unknown {
  const honest = world.answer(req);
  if (honest === undefined) throw new Error(`unexpected wire ${req.kind}`);
  return honest;
}
const sourceFor = (...engines: FakeLiteEngine[]) => createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger,
  peers: engines.map((_, port) => ({ host: '127.0.0.1', port: 1000 + port, publicKey: Buffer.alloc(32) })),
  engineFactory: peer => engines[peer.port - 1000] });
const code = (name: string) => (error: unknown) => error instanceof ChainReadError && error.code === name;

async function main() {
  let created = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Network discovery forbidden'); };
  const lazy = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger, peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }],
    engineFactory: () => { created++; return new FakeLiteEngine(async req => answer(req)); } });
  try {
    assert.equal(created, 0); assert.equal(lazy.health().peersReady, 0); await lazy.head();
    assert.equal(created, 2, 'first use opens one engine per lane, so the fresh lane is connected before the first user read');
  }
  finally { globalThis.fetch = originalFetch; await lazy.close(); }

  // Indexing failures bench a peer only on the shared lane; a user's current read keeps reaching it.
  let failGetters = true;
  const benchable = new FakeLiteEngine(async req => {
    if (failGetters && req.kind === 'liteServer.getAccountState') throw new Error('peer unavailable');
    return answer(req);
  });
  const laned = sourceFor(benchable);
  try {
    await assert.rejects(laned.runGetMethod(address, 'indexing', [], { at }), code('upstream_unavailable'));
    failGetters = false;
    await assert.rejects(laned.runGetMethod(address, 'indexing', [], { at }), code('upstream_unavailable'),
      'the shared lane circuit is open after its failures');
    const fresh = await laned.read([{ kind: 'getter', address, method: 'x', args: [] }], { at, lane: 'fresh' });
    assert.equal(fresh.results.length, 1, 'the fresh lane still reaches the peer the shared lane benched');
    const health = laned.health();
    assert.equal(health.peersReady, 0, 'a lane left without peers reads as unhealthy while the other lane serves');
    assert.deepEqual(health.peers.map(row => [row.open, row.failures > 0]), [[true, true]], 'the shared lane failure still shows');
  } finally { await laned.close(); }

  const tracker = new HeadTracker();
  assert.equal(tracker.accept(provenBlock(mc)).seqno, 100);
  assert.throws(() => tracker.accept(provenBlock(proofBlock(99, currentTime - 1, -1))));
  assert.throws(() => tracker.accept(provenBlock(proofBlock(100, currentTime + 1, -1))));
  assert.throws(() => tracker.accept(provenBlock(proofBlock(101, 0, -1))));
  assert.throws(() => tracker.accept(masterAnswer(proofBlock(101, currentTime + 1, -1)) as never), 'a peer\'s word is not a proven block');
  assert.equal(tracker.current()!.seqno, 100);
  assert.equal(new HeadTracker(() => { throw new Error('observer failed'); }).accept(provenBlock(mc)).seqno, 100);

  let firstHead = mc;
  const lagging = new FakeLiteEngine(async req => req.kind === 'liteServer.getMasterchainInfoExt' ? masterAnswer(firstHead) : answer(req));
  const current = new FakeLiteEngine(async req => req.kind === 'liteServer.getMasterchainInfoExt' ? masterAnswer(proofBlock(101, currentTime + 1, -1)) : answer(req));
  const monotonic = sourceFor(lagging, current);
  try {
    assert.equal((await monotonic.head()).seqno, 100);
    firstHead = proofBlock(99, currentTime - 1, -1);
    await delay(1_010);
    assert.equal((await monotonic.head()).seqno, 101, 'lagging first answer is skipped');
    assert.equal(monotonic.health().head!.seqno, 101);
  } finally { await monotonic.close(); }

  const peer = new FakeLiteEngine(async req => answer(req)), fallback = new FakeLiteEngine(async () => { throw new Error('a VM denial must not fail over'); });
  const source = sourceFor(peer, fallback);
  try {
    const cell = beginCell().storeUint(7, 8).endCell();
    const args: TupleItem[] = [{ type: 'slice', cell }, { type: 'cell', cell }];
    const result = await source.runGetMethod(address, 'denied', args, { at });
    assert.equal(result.exitCode, 3001);
    const [denial] = result.stack;
    assert.ok(result.stack.length === 1 && denial.type === 'tuple' && denial.items.length === 2 && denial.items[0].type === 'slice' && denial.items[1].type === 'cell'
      && denial.items[0].cell.equals(cell) && denial.items[1].cell.equals(cell), 'the arguments reach the get-method exactly, in order and kind');
    assert.equal(fallback.requests.length, 0);
    const call = peer.requests.find(row => row.request.kind === 'liteServer.getAccountState')!;
    assert.equal(call.options.awaitSeqno, 100);
    assert.equal(peer.requests.filter(row => row.request.kind === 'liteServer.runSmcMethod').length, 0, 'no lite server runs the get-method');
    const account = await source.getAccountState(address, { at });
    assert.equal(account.anchor!.genUtime, currentTime - 1);
    assert.equal(account.anchor!.shardBlock.seqno, 80);
    assert.deepEqual(account.sourceMasterchain, at);
    assert.notEqual(account.sourceMasterchain, at, 'Account source context cannot alias the caller head');
    assert.equal(account.sourceMasterchain!.seqno, 100, 'Masterchain context is independent of shard sequence');
    assert.equal(account.balance, '0');
    const batch = await source.read([{ kind: 'account', address }, { kind: 'getter', address, method: 'x', args: [] }], { at });
    assert.deepEqual(batch.head, at);
    assert.equal(batch.results.length, 2);
  } finally { await source.close(); }

  const wrong = new FakeLiteEngine(async req => ({ ...(answer(req) as object), id: proofBlock(99, currentTime - 1, -1).id }));
  const badSource = sourceFor(wrong);
  try { await assert.rejects(badSource.getAccountState(address, { at }), code('upstream_unavailable')); }
  finally { await badSource.close(); }

  const hung = new FakeLiteEngine(async () => new Promise(() => {}));
  const hanging = sourceFor(hung);
  try {
    const controller = new AbortController();
    const reads = [hanging.runGetMethod(address, 'hang', [], { at, signal: controller.signal }),
      hanging.runGetMethod(address, 'hang', [], { at, signal: controller.signal })];
    await delay(20);
    assert.equal(hung.requests.length, 1, 'same block/getter joins one flight');
    controller.abort();
    for (const read of reads) await assert.rejects(read, code('upstream_timeout'));
    await delay(0);
    assert.equal(hung.active, 0, 'aborting removes the real pending fake wire query');
    const next = hanging.runGetMethod(address, 'hang', [], { at, signal: AbortSignal.timeout(30) });
    await assert.rejects(next, code('upstream_timeout'));
    assert.equal(hung.requests.length, 2, 'a timed-out flight cannot poison the next request');
    assert.equal(hung.maximumActive, 1);
  } finally { await hanging.close(); }

  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const sharedPeer = new FakeLiteEngine(async req => { await blocked; return answer(req); });
  const sharedSource = sourceFor(sharedPeer);
  try {
    const first = new AbortController();
    const cancelled = sharedSource.runGetMethod(address, 'shared', [], { at, signal: first.signal });
    const live = sharedSource.runGetMethod(address, 'shared', [], { at });
    await delay(10); first.abort();
    await assert.rejects(cancelled, code('upstream_timeout'));
    assert.equal(sharedPeer.active, 1, 'one caller cancellation leaves another subscriber alive');
    release();
    assert.equal((await live).exitCode, 3001);
    assert.equal(sharedPeer.requests.filter(row => row.request.kind === 'liteServer.getAccountState').length, 1);
  } finally { release(); await sharedSource.close(); }

  const recovering = new FakeLiteEngine(async req => answer(req)); recovering.ready = false;
  const recoveringSource = sourceFor(recovering);
  try {
    await assert.rejects(recoveringSource.head(), code('upstream_unavailable'));
    recovering.ready = true;
    assert.equal((await recoveringSource.head()).seqno, 100);
  } finally { await recoveringSource.close(); }
  console.log('Chain source: monotonic head, pinned block, cancellable sharing, exact getter arguments, VM denials and lazy recovery passed');
  console.log('Chain source: fresh reads keep their own lane when indexing failures bench a peer');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { Address, Cell } from '@ton/core';
import { ChainReadError } from '../data/dataSource';
import { FreshReadUnavailableError } from '../data/freshRead';
import { HeadTracker } from '../data/headTracker';
import { assertFreshHeadTime } from '../data/freshHead';
import { createLiteChainSource } from '../data/liteClientSource';
import { FakeLiteEngine, headProof, isHeadProofRequest, masterAnswer, proofBlock, provenBlock } from './support/fakeLiteEngine';
import { constantGetterCode, getterWorld, type GetterWorld } from './support/getterWorld';
import { encodeBlockProof, signedChain, testValidator, TEST_CHAIN, TEST_GENESIS, TEST_TRUST } from './support/signedChain';

const logger = { info() {}, debug() {}, error() {}, warn() {} };
const address = `0:${'1'.repeat(64)}`;
const calls = [{ kind: 'getter' as const, address, method: 'oracle_market_preview', args: [] }];
const now = Math.floor(Date.now() / 1_000);
const sourceFor = (...peers: FakeLiteEngine[]) => createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger,
  peers: peers.map((_, port) => ({ host: '127.0.0.1', port: 1000 + port, publicKey: Buffer.alloc(32) })),
  engineFactory: peer => peers[peer.port - 1000] });
/** The contract at `address`: each of its get-methods refuses with exit code 17. */
const refusing = constantGetterCode([], 17);
const worlds = new Map<string, GetterWorld>();
/** Masterchain block `seqno` made at `utime`, whose state holds that contract (with a zero balance). */
function chainBlock(seqno: number, utime: number) {
  const key = `${seqno}:${utime}`;
  let world = worlds.get(key);
  if (!world) worlds.set(key, world = getterWorld({ seqno, utime, accounts: [{ address: Address.parse(address), code: refusing, balance: 0n }] }));
  return world.master;
}
/** An honest peer's answer to a read at one of those blocks. */
function getter(request: any): unknown {
  for (const world of worlds.values()) {
    const answer = world.answer(request);
    if (answer !== undefined) return answer;
  }
  throw new Error(`unexpected ${request.kind} at ${request.id?.seqno}`);
}

function timeAndIdentity() {
  const wall = now * 1_000;
  for (const age of [0, 30]) assertFreshHeadTime(now - age, wall);
  assertFreshHeadTime(now + 5, wall);
  for (const utime of [now - 31, now + 6, NaN, -1]) assert.throws(() => assertFreshHeadTime(utime, wall));
  const tracker = new HeadTracker();
  const accepted = tracker.accept(provenBlock(proofBlock(100, now, -1)));
  assert(Object.isFrozen(accepted));
  assert.throws(() => { accepted.seqno = 1; });
  assert.throws(() => tracker.accept(provenBlock(proofBlock(99, now, -1))), ChainReadError);
  assert.throws(() => tracker.accept(provenBlock(proofBlock(100, now + 1, -1))), ChainReadError);
  assert.throws(() => tracker.accept(provenBlock(proofBlock(101, now - 31, -1))), ChainReadError, 'A later block cannot have an earlier time');
  assert.equal(tracker.current()?.seqno, 100, 'Rejected blocks cannot replace the authenticated process head');
  // Only a block the verifier proved moves the tracker: not a copy of one, not a peer's word in any shape.
  const later = proofBlock(101, now, -1), proven = provenBlock(later);
  for (const unproven of [{ ...proven }, { id: later.id, utime: now, keyBlock: false, prevKeyBlockSeqno: 1 }, masterAnswer(later), null])
    assert.throws(() => tracker.accept(unproven as never), ChainReadError);
  assert.equal(tracker.current(), accepted, 'An unproven head leaves the floor where it was');
  assert.equal(new HeadTracker(() => { throw new Error('observer failed'); }).accept(proven).seqno, 101);
  assert.throws(() => new HeadTracker().accept(provenBlock(proofBlock(100, 0, -1))), ChainReadError);
  tracker.assertCurrent(accepted);
  const clock = mock.method(Date, 'now', () => (now + 31) * 1_000);
  try {
    assert.equal(tracker.fresh(), null, 'The reuse window measures observation age');
    assert.throws(() => tracker.assertCurrent(accepted), FreshReadUnavailableError, 'Expired block time is not current');
  } finally { clock.mock.restore(); }

  // Wall-clock age is not head validity; only current reads check it.
  const stalled = new HeadTracker();
  const old = stalled.accept(provenBlock(proofBlock(100, now - 60, -1)));
  assert.equal(old.seqno, 100, 'A 60 s old block is a valid process head');
  assert.throws(() => stalled.assertCurrent(old), FreshReadUnavailableError);
  const next = stalled.accept(provenBlock(proofBlock(101, now, -1)));
  assert.equal(stalled.current(), next);
  stalled.assertCurrent(next);
  assert.throws(() => stalled.assertCurrent({ ...next }), FreshReadUnavailableError, 'Only a head observed by this tracker can be current');
  // A block that was already old when observed is not current, even to a host clock that runs behind.
  assert.throws(() => stalled.assertCurrent(next, (now - 6) * 1_000), FreshReadUnavailableError);
}

async function boundedPeerSelection() {
  let initial = true;
  const stale = new FakeLiteEngine(async request => request.kind === 'liteServer.getMasterchainInfoExt'
    ? masterAnswer(chainBlock(initial ? 100 : 200, initial ? now : now - 90)) : getter(request));
  const behind = new FakeLiteEngine(async request => request.kind === 'liteServer.getMasterchainInfoExt'
    ? masterAnswer(chainBlock(99, now)) : getter(request));
  const current = new FakeLiteEngine(async request => request.kind === 'liteServer.getMasterchainInfoExt'
    ? masterAnswer(chainBlock(101, now)) : getter(request));
  const source = sourceFor(stale, behind, current);
  // Pin observation time before the first head; CPU load must not shorten the
  // intended two-second advance into the tracker's one-second reuse window.
  let wall = now * 1_000;
  const clock = mock.method(Date, 'now', () => wall);
  try {
    assert.equal((await source.head()).seqno, 100);
    initial = false; wall += 2_000;
    const result = await source.read(calls);
    assert.equal(result.head.seqno, 101);
    assert.equal(result.results[0].kind === 'getter' && result.results[0].exitCode, 17);
    assert.equal([stale, behind, current].map(stateReads).reduce((sum, reads) => sum + reads), 1,
      'Stale or lagging metadata never dispatches financial reads');
    for (const peer of [stale, behind, current]) {
      const latest = peer.requests.filter(row => row.request.kind === 'liteServer.getMasterchainInfoExt').at(-1)!;
      assert.equal(latest.options.awaitSeqno, 100, 'Dependent queries wait above the authenticated causal floor');
    }
  } finally { clock.mock.restore(); await source.close(); }
}

async function currentAtCompletion() {
  let wall = now * 1_000;
  const clock = mock.method(Date, 'now', () => wall);
  const peer = new FakeLiteEngine(async request => {
    if (request.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(chainBlock(100, now - 29));
    wall += 2_000;
    return getter(request);
  });
  const source = sourceFor(peer);
  try { await assert.rejects(source.read(calls), ChainReadError, 'A head that becomes stale during preflight cannot approve readiness'); }
  finally { clock.mock.restore(); await source.close(); }
}

async function concurrentBoundary() {
  let wall = now * 1_000, seqno = 100, release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const clock = mock.method(Date, 'now', () => wall);
  const peer = new FakeLiteEngine(async request => {
    if (request.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(chainBlock(seqno, now));
    if (request.id.seqno === 100) { entered(); await gate; }
    return getter(request);
  });
  const source = sourceFor(peer);
  try {
    const older = source.read(calls); await started;
    seqno = 102; wall += 2_000;
    assert.equal((await source.head()).seqno, 102);
    release(); assert.equal((await older).head.seqno, 100, 'An already pinned concurrent batch retains its honest valid boundary');
    assert.equal((await source.read(calls)).head.seqno, 102, 'The older completion cannot lower a dependent read');
  } finally { release(); clock.mock.restore(); await source.close(); }
}

const unavailable = (error: unknown) => error instanceof ChainReadError && error.code === 'upstream_unavailable';
/** Reads of account state at a block: what every account read and get-method needs first. */
const stateReads = (peer: FakeLiteEngine) => peer.requests.filter(row => row.request.kind === 'liteServer.getAccountState').length;
const headQueries = (peer: FakeLiteEngine) => peer.requests.filter(row => row.request.kind === 'liteServer.getMasterchainInfoExt').length;

/** Wall-clock freshness belongs to unpinned current reads. A testnet stall or a
 * skewed host clock must neither refuse a valid head nor fail its peer. */
async function staleOrSkewedHeadServesExplicitBlocks() {
  for (const [label, blockTime, hostAhead] of [
    ['testnet stall: newest block 60 s old, peer clock correct', now - 60, 0],
    ['host clock 45 s ahead of chain and peer', now, 45],
    ['both: newest block 60 s old and host clock 45 s ahead', now - 60, 45],
  ] as const) {
    const master = chainBlock(100, blockTime);
    let wall = (now + hostAhead) * 1_000;
    const clock = mock.method(Date, 'now', () => wall);
    const peer = new FakeLiteEngine(async request => {
      if (request.kind === 'liteServer.getMasterchainInfoExt') return { ...masterAnswer(master), now };
      return getter(request);
    });
    const source = sourceFor(peer);
    const healthy = () => assert.deepEqual(source.health().peers.map(row => [row.failures, row.open]), [[0, false]],
      `${label}: wall-clock staleness is never a peer failure or an open circuit`);
    try {
      const head = await source.head();
      assert.equal(head.seqno, 100, `${label}: any valid monotonic head is the process head`);
      wall += 2_000;
      assert.equal((await source.head()).seqno, 100, `${label}: later head polls keep succeeding`);
      healthy();
      const account = await source.getAccountState(address, { at: head });
      assert.equal(account.anchor!.shardBlock.seqno, 80, `${label}: an explicit-block account read is served`);
      const pinned = await source.read(calls, { at: head });
      assert.equal(pinned.head, head);
      assert.equal(pinned.results[0].kind === 'getter' && pinned.results[0].exitCode, 17, `${label}: an explicit-block batch is served`);
      const before = stateReads(peer), heads = headQueries(peer);
      await assert.rejects(source.read(calls), unavailable, `${label}: an unpinned current read is still refused`);
      assert.equal(stateReads(peer), before, `${label}: a stale current read dispatches no financial read`);
      assert.equal(headQueries(peer), heads + 1, `${label}: one bounded query does not repeat a valid stale answer`);
      healthy();
      assert.equal((await source.getAccountState(address, { at: head })).balance, '0', `${label}: a refused current read leaves pinned reads working`);
      assert.equal((await source.read(calls, { at: head })).head, head);
      healthy();
    } finally { clock.mock.restore(); await source.close(); }
  }
}

/** A current read still reaches a fresh peer when the preferred peer lags in wall time. */
async function stalePeerSkippedWithoutFault() {
  const lagging = new FakeLiteEngine(async request => request.kind === 'liteServer.getMasterchainInfoExt'
    ? { ...masterAnswer(chainBlock(100, now - 60)), now } : getter(request));
  const current = new FakeLiteEngine(async request => request.kind === 'liteServer.getMasterchainInfoExt'
    ? masterAnswer(chainBlock(101, now)) : getter(request));
  const source = sourceFor(lagging, current);
  try {
    const result = await source.read(calls);
    assert.equal(result.head.seqno, 101, 'A wall-clock-stale answer asks another peer within the same bounded query');
    assert.equal(headQueries(lagging), 1, 'The stale peer is asked once');
    assert.equal(stateReads(lagging) + stateReads(current), 1);
    assert.deepEqual(source.health().peers.map(row => [row.failures, row.open]), [[0, false], [0, false]],
      'A stale but valid answer is not a peer failure');
  } finally { await source.close(); }
}

/** A peer's word for the last block is a claim. One peer naming a block far in the future used to raise the
 * floor to it, after which every honest head was "lagging" and the service stalled until restart. Now the peer
 * must prove its claim from the trusted key block; whatever it answers instead, nothing moves, the peer is
 * benched and the honest peers' heads keep being served. */
async function unprovenFarFutureHead() {
  const farFuture = 4_000_000_000;
  // Its own validators sign whatever it likes; a real proof of an older block is not a proof of this one.
  const attacker = signedChain({ validators: ['w', 'x', 'y', 'z'].map(name => testValidator(name)) });
  // A block the zero state's long-retired validators did sign, and the real way back to that zero state: every
  // link holds on its own, and trust would rest on the oldest validators the chain ever had.
  const retiredCell = new Cell({ bits: proofBlock(1, now, -1).cell.bits, refs: [TEST_GENESIS.info(farFuture, now, false, 0).endCell(), Cell.EMPTY, Cell.EMPTY, Cell.EMPTY] });
  const signedByRetired = { ...proofBlock(1, now, -1), cell: retiredCell,
    id: { kind: 'tonNode.blockIdExt' as const, workchain: -1, shard: '-9223372036854775808', seqno: farFuture, rootHash: retiredCell.hash(), fileHash: Buffer.alloc(32, 7) } };
  const claims: Record<string, ReturnType<typeof proofBlock>> = { 'leads back to the zero state and forward on its retired validators': signedByRetired };
  const answers: Record<string, (request: any, forged: ReturnType<typeof proofBlock>, real: ReturnType<typeof proofBlock>) => Promise<unknown>> = {
    'leads back to the zero state and forward on its retired validators': async (_request, forged) => encodeBlockProof({ complete: true, from: TEST_CHAIN.keyBlock.id, to: forged.id,
      steps: [TEST_CHAIN.back(TEST_GENESIS.keyBlock, false), TEST_GENESIS.link(forged)] }),
    'refuses to prove': async () => { throw new Error('no proof'); },
    'signs with its own validators': async (_request, forged) => encodeBlockProof({ complete: true, from: TEST_CHAIN.keyBlock.id, to: forged.id,
      steps: [TEST_CHAIN.link(forged, attacker.members)] }),
    'presents its own key block': async (_request, forged) => encodeBlockProof({ complete: true, from: TEST_CHAIN.keyBlock.id, to: forged.id,
      steps: [{ ...attacker.link(forged), from: TEST_CHAIN.keyBlock.id }] }),
    'replays the proof of a real block': async (_request, _forged, real) => headProof({ targetBlock: real.id }),
    'sends bytes that are no proof': async () => Buffer.from('not a block proof'),
    'copies real signatures under its block': async (_request, forged, real) => encodeBlockProof({ complete: true, from: TEST_CHAIN.keyBlock.id, to: forged.id,
      steps: [{ ...TEST_CHAIN.link(forged, []), signatures: TEST_CHAIN.signatures(real) }] }),
  };
  for (const [label, prove] of Object.entries(answers)) {
    let honestSeqno = 100, lying = false;
    const honest = () => chainBlock(honestSeqno, now);
    // The forged block: a well-formed header at a far-future height with the current time, which no validator signed.
    const forged = claims[label] ?? proofBlock(farFuture, now, -1);
    const liar = new FakeLiteEngine(async request => {
      if (request.kind === 'liteServer.getMasterchainInfoExt') return lying ? masterAnswer(forged) : masterAnswer(honest());
      if (isHeadProofRequest(request)) return lying && request.targetBlock.seqno === farFuture ? prove(request, forged, honest()) : headProof(request);
      return getter(request);
    });
    liar.provesHeads = false;
    const peers = [liar, ...[0, 1].map(() => new FakeLiteEngine(async request => request.kind === 'liteServer.getMasterchainInfoExt' ? masterAnswer(honest()) : getter(request)))];
    const source = sourceFor(...peers);
    let wall = now * 1_000;
    const clock = mock.method(Date, 'now', () => wall);
    try {
      assert.equal((await source.head()).seqno, 100, `${label}: the honest head before the lie`);
      assert.equal(headQueries(liar), 1, `${label}: the first peer is asked first`);
      lying = true; honestSeqno = 101; wall += 2_000;
      const head = await source.head();
      assert.equal(head.seqno, 101, `${label}: an unproven far-future claim is not the head; the next peer's proven head is`);
      assert.equal(source.health().head!.seqno, 101, `${label}: the floor did not move to the claim`);
      assert.equal(headQueries(liar), 2, `${label}: the liar made its claim`);
      assert.equal(source.health().peers[0].open, true, `${label}: the peer that could not prove its claim is benched`);
      assert.deepEqual(source.health().peers.slice(1).map(row => [row.failures, row.open]), [[0, false], [0, false]], `${label}: no honest peer is blamed`);
      // The stall: every later honest head must still be accepted, and reads at it served.
      for (honestSeqno = 102; honestSeqno <= 104; honestSeqno++) {
        wall += 2_000;
        assert.equal((await source.head()).seqno, honestSeqno, `${label}: honest heads keep ratcheting after the lie`);
      }
      honestSeqno = 104;
      const result = await source.read(calls);
      assert.equal(result.head.seqno, 104, `${label}: a current read is served at the proven head`);
      assert.equal(peers.flatMap(peer => peer.requests).filter(row => row.request.kind === 'liteServer.getAccountState' && row.request.id.seqno === farFuture).length, 0,
        `${label}: nothing is read at the forged block`);
      assert.equal(headQueries(liar), 2, `${label}: the benched liar is not asked again`);
    } finally { clock.mock.restore(); await source.close(); }
  }

  // Alone, the liar gets nowhere: no head, and the floor stays where the proven chain put it.
  const forged = proofBlock(farFuture, now, -1);
  const alone = new FakeLiteEngine(async request => {
    if (request.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(forged);
    if (isHeadProofRequest(request)) return encodeBlockProof({ complete: true, from: TEST_CHAIN.keyBlock.id, to: forged.id, steps: [TEST_CHAIN.link(forged, attacker.members)] });
    return getter(request);
  });
  alone.provesHeads = false;
  const source = sourceFor(alone);
  try {
    await assert.rejects(source.head(), unavailable);
    assert.equal(source.health().head, null, 'no head was accepted');
    await assert.rejects(source.read(calls), unavailable);
    assert.equal(stateReads(alone), 0, 'no financial read is dispatched on an unproven head');
  } finally { await source.close(); }
}

/** A peer that stopped at an old block says so truthfully and has proven it. It is the quickest to answer, and
 * it must not hold the head at its last block while another peer is ahead. When every peer stands at the same
 * block, the chain itself stands still and that block is its head. */
async function stoppedPeerDoesNotHoldTheHead() {
  const old = proofBlock(100, now - 20, -1);
  let honestSeqno = 100;
  const honest = () => honestSeqno === 100 ? old : proofBlock(honestSeqno, now, -1);
  const stopped = new FakeLiteEngine(async request => request.kind === 'liteServer.getMasterchainInfoExt' ? masterAnswer(old) : getter(request));
  // The peers that keep up answer a little later than the one that stopped, so it stays the first to be asked.
  const others = [0, 1].map(() => new FakeLiteEngine(async request => {
    await new Promise(resolve => setTimeout(resolve, 15));
    return request.kind === 'liteServer.getMasterchainInfoExt' ? masterAnswer(honest()) : getter(request);
  }));
  const source = sourceFor(stopped, ...others);
  let wall = now * 1_000;
  const clock = mock.method(Date, 'now', () => wall);
  try {
    assert.equal((await source.head()).seqno, 100);
    assert.deepEqual([stopped, ...others].map(headQueries), [1, 0, 0], 'the stopped peer is asked first');
    wall += 2_000;
    const started = performance.now();
    assert.equal((await source.head()).seqno, 100, 'a block every peer stands at is the head of a chain that stands still');
    assert.ok(performance.now() - started < 200, 'and is served without waiting');
    assert.deepEqual([stopped, ...others].map(headQueries), [2, 1, 1], 'after the other peers were asked for a later one');
    honestSeqno = 101; wall += 2_000;
    assert.equal((await source.head()).seqno, 101, 'a peer that stopped does not hold the head at its last block');
    assert.equal(headQueries(stopped), 3, 'it was asked first again');
    assert.deepEqual(source.health().peers.map(row => [row.failures, row.open]), [[0, false], [0, false], [0, false]], 'standing still is not a fault');
  } finally { clock.mock.restore(); await source.close(); }
}

/** An honest peer whose proof fails in transit is not treated as a forger: it sits out two seconds, not a minute. */
async function failedProofIsNotForgery() {
  const block = proofBlock(100, now, -1);
  let fail = true;
  const peer = new FakeLiteEngine(async request => {
    if (request.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(block);
    if (isHeadProofRequest(request)) { if (fail && request.targetBlock) throw new Error('connection reset'); return headProof(request); }
    return getter(request);
  });
  peer.provesHeads = false;
  const source = sourceFor(peer);
  try {
    const started = performance.now();
    await assert.rejects(source.head(), unavailable);
    assert.equal(source.health().head, null);
    assert.equal(source.health().peers[0].open, true);
    fail = false;
    await assert.rejects(source.head(), unavailable, 'the peer sits out its bench');
    for (;;) {
      try { assert.equal((await source.head()).seqno, 100); break; }
      catch (error) { if (performance.now() - started > 5_000) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 1_500 && elapsed < 5_000, `served again after two seconds, not the minute a forger gets (${Math.round(elapsed)} ms)`);
    assert.deepEqual(source.health().peers.map(row => row.open), [false]);
  } finally { await source.close(); }
}

async function main() {
  timeAndIdentity(); await boundedPeerSelection(); await currentAtCompletion(); await concurrentBoundary();
  await staleOrSkewedHeadServesExplicitBlocks(); await stalePeerSkippedWithoutFault();
  await unprovenFarFutureHead(); await failedProofIsNotForgery(); await stoppedPeerDoesNotHoldTheHead();
  console.log('fresh process head: an unproven far-future claim moves nothing, benches its peer and stalls no honest head');
  console.log('fresh process head: clock bounds, peer rejection, causal floor and concurrent pinned boundaries passed');
  console.log('fresh process head: a stalled chain or skewed clock serves explicit blocks, refuses unpinned current reads and fails no peer');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

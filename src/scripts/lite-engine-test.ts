import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { mock } from 'node:test';
import type { ADNLClientTCP } from 'adnl';
import { Codecs } from 'ton-lite-client/dist/schema';
import { TLReadBuffer, TLWriteBuffer, type TLFunction } from 'ton-tl';
import { AbortableLitePeer, answeredUnavailable, BoundedLiteEngine, BoundedLiteQueryError, LiteServerAnswerError,
  UnusableLiteAnswer } from '../data/boundedLiteEngine';
import { ChainReadError } from '../data/dataSource';
import { FakeLiteEngine } from './support/fakeLiteEngine';
import { startOnHeldClock } from './support/testClock';
import { liteEngineSchedulingTests } from './lite-engine-scheduling-test';
import { exactReadAdmissionTest } from './lite-client-source-census-test';

const method: TLFunction<{}, number> = { encodeRequest: (_req, writer) => { writer.writeInt32(1); }, decodeResponse: reader => reader.readInt32() };
/** Hold the event loop for `ms`, as a loaded host or a long synchronous task does: no timer and no socket callback runs meanwhile. */
const busyFor = (ms: number) => { const until = performance.now() + ms; while (performance.now() < until) { /* the process is busy */ } };
async function main() {
  await liteEngineSchedulingTests();
  await exactReadAdmissionTest();
  // Exercise the installed ADNL client's socket path, exclusively on loopback.
  let accept!: () => void;
  const accepted = new Promise<void>(resolve => { accept = resolve; });
  const server = createServer(socket => { assert.equal(socket.remoteAddress, '::1'); socket.destroy(); accept(); });
  server.listen(0, '::1'); await once(server, 'listening');
  const ipv6 = new AbortableLitePeer(`tcp://[::1]:${(server.address() as AddressInfo).port}`, Buffer.alloc(32, 3));
  let deadline: NodeJS.Timeout | undefined;
  try {
    await Promise.race([accepted, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(Error('IPv6 ADNL socket never reached loopback')), 2_000);
    })]);
  } finally {
    clearTimeout(deadline); ipv6.close(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
  const failing = new FakeLiteEngine(async () => { throw new Error('peer unavailable'); });
  const healthy = new FakeLiteEngine(async () => 7);
  const observations: Array<{ index: number; ok: boolean; ms: number }> = [];
  const engine = new BoundedLiteEngine([failing, healthy], undefined, (index, ok, ms) => observations.push({ index, ok, ms }));
  try {
    assert.equal(await engine.query(method, {}, { awaitSeqno: 100 }), 7);
    assert.equal(healthy.requests[0].options.awaitSeqno, 100);
    assert.equal(observations.filter(row => !row.ok).length, 1);
    healthy.ready = false;
    await assert.rejects(engine.query(method, {}), BoundedLiteQueryError);
    assert.equal(failing.requests.length, 2);
    assert.equal(engine.health()[0].open, true);
    await assert.rejects(engine.query(method, {}));
    assert.equal(failing.requests.length, 2, 'open circuit never dispatches a dead peer');
    healthy.ready = true;
    assert.equal(await engine.query(method, {}), 7);
    healthy.ready = false;
    failing.handler = async () => 9;
    await delay(2_010);
    assert.equal(await engine.query(method, {}), 9, 'one half-open probe restores a recovered peer');
    assert.equal(engine.health()[0].failures, 0);
  } finally { engine.close(); }

  const slow = new FakeLiteEngine(async () => new Promise(() => {}));
  const fast = new FakeLiteEngine(async () => 42);
  const third = new FakeLiteEngine(async () => 43);
  const hedged = new BoundedLiteEngine([slow, fast, third]);
  try {
    const start = performance.now();
    assert.equal(await hedged.query(method, {}), 42);
    assert.ok(performance.now() - start >= 700, 'unknown peer does not get an immediate hedge');
    assert.equal(slow.requests.length, 1);
    assert.equal(fast.requests.length, 1);
    assert.equal(third.requests.length, 0, 'only one extra hedge');
    await delay(0);
    assert.equal(slow.active, 0, 'winning hedge cancels the loser');
  } finally { hedged.close(); }

  // A lost hedge race bounds the loser's answer time from below. A preferred peer that stops answering in
  // time moves behind the winner, also when the host was busy while the winner's answer was read (on a loaded
  // host every sample is stretched); a bound below an estimate (or below the unknown-peer default) is no sample.
  let stalls = false;
  const degrading = new FakeLiteEngine(async () => { if (stalls) await delay(1_000); return 1; });
  const standby = new FakeLiteEngine(async () => { busyFor(200); return 2; });
  const raced = new BoundedLiteEngine([degrading, standby]);
  try {
    for (let round = 0; round < 3; round++) assert.equal(await raced.query(method, {}), 1);
    assert.equal(standby.requests.length, 0);
    stalls = true;
    assert.equal(await raced.query(method, {}), 2, 'the hedge answers while the preferred peer stalls');
    assert.ok(raced.health()[0].latencyMs! > raced.health()[1].latencyMs!, 'the stalled peer now orders behind the winner');
    assert.equal(await raced.query(method, {}), 2);
    assert.equal(degrading.requests.length, 4, 'the stalled peer is not asked first again');
    assert.deepEqual(raced.health().map(row => [row.failures, row.open]), [[0, false], [0, false]], 'losing a race is not a failure');
  } finally { raced.close(); }
  // Stalled, the primary answers as soon as the hedge reaches the other peer, so the hedge ran briefly by the
  // event order and not only on a fast host.
  let hedgeArrived!: () => void;
  const hedgeSent = new Promise<void>(resolve => { hedgeArrived = resolve; });
  const answersLate = new FakeLiteEngine(async () => { if (stalls) await hedgeSent; return 3; });
  const unknown = new FakeLiteEngine(async () => { hedgeArrived(); return new Promise(() => {}); });
  const lowerBound = new BoundedLiteEngine([answersLate, unknown]);
  try {
    stalls = false;
    for (let round = 0; round < 2; round++) assert.equal(await lowerBound.query(method, {}), 3);
    stalls = true;
    assert.equal(await lowerBound.query(method, {}), 3, 'the primary answered after the hedge started');
    assert.equal(unknown.requests.length, 1);
    assert.equal(lowerBound.health()[1].latencyMs, null, 'a cancelled hedge that ran briefly gains no latency it never measured');
  } finally { lowerBound.close(); }

  const hanging = new FakeLiteEngine(async () => new Promise(() => {}));
  const aborting = new BoundedLiteEngine([hanging]);
  try {
    const controller = new AbortController();
    const pending = aborting.query(method, {}, { signal: controller.signal });
    await delay(10); controller.abort(new ChainReadError('upstream_timeout'));
    await assert.rejects(pending, ChainReadError);
    await delay(0);
    assert.equal(hanging.active, 0);
    assert.equal(hanging.requests.length, 1);
    await delay(20);
    assert.equal(hanging.requests.length, 1, 'abort cannot start another attempt');
  } finally { aborting.close(); }

  const staleAnswer = new FakeLiteEngine(async () => 5);
  const usableAnswer = new FakeLiteEngine(async () => 6);
  const choosy = new BoundedLiteEngine([staleAnswer, usableAnswer]);
  const onlyUsable = (value: unknown) => { if (value === 5) throw new UnusableLiteAnswer(new Error('stale for this caller')); };
  try {
    assert.equal(await choosy.query(method, {}, { validate: onlyUsable }), 6, 'an unusable answer asks another peer');
    usableAnswer.ready = false;
    const before = staleAnswer.requests.length;
    await assert.rejects(choosy.query(method, {}, { validate: onlyUsable }), BoundedLiteQueryError);
    assert.equal(staleAnswer.requests.length, before + 1, 'one query never repeats a valid unusable answer');
    await assert.rejects(choosy.query(method, {}, { validate: onlyUsable }), BoundedLiteQueryError);
    assert.deepEqual(choosy.health().map(row => [row.failures, row.open]), [[0, false], [0, false]],
      'an unusable answer is never a peer failure and never opens a circuit');
    assert.equal(await choosy.query(method, {}), 5, 'the peer keeps serving callers that can use its answer');
    await assert.rejects(choosy.query(method, {}, { validate: () => { throw new Error('invalid answer'); } }), BoundedLiteQueryError);
    assert.ok(choosy.health()[0].failures > 0, 'an invalid answer remains a peer failure');
  } finally { choosy.close(); }

  // Pruned history ("lt not in db") is answered the same way by every non-archival peer. Counting it
  // as a peer failure benched the whole healthy pool and left current reads with no peer at all.
  const historyPeers = Array.from({ length: 4 }, (_, index) => new FakeLiteEngine(async request => {
    if (request.current) return 77;
    if (index === 3) return 11;
    throw new LiteServerAnswerError(651, 'cannot find block: lt not in db');
  }));
  const historyPool = new BoundedLiteEngine(historyPeers, { timeoutMs: 1000, attemptTimeoutMs: 400, maxAttempts: 2 });
  const readArchive = () => historyPool.withOptions({ archive: true }, () =>
    historyPool.withOptions({ awaitSeqno: 1 }, () => historyPool.query(method, {})));
  try {
    await assert.rejects(readArchive(), BoundedLiteQueryError);
    assert.deepEqual(historyPeers.map(peer => peer.requests.length), [1, 1, 0, 0]);
    assert.equal(await historyPool.query(method, { current: true }), 77);
    assert.equal(historyPeers[0].requests.length, 2, 'archive misses preserve current-read eligibility');
    assert.equal(await readArchive(), 11, 'a subsequent bounded read reaches the peer retaining the original');
    assert.deepEqual(historyPeers.map(peer => peer.requests.length), [2, 1, 1, 1]);
    assert.ok(historyPool.health().every(peer => !peer.open && peer.failures === 0));
  } finally { historyPool.close(); }

  // A busy cursor used to lose a full request each time the one-minute
  // archive-miss timer expired. Keep real reads and the same two attempts.
  const archivePeers = Array.from({ length: 4 }, (_, index) => new FakeLiteEngine(async request => {
    if (request.current || index >= 2) return index;
    throw new LiteServerAnswerError(651, 'cannot find block: lt not in db');
  }));
  const pages = new BoundedLiteEngine(archivePeers, { timeoutMs: 1000, attemptTimeoutMs: 400, maxAttempts: 2 });
  const requestPage = (key: string, check: (peer: number) => number[] = peer => [peer]) =>
    pages.withOptions({ archive: true }, () => pages.withArchivePage(key, async () =>
      check(await pages.query(method, { kind: 'liteServer.getTransactions' }))));
  let elapsed = 0;
  const originalNow = performance.now.bind(performance);
  const clock = mock.method(performance, 'now', () => originalNow() + elapsed);
  try {
    await assert.rejects(requestPage('cursor'), BoundedLiteQueryError);
    assert.deepEqual(await requestPage('cursor'), [2]);
    for (let i = 0; i < 3; ++i) {
      elapsed += 65_000;
      assert.deepEqual(await requestPage('cursor'), [2]);
    }
    assert.deepEqual(archivePeers.map(p => p.requests.length), [1, 1, 4, 0], 'no response was cached');
    assert.equal(await pages.query(method, { current: true }), 0, 'current reads retain their own order');
    await assert.rejects(requestPage('other'), BoundedLiteQueryError, 'preference is cursor-specific');
    archivePeers[2].ready = false;
    assert.deepEqual(await requestPage('cursor'), [3], 'unready peer never blocks fallback');
    archivePeers[2].ready = true;
    elapsed += 65_000;
    await assert.rejects(requestPage('cursor', () => { throw Error('bad predecessor'); }), /bad predecessor/);
    await assert.rejects(requestPage('cursor'), BoundedLiteQueryError, 'rejected evidence drops affinity');
    assert.deepEqual(await requestPage('cursor', () => []), []);
    elapsed += 65_000;
    await assert.rejects(requestPage('cursor'), BoundedLiteQueryError, 'empty response cannot establish affinity');
    assert.deepEqual(await requestPage('cursor'), [2]);
    elapsed += 121_000;
    await assert.rejects(requestPage('cursor'), BoundedLiteQueryError, 'an idle preference expires');
  } finally { clock.mock.restore(); pages.close(); }
  const pruned = new FakeLiteEngine(async () => { throw new LiteServerAnswerError(651, 'cannot find block: lt not in db'); });
  const archival = new FakeLiteEngine(async () => 11);
  const answering = new BoundedLiteEngine([pruned, archival]);
  try {
    assert.equal(await answering.query(method, {}), 11, 'an error answer asks another peer, which may still hold the data');
    archival.ready = false;
    for (let round = 0; round < 4; round++) {
      const answer = await answering.query(method, {}).then(() => undefined, (caught: unknown) => caught);
      assert.ok(answer instanceof BoundedLiteQueryError && answeredUnavailable(answer), 'every reachable peer answered it cannot serve this');
    }
    assert.equal(pruned.requests.length, 5, 'error answers never open a circuit');
    assert.deepEqual(answering.health().map(row => [row.failures, row.open]), [[0, false], [0, false]],
      'an error answer is never a peer failure');
    pruned.handler = async () => { throw new Error('connection reset'); };
    const failed = await answering.query(method, {}).then(() => undefined, (caught: unknown) => caught);
    assert.ok(failed instanceof BoundedLiteQueryError && !answeredUnavailable(failed), 'a transport failure is not an answer');
    assert.ok(answering.health()[0].failures > 0, 'a transport failure remains a peer failure');
  } finally { answering.close(); }

  // `peer` collects one peer's own answer: no other peer, no hedge, and a benched peer fails at once.
  const own = [new FakeLiteEngine(async () => { throw new LiteServerAnswerError(-400, 'transaction hash mismatch'); }),
    new FakeLiteEngine(async () => 21), new FakeLiteEngine(async () => { throw new Error('connection reset'); })];
  const census = new BoundedLiteEngine(own);
  try {
    const refused = await census.withOptions({ peer: 0 }, () => census.query(method, {})).then(() => undefined, (caught: unknown) => caught);
    assert.ok(refused instanceof BoundedLiteQueryError && refused.attempts.length === 1 && refused.attempts[0].endpointIndex === 0
      && answeredUnavailable(refused), 'an answer from the asked peer is its answer; no other peer is asked');
    assert.equal(await census.withOptions({ peer: 1 }, () => census.query(method, {})), 21);
    const started = performance.now();
    const unreachable = await census.withOptions({ peer: 2 }, () => census.query(method, {})).then(() => undefined, (caught: unknown) => caught);
    assert.ok(unreachable instanceof BoundedLiteQueryError && !answeredUnavailable(unreachable)
      && unreachable.attempts.every(attempt => attempt.endpointIndex === 2), 'a transport failure stays that peer\'s');
    assert.ok(performance.now() - started < 1_000, 'a failed targeted probe completes without retries');
    assert.deepEqual(own.map(peer => peer.requests.length), [1, 1, 1]);
    assert.equal(census.health()[2].failures, 0);
  } finally { census.close(); }

  const uncertain = new FakeLiteEngine(async () => { throw new Error('connection lost after write'); });
  const duplicate = new FakeLiteEngine(async () => 1);
  const submitter = new BoundedLiteEngine([uncertain, duplicate]);
  try {
    await assert.rejects(submitter.query(method, { kind: 'liteServer.sendMessage' }));
    assert.equal(uncertain.requests.length, 1);
    assert.equal(duplicate.requests.length, 0, 'a submission is never hedged or automatically repeated');
  } finally { submitter.close(); }

  class Transport extends EventEmitter {
    packets: Buffer[] = [];
    ended = false;
    async connect() { queueMicrotask(() => this.emit('ready')); }
    write(packet: Buffer) { this.packets.push(packet); }
    end() { this.ended = true; this.emit('close'); }
    reply(index: number, value: number) {
      const data = new TLWriteBuffer(); data.writeInt32(value);
      this.answer(index, data.build());
    }
    replyError(index: number, code: number, message: string) {
      const data = new TLWriteBuffer(); Codecs.liteServer_Error.encode({ kind: 'liteServer.error', code, message }, data);
      this.answer(index, data.build());
    }
    private answer(index: number, answer: Buffer) {
      const request = Codecs.adnl_Message.decode(new TLReadBuffer(this.packets[index]));
      assert.equal(request.kind, 'adnl.message.query'); if (request.kind !== 'adnl.message.query') throw new Error('query expected');
      const packet = new TLWriteBuffer(); Codecs.adnl_Message.encode({ kind: 'adnl.message.answer', queryId: request.queryId, answer }, packet);
      this.emit('data', packet.build());
    }
  }
  const transport = new Transport();
  const native = new AbortableLitePeer('tcp://127.0.0.1:1', Buffer.alloc(32), () => transport as unknown as ADNLClientTCP);
  await delay(0);
  try {
    const controller = new AbortController();
    const cancelled = native.query(method, {}, { signal: controller.signal, timeout: 5_000, awaitSeqno: 100 });
    const live = native.query(method, {}, { timeout: 100 });
    controller.abort(new ChainReadError('upstream_timeout'));
    await assert.rejects(cancelled, ChainReadError);
    transport.reply(0, 99); // Late answer to the removed query must have no effect.
    transport.reply(1, 42);
    assert.equal(await live, 42, 'cancelling one real ADNL query does not disconnect another');
    assert.equal(transport.ended, false);
    await assert.rejects(native.query(method, {}, { timeout: 5 }), ChainReadError);
    const refused = native.query(method, {}, { timeout: 5_000 });
    transport.replyError(transport.packets.length - 1, 651, 'lt not in db');
    const refusal = await refused.then(() => undefined, (caught: unknown) => caught);
    assert.ok(refusal instanceof LiteServerAnswerError && refusal.code === 651 && refusal.message === 'lt not in db',
      'a liteServer.error packet is an answer that keeps its code');
    const pending = native.query(method, {}, { timeout: 5_000 });
    native.close();
    await assert.rejects(pending, /closed/);
    assert.equal(transport.ended, true);
    assert.equal(native.isClosed(), true);
  } finally { native.close(); }

  // A busy process (a long synchronous task or GC) must not turn an answer that arrived in time into a
  // timeout or a peer failure. The answer's socket callback is queued while the process is busy, so the
  // expired timers run before it; the timers yield to that I/O first.
  const stalled = new Transport();
  const stallPeer = new AbortableLitePeer('tcp://127.0.0.1:1', Buffer.alloc(32), () => stalled as unknown as ADNLClientTCP);
  const stallEngine = new BoundedLiteEngine([stallPeer]);
  const relay = createServer(); relay.listen(0, '127.0.0.1'); await once(relay, 'listening');
  const relayed = once(relay, 'connection');
  const wire = connect((relay.address() as AddressInfo).port, '127.0.0.1'); await once(wire, 'connect');
  const [far] = await relayed as [Socket];
  try {
    await delay(0);
    const answer = stallEngine.query(method, {}, { timeout: 30 });
    wire.on('data', chunk => {
      if (String(chunk) !== 'busy') { stalled.reply(0, 7); return; }
      far.write('answer');
      const until = performance.now() + 150; while (performance.now() < until) { /* the process is busy */ }
    });
    far.write('busy');
    assert.equal(await answer, 7, 'an answer that arrived while the process was busy wins over expired timers');
    assert.deepEqual(stallEngine.health().map(row => [row.failures, row.open]), [[0, false]]);
  } finally { wire.destroy(); far.destroy(); stallEngine.close(); await new Promise<void>(resolve => relay.close(() => resolve())); }
  // The same holds for the verdict: an error answer read only after the process was busy past the query's whole
  // budget is still the peer's answer. Reading the clock after the last answer called it a timeout, so a census
  // vote became unknown, a pruned history read became an outage and a catch-up walk benched the peer that answered.
  const lateRefusal = () => new FakeLiteEngine(async () => { busyFor(150); throw new LiteServerAnswerError(-400, 'transaction hash mismatch'); });
  const late = [lateRefusal(), lateRefusal()];
  for (const [label, engine, read] of [
    ['a targeted probe', new BoundedLiteEngine([late[0]], { timeoutMs: 100, attemptTimeoutMs: 50, maxAttempts: 3 }), { peer: 0 }],
    ['the only peer', new BoundedLiteEngine([late[1]], { timeoutMs: 100, attemptTimeoutMs: 50, maxAttempts: 3 }), {}],
  ] as const) {
    try {
      // The query starts on a held clock: the peer must be asked, and a host stall longer than the 100 ms budget
      // before the first request rightly ends a query without asking (below).
      const verdict = await startOnHeldClock(() => engine.query(method, {}, read)).then(() => undefined, (caught: unknown) => caught);
      assert.ok(verdict instanceof BoundedLiteQueryError && !verdict.timedOut && answeredUnavailable(verdict),
        `${label}: an answer read late by a busy process is the peer's answer, not a timeout`);
      assert.deepEqual(engine.health().map(row => [row.failures, row.open]), [[0, false]]);
    } finally { engine.close(); }
  }
  // A query that still had another peer to ask when its budget ran out did time out: that peer was never heard.
  const unheard = new FakeLiteEngine(async () => 4);
  const twoPeers = new BoundedLiteEngine([lateRefusal(), unheard], { timeoutMs: 100, attemptTimeoutMs: 50, maxAttempts: 3 });
  try {
    const verdict = await twoPeers.query(method, {}).then(() => undefined, (caught: unknown) => caught);
    assert.ok(verdict instanceof BoundedLiteQueryError && verdict.timedOut && !answeredUnavailable(verdict), 'out of time with a peer left to ask');
    assert.equal(unheard.requests.length, 0);
  } finally { twoPeers.close(); }
  // When a host stall spends the whole budget after the query reads its deadline and before it sends, it asks no
  // peer and has timed out: no peer refused it. It was called not timed out (an outage) because it made no attempt.
  const neverAsked = new FakeLiteEngine(async () => 5);
  const stalledStart = new BoundedLiteEngine([neverAsked], { timeoutMs: 500, attemptTimeoutMs: 100, maxAttempts: 1 });
  const host = performance.now.bind(performance);
  let readings = 0;
  performance.now = () => host() + (++readings > 1 ? 600 : 0);
  let stalledQuery: Promise<number>;
  try { stalledQuery = stalledStart.query(method, {}); } finally { delete (performance as { now?: unknown }).now; }
  try {
    const verdict = await stalledQuery.then(() => undefined, (caught: unknown) => caught);
    assert.ok(verdict instanceof BoundedLiteQueryError && verdict.timedOut && !answeredUnavailable(verdict),
      'a query whose budget a stall spent before it asked anyone timed out');
    assert.equal(neverAsked.requests.length, 0, 'no request is sent without time to answer it');
    assert.deepEqual(stalledStart.health().map(row => [row.failures, row.open]), [[0, false]], 'the stall blames no peer');
  } finally { stalledStart.close(); }
  // An account-state answer takes several round trips, and a small answer queued behind it on the same
  // connection waits for it. Neither may be timed out at three small-answer latencies and blamed on the peer.
  // The budgets are checked as the engine hands them to the peer, so the check does not depend on how long the
  // host takes to run a timer.
  const sized = new FakeLiteEngine(async request => {
    if (request.lone) return new Promise(() => {});
    if (request.kind === 'liteServer.getAccountState' || request.queued) await delay(600);
    return 1;
  });
  const sizedPool = new BoundedLiteEngine([sized]);
  const budget = (index: number) => sized.requests[index].options.timeout;
  try {
    for (let round = 0; round < 3; round++) assert.equal(await sizedPool.query(method, {}), 1);
    const learned = sizedPool.health()[0].latencyMs;
    assert.ok(learned !== null, 'the peer latency is learned from small answers');
    const heavyStart = performance.now();
    const heavy = sizedPool.query(method, { kind: 'liteServer.getAccountState' });
    await delay(20);
    const queued = sizedPool.query(method, { queued: true });
    assert.deepEqual(await Promise.all([heavy, queued]), [1, 1], 'a large answer and one queued behind it both arrive');
    assert.ok(performance.now() - heavyStart >= 590);
    assert.deepEqual(sizedPool.health().map(row => [row.failures, row.open]), [[0, false]], 'a slow large answer blames no peer');
    assert.equal(sized.requests.length, 5, 'neither answer was resent');
    assert.deepEqual([budget(3), budget(4)], [1_500, 1_500], 'the large answer and the one queued behind it get the whole attempt budget');
    assert.equal(sizedPool.health()[0].latencyMs, learned, 'large and queued answers do not stretch the small-answer latency');
    const slowSmall = await sizedPool.query(method, { lone: true }).then(() => undefined, (caught: unknown) => caught);
    assert.ok(slowSmall instanceof BoundedLiteQueryError);
    assert.equal(budget(5), Math.max(400, Math.min(1_500, Math.round(3 * learned!))), 'a small answer alone keeps its latency-derived budget');
    assert.ok(sizedPool.health()[0].failures > 0);
  } finally { sizedPool.close(); }
  console.log('Lite engine: health ordering, circuit exclusion, delayed single hedge, cancellation and owned ADNL lifecycle passed');
  console.log('Lite engine: error answers ask another peer and bench none; a busy process blames no peer');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

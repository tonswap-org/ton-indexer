import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Address } from '@ton/core';
import { loadConfig } from '../config';
import { ChainReadError } from '../data/dataSource';
import type { FreshReadCall } from '../data/freshRead';
import { createLiteChainSource } from '../data/liteClientSource';
import { IndexerService } from '../indexerService';
import { MemoryStore } from '../store/memoryStore';
import { loadOpcodes } from '../utils/opcodes';
import { FakeLiteEngine } from './support/fakeLiteEngine';
import { constantGetterCode, getterWorld } from './support/getterWorld';
import { TEST_TRUST } from './support/signedChain';
import { holdWallClock } from './support/testClock';

/** How a current user read (readFresh) behaves when lite peers are down, slow, hung, flapping or answer
 * large: it completes from the healthy peers inside its budget, it never blames a peer for a large answer,
 * a slow peer is moved behind faster ones instead of being paid for on every query, and concurrent
 * identical reads share one set of lite queries. Stale tips are covered by fresh-head-test.
 *
 * The verdicts follow the order of events, not the host's speed: the wall clock that decides head reuse and
 * freshness is held and moved by the test, peers that answer do so without a timer (a timed answer could be read
 * after an expired attempt timer on a loaded host), and nothing is judged by elapsed time. */
const logger = { info() {}, debug() {}, error() {}, warn() {} };
const clock = holdWallClock();
const now = Math.floor(clock.now() / 1_000);
/** The source reuses its last head for one second of wall time; this makes the next read ask for a new one. */
const headDue = () => clock.advance(1_100);
const address = `0:${'1'.repeat(64)}`;
const calls: FreshReadCall[] = [{ kind: 'account', address }, { kind: 'getter', address, method: 'get_pool_info', args: [] }];
const world = getterWorld({ accounts: [{ address: Address.parse(address), code: constantGetterCode([{ type: 'int', value: 7n }]), balance: 0n }],
  seqno: 101, utime: now, shardSeqno: 80, shardUtime: now });
const answer = (request: any) => {
  const honest = world.answer(request);
  if (honest === undefined) throw Error(`unexpected wire request ${request.kind}`);
  return honest;
};
const peer = (wait: (request: any) => Promise<void> = async () => {}) => new FakeLiteEngine(async request => { await wait(request); return answer(request); });
const sourceFor = (...peers: FakeLiteEngine[]) => createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger,
  peers: peers.map((_, port) => ({ host: '127.0.0.1', port: 1000 + port, publicKey: Buffer.alloc(32) })),
  engineFactory: peer => peers[peer.port - 1000] });
/** Requests a peer received on the fresh lane (the source opens one engine per peer per lane). */
const sent = (engine: FakeLiteEngine, kind?: string) => engine.requests.filter(row => !kind || row.request.kind === kind).length;
const freshHealth = (source: ReturnType<typeof sourceFor>) => source.health().peers.map(row => [row.failures, row.open]);
const read = (source: ReturnType<typeof sourceFor>) => source.read(calls, { lane: 'fresh' });
const valid = (result: Awaited<ReturnType<typeof read>>) => {
  assert.equal(result.head.seqno, 101);
  assert.equal(result.results[0].kind === 'account' && result.results[0].state.balance, '0');
  assert.equal(result.results[1].kind === 'getter' && result.results[1].exitCode, 0);
};

async function peerDown() {
  const down = peer(), up = peer();
  down.ready = false;
  const source = sourceFor(down, up);
  try {
    valid(await read(source));
    assert.equal(sent(down), 0, 'a peer that is not connected is never asked');
  } finally { await source.close(); }
  const gone = [peer(), peer()];
  for (const engine of gone) engine.ready = false;
  const none = sourceFor(...gone);
  try {
    // A caller deadline shorter than the chain walk's retry backoff (2.5 s of waits alone): only a refusal that does
    // not wait for a peer to come back ends as unavailable rather than at the deadline, however slow the host.
    await assert.rejects(none.read(calls, { lane: 'fresh', signal: AbortSignal.timeout(2_000) }),
      (error: unknown) => error instanceof ChainReadError && error.code === 'upstream_unavailable',
      'a read with no connected peer is refused at once as unavailable, not at its deadline');
    assert.equal(gone.reduce((total, engine) => total + sent(engine), 0), 0);
  } finally { await none.close(); }
}

/** A peer that starts dropping connections mid-session: the failed query moves to the other peer inside
 * the same bounded query, and the failed peer is asked only after healthy ones from then on. (Circuit
 * opening and the single half-open probe are covered by lite-engine-test.) */
async function peerFailsMidSession() {
  const flapping = peer(), steady = peer();
  const source = sourceFor(flapping, steady);
  try {
    valid(await read(source));
    assert.equal(sent(steady), 0, 'the preferred peer serves while healthy');
    flapping.handler = async () => { throw new Error('connection reset'); };
    headDue(); // so the next read starts with a query to the preferred peer
    const before = sent(flapping);
    valid(await read(source));
    assert.equal(sent(flapping), before + 1, 'the failed head query was answered by the other peer inside the same read');
    for (let round = 0; round < 3; round++) valid(await read(source));
    assert.equal(sent(flapping), before + 1, 'a peer that failed is asked only after healthy peers');
    assert.equal(source.health().peers[0].failures, 1);
  } finally { await source.close(); }
}

/** A peer that was fastest and then stops answering in time (overloaded, or a half-open connection that
 * still accepts writes). The hedge answers the first read; after that the slow peer goes behind the
 * fast one, so later reads neither wait for a hedge delay nor resend to it. It is slower, not failed. */
async function slowPeerMovesBehind() {
  for (const [label, wait] of [['slow', () => delay(1_000)], ['hung', () => new Promise<void>(() => {})]] as const) {
    let degraded = false;
    const preferred = peer(async () => { if (degraded) await wait(); });
    const backup = peer();
    const source = sourceFor(preferred, backup);
    try {
      for (let round = 0; round < 3; round++) valid(await read(source));
      assert.ok(sent(backup) === 0, `${label}: the preferred peer serves while it is healthy`);
      degraded = true;
      headDue();
      valid(await read(source));
      assert.ok(sent(backup) > 0, `${label}: the hedge answered the read`);
      const afterFirst = sent(preferred);
      for (let round = 0; round < 5; round++) valid(await read(source));
      // With two peers a hedge from the backup goes to the slow peer, so no new request to it also means that no
      // later read waited out a hedge delay.
      assert.equal(sent(preferred), afterFirst, `${label}: once it lost a hedge race, the slow peer is no longer asked, first or as a hedge`);
      assert.deepEqual(freshHealth(source), [[0, false], [0, false]], `${label}: a slower peer is not a failed peer`);
    } finally { await source.close(); }
  }
}

/** Account state answers are large; one that takes far longer than the peer's small-answer latency is
 * neither timed out at that latency nor resent nor blamed on the peer. */
async function largeAnswerBlamesNoPeer() {
  let large = false;
  const only = peer(async request => { if (request.kind === 'liteServer.getAccountState' && large) await delay(600); });
  const source = sourceFor(only);
  try {
    for (let round = 0; round < 2; round++) valid(await read(source));
    const learned = source.health().peers[0].latencyMs;
    assert.ok(learned !== null, 'the peer latency is learned from small answers');
    large = true;
    const accounts = sent(only, 'liteServer.getAccountState');
    valid(await read(source));
    assert.equal(sent(only, 'liteServer.getAccountState'), accounts + 1, 'the large answer was waited for, not resent');
    const account = only.requests.filter(row => row.request.kind === 'liteServer.getAccountState').at(-1)!;
    assert.equal(account.options.timeout, 1_500, 'an account answer gets the whole attempt budget, not three small-answer latencies');
    assert.equal(source.health().peers[0].latencyMs, learned, 'a large answer does not stretch the small-answer latency');
    assert.deepEqual(freshHealth(source), [[0, false]], 'a slow large answer blames no peer');
  } finally { await source.close(); }
}

/** Twenty users opening the same screen at once: one head query and one account answer per distinct account,
 * through the public service path, all answered from the same block. */
async function concurrentReadsShareLiteWork() {
  let gate!: () => void;
  const opened = new Promise<void>(resolve => { gate = resolve; });
  const only = peer(async () => { await opened; });
  const source = sourceFor(only);
  const config = { ...loadConfig(), network: 'testnet' as const };
  const service = new IndexerService(config, new MemoryStore(config), source, loadOpcodes(), []);
  try {
    const reads = Array.from({ length: 20 }, () => service.readFresh(calls));
    await delay(20); gate();
    const results = await Promise.all(reads);
    assert.ok(results.every(result => result.readContext.head.seqno === 101));
    assert.ok(results.every(result => result.readContext.source === 'proven'), 'the answer says its get-methods ran here on proven state');
    assert.deepEqual(['getMasterchainInfoExt', 'getAccountState', 'getConfigAll', 'runSmcMethod'].map(kind => sent(only, `liteServer.${kind}`)),
      [1, 1, 1, 0], 'concurrent identical reads share one head, one account answer (for the account and its getter) and one configuration proof');
  } finally { await source.close(); }
}

async function main() {
  try {
    await peerDown(); await peerFailsMidSession(); await slowPeerMovesBehind(); await largeAnswerBlamesNoPeer(); await concurrentReadsShareLiteWork();
  } finally { clock.release(); }
  console.log('fresh read failure modes: down, failing, slow and hung peers, large answers and concurrent identical reads passed');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

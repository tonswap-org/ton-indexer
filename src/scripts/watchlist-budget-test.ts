import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { fixtureChainSource, fixtureHead, type ChainFixtureOptions } from './support/chainFixture';
import { registerRoutes } from '../api/routes';
import { loadConfig } from '../config';
import type { RawTransaction } from '../data/dataSource';
import { IndexerService } from '../indexerService';
import { MemoryStore } from '../store/memoryStore';
import { createLogger } from '../utils/logger';
import { loadOpcodes } from '../utils/opcodes';
import { BackfillWorker } from '../workers/backfillWorker';
import { BlockFollower } from '../workers/blockFollower';

/** What one anonymous client can make the service do by asking for account histories, and the budgets
 * that bound it. Every number printed is measured against a counting chain source. */
const opcodes = loadOpcodes(), logger = createLogger('fatal');
const account = (index: number) => `0:${index.toString(16).padStart(64, '0')}`;
const hash = (lt: number) => Buffer.from(BigInt(lt).toString(16).padStart(64, '0'), 'hex').toString('base64');
const tx = (lt: number): RawTransaction => ({ lt: String(lt), hash: hash(lt), prevTransactionLt: String(lt - 1),
  prevTransactionHash: hash(lt - 1), utime: lt, success: true, status: 'success', outMessages: [] });
const range = (newest: number, oldest: number) => Array.from({ length: newest - oldest + 1 }, (_, index) => tx(newest - index));

function rig(overrides: Partial<ReturnType<typeof loadConfig>> = {}, head: (address: string) => number = () => 7) {
  const config = { ...loadConfig(), ...overrides };
  const reads = { state: 0, transactions: 0 };
  const options: ChainFixtureOptions = {
    async getAccountState(address) { reads.state++; const lt = head(address); return { balance: '1', lastTxLt: String(lt), lastTxHash: hash(lt) }; },
    async getTransactions(_address, limit, lt) { reads.transactions++; const newest = Number(lt); return range(newest, Math.max(1, newest - limit + 1)); },
  };
  const source = fixtureChainSource(options), store = new MemoryStore(config);
  const service = new IndexerService(config, store, source, opcodes, []);
  const backfill = new BackfillWorker(config, store, source, opcodes, logger);
  const follower = new BlockFollower(config, store, source, opcodes, logger, service);
  service.setBackfillEnqueue((address: string, client?: string) => (backfill.enqueue as (address: string, client?: string) => void)(address, client));
  (service as any).setCatchUp?.((address: string, signal: AbortSignal) => (follower as any).catchUpWithinAddressLock(address, signal));
  const ask = async (address: string, client: string) => {
    try { return { history: await (service.getTransactions as any)(address, 1, {}, client) as { txs: Array<{ lt: string }> } }; }
    catch (error) { return { refused: error as { status?: number; scope?: string; retryAfterSeconds?: number; name?: string } }; }
  };
  let seqno = 100;
  const nextHead = async () => { const before = { ...reads }; await (follower as any).poll(fixtureHead(++seqno));
    return { state: reads.state - before.state, transactions: reads.transactions - before.transactions }; };
  return { config, reads, store, service, backfill, follower, ask, nextHead };
}

const originalNow = Date.now;
let now = 1_800_000_000_000;

async function oneClientCannotAmplify() {
  // One minute of one client's 'accounts' rate limit in production: 2,000 different addresses, each with a
  // history longer than the first read, so each also asks for a backfill.
  const { config, reads, store, backfill, ask, nextHead } = rig({}, () => 400);
  let admitted = 0, refused = 0;
  for (let index = 1; index <= 2_000; index++) {
    const answer = await ask(account(index), 'visitor-a');
    if (answer.history) admitted++;
    else { refused++; assert.equal(answer.refused.name, 'HistoryBusyError'); assert.equal(answer.refused.status, 429);
      assert.equal(answer.refused.scope, 'client'); assert(answer.refused.retryAfterSeconds! >= 1 && answer.refused.retryAfterSeconds! <= 60); }
  }
  const enrolReads = reads.state + reads.transactions, queued = backfill.getStats().pending, retained = store.getAddressCount();
  const perHead = await nextHead();
  console.log(`one client, 2000 history requests in one minute: ${admitted} read the chain (${enrolReads} lite reads), ${refused} refused; `
    + `${retained} histories retained; ${queued} backfills queued; the next head re-read ${perHead.state} accounts`);
  assert.equal(admitted, config.watchEnrolPerClient, 'a client reads the chain for at most its enrolment budget per window');
  assert.equal(refused, 2_000 - config.watchEnrolPerClient);
  assert(perHead.state <= config.watchMaxPerClient, `one client has at most ${config.watchMaxPerClient} addresses re-read per head`);
  assert(queued <= config.backfillQueuePerClient, `one client holds at most ${config.backfillQueuePerClient} queued backfills`);
  // The refusal is the client's alone: another visitor's first request is served.
  assert((await ask(account(5_000), 'visitor-b')).history);
  now += config.watchEnrolWindowMs;
  assert((await ask(account(5_001), 'visitor-a')).history, 'the budget returns with the next window');
}

async function manyClientsMeetTheGlobalBudget() {
  const { config, ask, nextHead, store } = rig();
  let admitted = 0, service = 0, own = 0;
  for (let client = 0; client < 20; client++) for (let index = 0; index < config.watchEnrolPerClient; index++) {
    const answer = await ask(account(1 + client * 1_000 + index), `client-${client}`);
    if (answer.history) admitted++;
    else if (answer.refused.status === 503) { service++; assert.equal(answer.refused.scope, 'service'); assert(answer.refused.retryAfterSeconds! >= 1); }
    else own++;
  }
  assert.equal(admitted, config.watchEnrolGlobal, 'all clients together read the chain for at most the global budget per window');
  assert.equal(service, 20 * config.watchEnrolPerClient - config.watchEnrolGlobal); assert.equal(own, 0);
  // An address that is already followed costs nothing and is still served while the budget is spent.
  assert((await ask(account(1), 'client-19')).history);
  const perHead = await nextHead();
  assert(store.interest.stats().followed > config.watchRefreshPerHead);
  assert.equal(perHead.state, config.watchRefreshPerHead, 'one head re-reads at most the head budget, whatever is followed');
  console.log(`20 clients, 2400 requests: ${admitted} read the chain, ${service} refused for all; ${store.interest.stats().followed} followed; the next head re-read ${perHead.state}`);
}

async function headBudgetIsSharedFairly() {
  const { store, follower } = rig({ watchRefreshPerHead: 10 });
  const read: string[][] = [];
  (follower as any).refreshAddress = async (address: string) => { read[read.length - 1].push(address); };
  for (let index = 1; index <= 32; index++) store.touch(account(index), 'heavy');
  store.touch(account(101), 'light'); store.touch(account(102), 'light');
  store.touch(account(201));
  for (let head = 0; head < 4; head++) { read.push([]); await (follower as any).poll(fixtureHead(200 + head)); }
  for (const addresses of read) {
    assert.equal(addresses.length, 10);
    assert(addresses.includes(account(201)), 'a release-manifest address is re-read at every head');
    assert(addresses.includes(account(101)) && addresses.includes(account(102)), 'a client following two addresses is not delayed by one following many');
  }
  const heavy = new Set(read.flat().filter(address => Number(BigInt(`0x${address.slice(2)}`)) <= 32));
  assert.equal(heavy.size, 28, 'the heavy client takes the rest of each head in turn, the address that waited longest first');
}

async function evictionKeepsWhatIsLookedAt() {
  const { store, ask } = rig({ maxAddresses: 50, watchEnrolPerClient: 10_000, watchEnrolGlobal: 20_000 });
  for (const index of [1, 2, 3]) assert((await ask(account(index), 'reader')).history);
  for (let index = 1_000; index < 1_500; index++) assert((await ask(account(index), 'scanner')).history);
  assert.equal(store.getAddressCount(), 50);
  for (const index of [1, 2, 3]) assert(store.get(account(index)), 'a history somebody is looking at outlives one a scan has left behind');
  assert(store.get(account(1_499)) && !store.get(account(1_000)));
}

async function unwatchedHistoryIsNotFollowedButStaysCorrect() {
  let lt = 7;
  const { config, reads, ask, nextHead, store } = rig({}, () => lt);
  const address = account(9);
  assert.equal((await ask(address, 'reader')).history!.txs[0].lt, '7');
  assert.deepEqual(await nextHead(), { state: 1, transactions: 0 }, 'a followed address costs one account read per head');
  now += config.watchActiveMs;
  assert.deepEqual(await nextHead(), { state: 0, transactions: 0 }, 'nobody asked within the active window: no head reads it');
  assert(store.get(address), 'the history is still retained');
  lt = 9;
  for (let head = 0; head < 3; head++) assert.deepEqual(await nextHead(), { state: 0, transactions: 0 });
  const before = { ...reads };
  const answer = await ask(address, 'reader');
  assert.deepEqual(answer.history!.txs.slice(0, 3).map(row => row.lt), ['9', '8', '7'], 'the next request brings the history up to the account head');
  assert.deepEqual({ state: reads.state - before.state, transactions: reads.transactions - before.transactions }, { state: 1, transactions: 1 });
  assert.deepEqual(await nextHead(), { state: 1, transactions: 0 }, 'and it is followed again');
  const again = { ...reads };
  assert.equal((await ask(address, 'reader')).history!.txs[0].lt, '9');
  assert.deepEqual(reads, again, 'a followed, current history is served without reading the chain');
}

async function backfillQueueIsBoundedAndFair() {
  const config = { ...loadConfig(), backfillQueueMax: 16, backfillQueuePerClient: 8, backfillConcurrency: 1 };
  const source = fixtureChainSource({}), store = new MemoryStore(config);
  const worker = new BackfillWorker(config, store, source, opcodes, logger);
  const enqueue = worker.enqueue.bind(worker) as (address: string, client?: string) => void;
  const done: string[] = [], held = new Map<string, () => void>();
  (worker as any).processAddress = (address: string) => { done.push(address); return new Promise<void>(resolve => held.set(address, resolve)); };
  const finish = async (address: string) => { held.get(address)!(); await new Promise(resolve => setImmediate(resolve)); };

  // One client: its own share, newest kept.
  for (let index = 1; index <= 20; index++) enqueue(account(index), 'a');
  assert.deepEqual(worker.getStats(), { pending: 8, inflight: 0, dropped: 12 }, 'a client over its share gives up its oldest queued address');
  // A second client fills the queue; a third is still let in, at the cost of whoever holds the most.
  for (let index = 21; index <= 28; index++) enqueue(account(index), 'b');
  assert.equal(worker.getStats().pending, 16);
  enqueue(account(31), 'c'); enqueue(account(32), 'c');
  assert.deepEqual(worker.getStats(), { pending: 16, inflight: 0, dropped: 14 }, 'a full queue never grows');
  // Served in turn: a, b, c, a, b, c, ... and never two at once for one client.
  // The two places came from the longest queues: b's oldest (b is served after a), then a's oldest.
  await (worker as any).tick(); assert.deepEqual(done, [account(14)]);
  await (worker as any).tick(); assert.deepEqual(done, [account(14)], 'the concurrency limit holds');
  await finish(account(14)); await (worker as any).tick();
  await finish(done[1]); await (worker as any).tick();
  await finish(done[2]); await (worker as any).tick();
  const clientOf = (address: string) => { const n = Number(BigInt(`0x${address.slice(2)}`)); return n <= 20 ? 'a' : n <= 28 ? 'b' : 'c'; };
  assert.deepEqual(done.map(clientOf), ['a', 'b', 'c', 'a'], 'clients are served in turn, not in arrival order');
  assert.deepEqual(done.slice(1, 3), [account(22), account(31)]);
  worker.stop();

  const two = new BackfillWorker({ ...config, backfillConcurrency: 2 }, store, source, opcodes, logger);
  const started: string[] = [];
  (two as any).processAddress = (address: string) => { started.push(address); return new Promise<void>(() => undefined); };
  (two.enqueue as typeof enqueue)(account(1), 'a'); (two.enqueue as typeof enqueue)(account(2), 'a');
  await (two as any).tick();
  assert.deepEqual(started, [account(1)], 'one client runs one backfill at a time, however many slots are free');
  (two.enqueue as typeof enqueue)(account(3), 'b');
  await (two as any).tick();
  assert.deepEqual(started, [account(1), account(3)]);
  two.stop();
}

async function refusalsReachTheClient() {
  const { config, service } = rig({ watchEnrolPerClient: 1, watchEnrolGlobal: 2 });
  const app = Fastify();
  registerRoutes(app, config, service);
  try {
    const get = (index: number) => app.inject({ url: `/api/indexer/v1/accounts/${account(index)}/txs` });
    assert.equal((await get(1)).statusCode, 200);
    const limited = await get(2);
    assert.equal(limited.statusCode, 429); assert.equal(limited.json().code, 'rate_limited');
    assert(Number(limited.headers['retry-after']) >= 1 && Number(limited.headers['retry-after']) <= 60);
    assert.equal((await get(1)).statusCode, 200, 'the address it already follows is still served');
  } finally { await app.close(); }
}

function limitsMustKeepOneClientBelowAll() {
  const saved = { ...process.env };
  try {
    const refuses = (values: Record<string, string>, pattern: RegExp) => {
      process.env = { ...saved, ...values }; assert.throws(loadConfig, pattern);
    };
    refuses({ WATCH_ACTIVE_MS: '7200001' }, /WATCH_ACTIVE_MS must not exceed IDLE_TTL_MS/);
    refuses({ WATCH_ENROL_PER_CLIENT: '700' }, /WATCH_ENROL_GLOBAL must be at least twice WATCH_ENROL_PER_CLIENT/);
    refuses({ BACKFILL_QUEUE_MAX: '15' }, /BACKFILL_QUEUE_MAX must be at least twice BACKFILL_QUEUE_PER_CLIENT/);
    refuses({ WATCH_MAX_PER_CLIENT: '0' }, /WATCH_MAX_PER_CLIENT/);
    refuses({ WATCH_REFRESH_PER_HEAD: '0' }, /WATCH_REFRESH_PER_HEAD/);
    process.env = { ...saved, IDLE_TTL_MS: '60000' };
    assert.equal(loadConfig().watchActiveMs, 60_000, 'a history is never followed longer than it is retained');
    process.env = { ...saved };
    const defaults = loadConfig();
    assert.deepEqual([defaults.watchActiveMs, defaults.watchMaxPerClient, defaults.watchRefreshPerHead, defaults.watchEnrolWindowMs,
      defaults.watchEnrolPerClient, defaults.watchEnrolGlobal, defaults.backfillQueueMax, defaults.backfillQueuePerClient],
      [300_000, 32, 200, 60_000, 120, 1_200, 128, 8]);
  } finally { process.env = saved; }
}

async function main() {
  limitsMustKeepOneClientBelowAll();
  Date.now = () => now;
  try {
    await oneClientCannotAmplify();
    await manyClientsMeetTheGlobalBudget();
    await headBudgetIsSharedFairly();
    await evictionKeepsWhatIsLookedAt();
    await unwatchedHistoryIsNotFollowedButStaysCorrect();
    await backfillQueueIsBoundedAndFair();
    await refusalsReachTheClient();
  } finally { Date.now = originalNow; }
  console.log('watchlist budgets: per-client and global enrolment, per-head work and backfill queue bounded; eviction keeps followed histories; unfollowed histories stay correct');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

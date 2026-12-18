import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Address, beginCell, Cell, storeMessage, storeShardAccount, toNano } from '@ton/core';
import { createShardAccount, defaultConfig, Executor, internal, type ExecutorRunTransactionArgs } from '@ton/sandbox';
import { ReplayThreadExecutor, type ReplayReply, type ReplayRequest } from '../runtime/replayExecutor';

const account = new Address(0, Buffer.alloc(32, 5)), sender = new Address(0, Buffer.alloc(32, 6));
const shardAccount = beginCell().store(storeShardAccount(createShardAccount({ address: account, code: Cell.EMPTY, data: Cell.EMPTY, balance: toNano('1') }))).endCell();
const transaction = (lt: bigint): ExecutorRunTransactionArgs => ({
  config: defaultConfig, libs: null, verbosity: 'short', shardAccount: shardAccount.toBoc().toString('base64'),
  message: beginCell().store(storeMessage(internal({ from: sender, to: account, value: toNano('0.1'), body: beginCell().storeUint(Number(lt), 32).endCell() }))).endCell(),
  now: 1_700_000_000, lt, randomSeed: Buffer.alloc(32, 7), ignoreChksig: false, debugEnabled: false,
});
/** The longest the event loop was held while `work` ran: the longest gap between runs of a 1 ms timer. */
const longestHold = async (work: () => Promise<unknown>) => {
  let last = performance.now(), longest = 0;
  const probe = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
  await delay(20); longest = 0; last = performance.now();
  // The timer gets one more turn after the work, so a hold that lasted to the very end is counted.
  try { await work(); await delay(2); } finally { clearInterval(probe); }
  return longest;
};

async function sameAnswerOffTheThread() {
  const inline = await Executor.create(), threaded = new ReplayThreadExecutor();
  try {
    const expected = await inline.runTransaction(transaction(1_000n));
    assert.equal(expected.result.success, true);
    // The emulator's log lines carry wall-clock times; the result is what replay verifies against the chain.
    assert.deepEqual((await threaded.runTransaction(transaction(1_000n))).result, expected.result, 'the thread returns exactly what the emulator returns');
    const [a, b] = await Promise.all([threaded.runTransaction(transaction(2_000n)), threaded.runTransaction(transaction(3_000n))]);
    assert.deepEqual(a.result, (await inline.runTransaction(transaction(2_000n))).result); assert.deepEqual(b.result, (await inline.runTransaction(transaction(3_000n))).result);
    assert.notDeepEqual(a.result, b.result, 'two replays in flight keep their own answers');
    const bad = { ...transaction(1n), config: 'not a config' };
    const outcome = (run: Promise<{ result: unknown }>) => run.then(value => ({ result: value.result }), error => ({ error: String(error.message) }));
    assert.deepEqual(await outcome(threaded.runTransaction(bad)), await outcome(inline.runTransaction(bad)), 'a refused transaction is refused the same way');

    const steps = 96, run = (executor: { runTransaction: typeof inline.runTransaction }) => async () => { for (let i = 0; i < steps; i++) await executor.runTransaction(transaction(BigInt(10_000 + i))); };
    const onThread = await longestHold(run(inline)), offThread = await longestHold(run(threaded));
    console.log(`${steps} transactions: run on the calling thread they hold its event loop up to ${onThread.toFixed(1)} ms at a time; on the replay thread ${offThread.toFixed(1)} ms`);
    assert(offThread < onThread / 3, `the replay thread still held the event loop ${offThread.toFixed(1)} ms (${onThread.toFixed(1)} ms inline)`);
  } finally { await threaded.close(); }
}

/** A stand-in thread whose answers the test decides. */
class FakeThread extends EventEmitter {
  requests: ReplayRequest[] = []; terminated = 0; unrefed = 0;
  postMessage(request: ReplayRequest) { this.requests.push(request); }
  async terminate() { this.terminated++; return 0; }
  unref() { this.unrefed++; }
  answer(reply: Omit<ReplayReply, 'id'>, index = this.requests.length - 1) { this.emit('message', { id: this.requests[index].id, ...reply }); }
}
async function failuresAreBounded() {
  const threads: FakeThread[] = [];
  const executor = new ReplayThreadExecutor(() => { const thread = new FakeThread(); threads.push(thread); return thread as any; }, { stepMs: 40, idleMs: 30 });
  const ok = { result: { success: true as const, transaction: 't', shardAccount: 's', vmLog: '', actions: null }, logs: '', debugLogs: '' } as any;

  const first = executor.runTransaction(transaction(1n));
  assert.equal(threads.length, 1, 'the thread starts with the first replay'); assert.equal(threads[0].unrefed, 1, 'and never keeps the process alive');
  assert.equal(typeof threads[0].requests[0].args.message, 'string'); assert.equal(Cell.fromBase64(threads[0].requests[0].args.message).hash().equals(transaction(1n).message.hash()), true);
  threads[0].answer({ result: ok }); assert.deepEqual(await first, ok);
  const second = executor.runTransaction(transaction(2n)); assert.equal(threads.length, 1, 'one thread serves every replay');
  threads[0].answer({ error: 'emulator refused' }); await assert.rejects(second, /emulator refused/);

  // An unused thread is stopped; the next replay starts another.
  await delay(60); assert.equal(threads[0].terminated, 1);
  const third = executor.runTransaction(transaction(3n)), fourth = executor.runTransaction(transaction(4n));
  assert.equal(threads.length, 2);
  // A thread that dies takes only its own transactions with it.
  threads[1].emit('error', new Error('out of memory'));
  await assert.rejects(third, /Historical replay thread failed: out of memory/); await assert.rejects(fourth, /thread failed/);
  assert.equal(threads[1].terminated, 1);
  // A transaction that never comes back is abandoned with its thread.
  const stuck = executor.runTransaction(transaction(5n)); assert.equal(threads.length, 3);
  const started = Date.now(); await assert.rejects(stuck, /timed out/); assert(Date.now() - started < 1_000); assert.equal(threads[2].terminated, 1);
  threads[2].answer({ result: ok }, 0);   // a late answer from the abandoned thread is ignored
  const sixth = executor.runTransaction(transaction(6n)); assert.equal(threads.length, 4);
  await executor.close(); await assert.rejects(sixth, /stopped/); assert.equal(threads[3].terminated, 1);
  const refusing = new ReplayThreadExecutor(() => { throw new Error('no threads'); });
  await assert.rejects(refusing.runTransaction(transaction(7n)), /no threads/);
  assert.throws(() => executor.runGetMethod(), /transactions only/);
}

async function main() {
  // The executor's own timers never keep a process alive, so the test does while it waits on them.
  const alive = setInterval(() => undefined, 1_000);
  try {
    await sameAnswerOffTheThread();
    await failuresAreBounded();
    console.log('replay thread ok: same answers off the HTTP thread, one lazy thread, bounded failures');
  } finally { clearInterval(alive); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

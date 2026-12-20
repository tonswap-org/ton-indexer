import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Address, beginCell, Cell, storeMessage, storeShardAccount, toNano, type TupleItem } from '@ton/core';
import { createShardAccount, defaultConfig, Executor, internal, type ExecutorGetMethodArgs, type ExecutorRunTransactionArgs } from '@ton/sandbox';
import { decodeGetterArgs, EMULATOR_RUN_TIMEOUT_MS, EmulatorThreadExecutor, encodeGetterArgs, type EmulatorReply, type EmulatorRequest } from '../runtime/emulatorExecutor';

const account = new Address(0, Buffer.alloc(32, 5)), sender = new Address(0, Buffer.alloc(32, 6));
const shardAccount = beginCell().store(storeShardAccount(createShardAccount({ address: account, code: Cell.EMPTY, data: Cell.EMPTY, balance: toNano('1') }))).endCell();
const transaction = (lt: bigint): ExecutorRunTransactionArgs => ({
  config: defaultConfig, libs: null, verbosity: 'short', shardAccount: shardAccount.toBoc().toString('base64'),
  message: beginCell().store(storeMessage(internal({ from: sender, to: account, value: toNano('0.1'), body: beginCell().storeUint(Number(lt), 32).endCell() }))).endCell(),
  now: 1_700_000_000, lt, randomSeed: Buffer.alloc(32, 7), ignoreChksig: false, debugEnabled: false,
});
/** A get-method that returns its argument plus the account's balance: BALANCE (F827) FIRST, ADD. */
const getter = (stack: TupleItem[]): ExecutorGetMethodArgs => ({ code: beginCell().storeUint(0xf827, 16).storeUint(0x6f10, 16).storeUint(0xa0, 8).endCell(),
  data: Cell.EMPTY, methodId: 0x10000, stack, config: defaultConfig, verbosity: 'short', address: account, unixTime: 1_700_000_000,
  balance: 5n, randomSeed: Buffer.alloc(32), gasLimit: 300_000n, debugEnabled: false });
/** The longest the event loop was held while `work` ran: the most CPU time this thread spent between two runs of a
 * 1 ms timer. It counts this thread's own CPU time, so time the host gave to other processes (which delays the
 * timer just as much on a loaded machine) is not counted as a hold. */
const threadCpuMs = () => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1_000; };
const longestHold = async (work: () => Promise<unknown>) => {
  let last = threadCpuMs(), longest = 0;
  const probe = setInterval(() => { const now = threadCpuMs(); longest = Math.max(longest, now - last); last = now; }, 1);
  await delay(20); longest = 0; last = threadCpuMs();
  // The timer gets one more turn after the work, so a hold that lasted to the very end is counted.
  try { await work(); await delay(2); } finally { clearInterval(probe); }
  return longest;
};

async function sameAnswerOffTheThread() {
  const inline = await Executor.create(), threaded = new EmulatorThreadExecutor();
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
    console.log(`${steps} transactions: run on the calling thread they hold its event loop up to ${onThread.toFixed(1)} ms of its CPU at a time; on the emulator thread ${offThread.toFixed(1)} ms`);
    assert(offThread < onThread / 3, `the emulator thread still held the event loop ${offThread.toFixed(1)} ms (${onThread.toFixed(1)} ms inline)`);
    // Get-methods cross as BOCs and come back exactly as the emulator answers them, interleaved with transactions.
    const [threadedGetter, replay] = await Promise.all([threaded.runGetMethod(getter([{ type: 'int', value: 7n }])), threaded.runTransaction(transaction(4_000n))]);
    // The emulator's log lines carry wall-clock times; the output is what the getter answers.
    assert.deepEqual(threadedGetter.output, (await inline.runGetMethod(getter([{ type: 'int', value: 7n }]))).output, 'a get-method on the thread answers as inline');
    assert.equal(threadedGetter.output.success && threadedGetter.output.vm_exit_code, 0); assert.equal(replay.result.success, true);
    const getterSteps = 256, getters = (executor: { runGetMethod: typeof inline.runGetMethod }) => async () => {
      await Promise.all(Array.from({ length: getterSteps }, (_, i) => executor.runGetMethod(getter([{ type: 'int', value: BigInt(i) }])))); };
    const gettersOnThread = await longestHold(getters(inline)), gettersOffThread = await longestHold(getters(threaded));
    console.log(`${getterSteps} get-methods: inline hold ${gettersOnThread.toFixed(1)} ms of CPU, emulator thread ${gettersOffThread.toFixed(1)} ms`);
    assert(gettersOffThread < gettersOnThread, 'get-methods leave the event loop free');
    // One account's code and data cross as the same BOC for every get-method and are not serialized again on
    // either side; the cell the thread hands the emulator is the one sent, and its BOC is the bytes it came as.
    const code = getter([]).code, sentOnce = encodeGetterArgs(getter([]));
    assert.equal(encodeGetterArgs({ ...getter([]), code }).code, encodeGetterArgs({ ...getter([]), code }).code);
    const received = decodeGetterArgs(sentOnce), again = decodeGetterArgs(sentOnce);
    assert.equal(received.code, again.code, 'a BOC received again is the cell already decoded');
    assert(received.code.equals(code) && received.code.hash().equals(code.hash()));
    assert.equal(received.code.toBoc().toString('base64'), sentOnce.code); 
  } finally { await threaded.close(); }
}

/** A stand-in thread whose answers the test decides. */
class FakeThread extends EventEmitter {
  requests: EmulatorRequest[] = []; terminated = 0; unrefed = 0;
  postMessage(request: EmulatorRequest) { this.requests.push(request); }
  async terminate() { this.terminated++; return 0; }
  unref() { this.unrefed++; }
  answer(reply: Omit<EmulatorReply, 'id'>, index = this.requests.length - 1) { this.emit('message', { id: this.requests[index].id, ...reply }); }
}
async function failuresAreBounded() {
  const threads: FakeThread[] = [];
  const executor = new EmulatorThreadExecutor(() => { const thread = new FakeThread(); threads.push(thread); return thread as any; }, { runMs: 40, idleMs: 30 });
  const ok = { result: { success: true as const, transaction: 't', shardAccount: 's', vmLog: '', actions: null }, logs: '', debugLogs: '' } as any;

  const first = executor.runTransaction(transaction(1n));
  assert.equal(threads.length, 1, 'the thread starts with the first replay'); assert.equal(threads[0].unrefed, 1, 'and never keeps the process alive');
  const sent = threads[0].requests[0];
  assert(sent.kind === 'transaction'); assert.equal(typeof sent.args.message, 'string'); assert.equal(Cell.fromBase64(sent.args.message).hash().equals(transaction(1n).message.hash()), true);
  threads[0].answer({ result: ok }); assert.deepEqual(await first, ok);
  const second = executor.runTransaction(transaction(2n)); assert.equal(threads.length, 1, 'one thread serves every replay');
  threads[0].answer({ error: 'emulator refused' }); await assert.rejects(second, /emulator refused/);

  // An unused thread is stopped; the next replay starts another.
  await delay(60); assert.equal(threads[0].terminated, 1);
  const third = executor.runTransaction(transaction(3n)), fourth = executor.runTransaction(transaction(4n));
  assert.equal(threads.length, 2);
  // A thread that dies takes only its own transactions with it.
  threads[1].emit('error', new Error('out of memory'));
  await assert.rejects(third, /Emulator thread failed: out of memory/); await assert.rejects(fourth, /thread failed/);
  assert.equal(threads[1].terminated, 1);
  // A transaction that never comes back is abandoned with its thread.
  const stuck = executor.runTransaction(transaction(5n)); assert.equal(threads.length, 3);
  // Its own 40 ms limit ended it, not the ten-second default (a bound far from any host's timer delay).
  const started = Date.now(); await assert.rejects(stuck, /timed out/); assert(Date.now() - started < EMULATOR_RUN_TIMEOUT_MS); assert.equal(threads[2].terminated, 1);
  threads[2].answer({ result: ok }, 0);   // a late answer from the abandoned thread is ignored
  const sixth = executor.runTransaction(transaction(6n)); assert.equal(threads.length, 4);
  await executor.close(); await assert.rejects(sixth, /stopped/); assert.equal(threads[3].terminated, 1);
  const refusing = new EmulatorThreadExecutor(() => { throw new Error('no threads'); });
  await assert.rejects(refusing.runTransaction(transaction(7n)), /no threads/);
  assert.throws(() => executor.runTickTock(), /transactions and get-methods only/);
}

async function main() {
  // The executor's own timers never keep a process alive, so the test does while it waits on them.
  const alive = setInterval(() => undefined, 1_000);
  try {
    await sameAnswerOffTheThread();
    await failuresAreBounded();
    console.log('emulator thread ok: same transaction and get-method answers off the HTTP thread, one lazy thread, bounded failures');
  } finally { clearInterval(alive); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

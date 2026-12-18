import assert from 'node:assert/strict';
import { createOperationEvidenceGate, EvidenceBusyError, EVIDENCE_GATE_LIMITS } from '../runtime/operationEvidenceGate';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
/** Jobs that run until released, in start order. */
function blockers() {
  const started: Array<{ signal: AbortSignal; name: string; release(): void }> = [];
  const block = (name: string) => (signal: AbortSignal) => new Promise<string>((resolve, reject) => {
    started.push({ signal, name, release: () => resolve(name) });
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  return { started, block, names: () => started.map(job => job.name) };
}
const unavailable = () => Error('busy or stopped');
const busy = (scope: 'client' | 'service', retryAfterSeconds?: number) => (error: unknown) => error instanceof EvidenceBusyError && error.scope === scope
  && error.status === (scope === 'client' ? 429 : 503) && Number.isSafeInteger(error.retryAfterSeconds) && error.retryAfterSeconds >= 1
  && (retryAfterSeconds === undefined || error.retryAfterSeconds === retryAfterSeconds);

async function main() {
  // Keep the event loop alive while the gate's own timers stay unref'd.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    {
      // A request that finds both slots taken waits for one instead of being refused.
      const gate = createOperationEvidenceGate(), { started, block, names } = blockers();
      const caller = new AbortController();
      const first = gate.run(block('first'), unavailable, caller.signal, 'a'), second = gate.run(block('second'), unavailable, undefined, 'b');
      const third = gate.run(block('third'), unavailable, undefined, 'c');
      let thirdSettled = false; void third.then(() => { thirdSettled = true; }, () => { thirdSettled = true; });
      await tick();
      assert.deepEqual(names(), ['first', 'second'], 'only two collections run at once');
      assert.equal(thirdSettled, false, 'the third request waits');
      assert.deepEqual({ active: gate.stats().active, waiting: gate.stats().waiting }, { active: 2, waiting: 1 });
      const rejected = assert.rejects(first, /caller stopped/);
      caller.abort(Error('caller stopped')); await rejected;
      assert(started[0].signal.aborted); assert(!started[1].signal.aborted, 'one caller cannot cancel another');
      await tick();
      assert.deepEqual(names(), ['first', 'second', 'third'], 'the freed slot goes to the waiting request');
      started[2].release(); assert.equal(await third, 'third');
      let observations = 0;
      assert.equal(await gate.run(async () => ++observations, unavailable), 1);
      assert.equal(await gate.run(async () => ++observations, unavailable), 2, 'a completed current observation is never reused');
      const preAborted = new AbortController(); preAborted.abort(Error('before work'));
      await assert.rejects(gate.run(async () => { observations++; }, unavailable, preAborted.signal), /before work/); assert.equal(observations, 2);
      // Shutdown stops running work and refuses whoever still waits.
      const held = gate.run(block('held'), unavailable, undefined, 'd'), waiting = gate.run(block('waiting'), unavailable, undefined, 'e');
      await tick();
      const stopped = assert.rejects(second, /service stopped/), heldStopped = assert.rejects(held, /service stopped/), refused = assert.rejects(waiting, /busy or stopped/);
      await gate.stop(); await Promise.all([stopped, heldStopped, refused]);
      assert(started[1].signal.aborted); assert(!names().includes('waiting'), 'a waiting request never starts after shutdown');
      await assert.rejects(gate.run(block('late'), unavailable), /stopped/);
    }
    {
      // A freed slot goes to the client with the fewest running collections, then to the earliest arrival.
      const gate = createOperationEvidenceGate(), { started, block, names } = blockers();
      const jobs = ['a1', 'a2', 'a3', 'a4'].map(name => gate.run(block(name), unavailable, undefined, 'a'));
      await assert.rejects(gate.run(block('a5'), unavailable, undefined, 'a'), busy('client', 1), 'one client holds at most four places');
      const other = gate.run(block('b1'), unavailable, undefined, 'b'), later = gate.run(block('c1'), unavailable, undefined, 'c');
      await tick(); assert.deepEqual(names(), ['a1', 'a2']);
      started[0].release(); await jobs[0]; await tick();
      assert.deepEqual(names(), ['a1', 'a2', 'b1'], 'a later client is served before the busy client\'s own backlog');
      started[1].release(); await jobs[1]; await tick();
      assert.deepEqual(names(), ['a1', 'a2', 'b1', 'c1']);
      started[2].release(); await other; await tick();
      assert.deepEqual(names(), ['a1', 'a2', 'b1', 'c1', 'a3'], 'the backlog follows in arrival order');
      started[3].release(); started[4].release(); await later; await tick(); started[5].release();
      assert.deepEqual(await Promise.all(jobs), ['a1', 'a2', 'a3', 'a4']);
      assert.deepEqual({ active: gate.stats().active, waiting: gate.stats().waiting }, { active: 0, waiting: 0 });
      await gate.stop();
    }
    {
      // The queue is bounded, and a refusal names the time the measured work needs to make room.
      let now = 0;
      const gate = createOperationEvidenceGate({ concurrency: 1, waiting: 2, waitMs: 20_000, serviceMs: 3_000, now: () => now });
      const { started, block } = blockers();
      const running = gate.run(block('r'), unavailable, undefined, 'a');
      const queued = [gate.run(block('q1'), unavailable, undefined, 'b'), gate.run(block('q2'), unavailable, undefined, 'c')];
      await assert.rejects(gate.run(block('q3'), unavailable, undefined, 'd'), busy('service', 3), 'one 3 s collection must finish before the queue has room');
      await tick(); now = 5_000; started[0].release(); await running;
      assert.equal(gate.stats().serviceMs, 3_400, 'service time follows the measured collections');
      // At 3.4 s per collection only one waiter can start within a 4 s wait.
      const strict = createOperationEvidenceGate({ concurrency: 1, waitMs: 4_000, serviceMs: 3_400 }), held = blockers();
      const holder = strict.run(held.block('r'), unavailable, undefined, 'a'), one = strict.run(held.block('q1'), unavailable, undefined, 'b');
      await assert.rejects(strict.run(held.block('q2'), unavailable, undefined, 'c'), busy('service', 4), 'a request that cannot start within the wait is refused at once');
      await tick(); held.started[0].release(); await holder; await tick(); held.started[1].release(); await one; await strict.stop();
      await tick(); started[1].release(); await queued[0]; await tick(); started[2].release(); await queued[1]; await gate.stop();
    }
    {
      // The wait has its own deadline; a caller that leaves, or whose wait ends, gives its place back.
      const gate = createOperationEvidenceGate({ concurrency: 1, waitMs: 30, serviceMs: 10 }), { started, block, names } = blockers();
      const running = gate.run(block('r'), unavailable, undefined, 'a');
      const caller = new AbortController(), left = gate.run(block('left'), unavailable, caller.signal, 'b');
      const expired = gate.run(block('expired'), unavailable, undefined, 'c');
      const leftRejected = assert.rejects(left, /left the queue/); caller.abort(Error('left the queue')); await leftRejected;
      assert.equal(gate.stats().waiting, 1);
      await assert.rejects(expired, busy('service'));
      assert.deepEqual({ active: gate.stats().active, waiting: gate.stats().waiting }, { active: 1, waiting: 0 });
      started[0].release(); await running; await tick();
      assert.deepEqual(names(), ['r'], 'neither abandoned request starts later');
      const timed = createOperationEvidenceGate({ timeoutMs: 10 });
      await assert.rejects(timed.run(block('slow'), unavailable), /deadline/); await timed.stop(); await gate.stop();
    }
    const refusals: string[] = [], waits: number[] = [];
    const observed = createOperationEvidenceGate({ concurrency: 1, waiting: 0, observe: (event, detail) => {
      if (event === 'refused') refusals.push(detail.scope!); else waits.push(detail.waitedMs!);
    } }), { started, block } = blockers();
    const only = observed.run(block('only'), unavailable);
    await assert.rejects(observed.run(block('none'), unavailable, undefined, 'x'), busy('service'), 'without a queue the refusal is immediate and still says when to retry');
    await tick(); started[0].release(); await only; await observed.stop();
    assert.deepEqual(refusals, ['service']); assert.equal(waits.length, 1);
    for (const invalid of [{ timeoutMs: 0 }, { timeoutMs: 20_001 }, { timeoutMs: 1.1 }, { timeoutMs: NaN }, { concurrency: 0 }, { concurrency: 65 },
      { waiting: -1 }, { waitMs: 0 }, { waitMs: 20_001 }, { perClient: 0 }, { serviceMs: 0 }]) assert.throws(() => createOperationEvidenceGate(invalid));
    assert.deepEqual({ ...EVIDENCE_GATE_LIMITS }, { concurrency: 2, waitMs: 4_000, waiting: 32, perClient: 4, timeoutMs: 20_000, serviceMs: 1_000 });
    console.log('Shared evidence cap, bounded fair wait, per-client share, measured retry time, independent cancellation, abort-before-work, deadlines, no completed-result reuse and shutdown passed.');
  } finally { clearInterval(keepAlive); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

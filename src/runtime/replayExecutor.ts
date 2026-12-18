import { Worker } from 'node:worker_threads';
import type { ExecutorEmulationResult as EmulationResult, IExecutor, ExecutorRunTransactionArgs as RunTransactionArgs } from '@ton/sandbox';

export type ReplayRequest = { id: number; args: Omit<RunTransactionArgs, 'message' | 'randomSeed'> & { message: string; randomSeed: Uint8Array | null } };
export type ReplayReply = { id: number; result?: EmulationResult; error?: string };
type Thread = Pick<Worker, 'on' | 'postMessage' | 'terminate' | 'unref'>;
type Pending = { resolve(result: EmulationResult): void; reject(error: Error): void; timer: NodeJS.Timeout };

/** A transaction that has not come back in this long is abandoned with its thread: the emulator
 * cannot be interrupted, and a healthy one answers in well under a second. */
export const REPLAY_STEP_TIMEOUT_MS = 10_000;
/** An unused thread is stopped after this long; the emulator and its isolate cost memory, and
 * replays come in bursts. The next replay starts a new one. */
export const REPLAY_THREAD_IDLE_MS = 60_000;

/** Runs historical-replay transactions on a worker thread, so the HTTP thread only hands a
 * transaction over and reads the answer back. The thread starts with the first replay, is replaced
 * after a failure or a timeout, and never keeps the process alive. */
export class ReplayThreadExecutor implements IExecutor {
  private thread?: Thread;
  private next = 0;
  private idle?: NodeJS.Timeout;
  private readonly pending = new Map<number, Pending>();
  constructor(private readonly spawn: () => Thread = () => new Worker(require.resolve('./replayThread')),
    private readonly limits = { stepMs: REPLAY_STEP_TIMEOUT_MS, idleMs: REPLAY_THREAD_IDLE_MS }) {}

  runTransaction(args: RunTransactionArgs): Promise<EmulationResult> {
    return new Promise((resolve, reject) => {
      const id = this.next++;
      try {
        const thread = this.start();
        clearTimeout(this.idle);
        const timer = setTimeout(() => this.drop(thread, 'Historical replay execution timed out.'), this.limits.stepMs);
        timer.unref();
        this.pending.set(id, { resolve, reject, timer });
        thread.postMessage({ id, args: { ...args, message: args.message.toBoc().toString('base64'), randomSeed: args.randomSeed ? new Uint8Array(args.randomSeed) : null } } satisfies ReplayRequest);
      } catch (error) { this.settle(id); reject(error as Error); }
    });
  }
  runGetMethod(): never { throw new Error('The replay thread runs transactions only.'); }
  runTickTock(): never { throw new Error('The replay thread runs transactions only.'); }

  /** Stops the thread; anything still running is refused. */
  async close(): Promise<void> { if (this.thread) this.drop(this.thread, 'Historical replay stopped.'); }

  private start(): Thread {
    if (this.thread) return this.thread;
    const thread = this.thread = this.spawn();
    thread.unref();
    thread.on('message', (reply: ReplayReply) => {
      const job = this.settle(reply.id);
      if (!job) return;
      if (reply.result) job.resolve(reply.result); else job.reject(new Error(reply.error ?? 'Historical replay execution unavailable.'));
      if (!this.pending.size && this.thread === thread) {
        this.idle = setTimeout(() => { if (!this.pending.size) this.drop(thread, 'Historical replay stopped.'); }, this.limits.idleMs);
        this.idle.unref();
      }
    });
    thread.on('error', (error: unknown) => this.drop(thread, `Historical replay thread failed: ${error instanceof Error ? error.message : String(error)}`));
    thread.on('exit', () => this.drop(thread, 'Historical replay thread stopped.'));
    return thread;
  }
  private settle(id: number): Pending | undefined {
    const job = this.pending.get(id);
    if (job) { clearTimeout(job.timer); this.pending.delete(id); }
    return job;
  }
  /** Give up this thread and every transaction it holds; they are all its own, since a new thread
   * starts only after the old one was dropped. */
  private drop(thread: Thread, reason: string) {
    if (this.thread !== thread) return;
    this.thread = undefined; clearTimeout(this.idle);
    for (const id of [...this.pending.keys()]) this.settle(id)!.reject(new Error(reason));
    void thread.terminate();
  }
}

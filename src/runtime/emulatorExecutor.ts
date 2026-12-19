import { Worker } from 'node:worker_threads';
import { Address, Cell, parseTuple, serializeTuple } from '@ton/core';
import type { ExecutorEmulationResult as EmulationResult, ExecutorGetMethodArgs as GetMethodArgs, ExecutorGetMethodResult as GetMethodResult,
  IExecutor, ExecutorRunTransactionArgs as RunTransactionArgs } from '@ton/sandbox';

/** What crosses to the thread: cells as BOCs, the address as text, buffers as bytes. */
type WireTransaction = Omit<RunTransactionArgs, 'message' | 'randomSeed'> & { message: string; randomSeed: Uint8Array | null };
type WireGetter = Omit<GetMethodArgs, 'code' | 'data' | 'stack' | 'libs' | 'address' | 'randomSeed'>
  & { code: string; data: string; stack: string; libs: string | null; address: string; randomSeed: Uint8Array };
export type EmulatorRequest = { id: number } & ({ kind: 'transaction'; args: WireTransaction } | { kind: 'getter'; args: WireGetter });
export type EmulatorReply = { id: number; result?: EmulationResult | GetMethodResult; error?: string };
type Thread = Pick<Worker, 'on' | 'postMessage' | 'terminate' | 'unref'>;
type Pending = { resolve(result: EmulationResult | GetMethodResult): void; reject(error: Error): void; timer: NodeJS.Timeout };

/** A run that has not come back in this long is abandoned with its thread: the emulator cannot be interrupted,
 * and a healthy one answers a transaction in well under a second and a get-method in milliseconds. */
export const EMULATOR_RUN_TIMEOUT_MS = 10_000;
/** An unused thread is stopped after this long; the emulator and its isolate cost memory, and runs come in
 * bursts. The next run starts a new one. */
export const EMULATOR_THREAD_IDLE_MS = 60_000;

/** BOCs of cells already sent, by cell. The get-methods one batch runs on one account share its code and data
 * cells, and serializing a large contract's code takes tens of milliseconds of this thread. */
const sentBocs = new WeakMap<Cell, string>();
const bocOf = (cell: Cell): string => {
  let boc = sentBocs.get(cell);
  if (boc === undefined) sentBocs.set(cell, boc = cell.toBoc().toString('base64'));
  return boc;
};
/** Cells received lately, by BOC, on the emulator thread. Each is the decoded cell answering `toBoc` with the
 * bytes it came as (cells are frozen, so through an object over it), so the emulator, which takes BOCs, gets them
 * without serializing the cell again. */
const receivedCells = new Map<string, Cell>();
const RECEIVED_CELLS = 32;
function receivedCell(boc: string): Cell {
  let cell = receivedCells.get(boc);
  if (cell) receivedCells.delete(boc);
  else {
    const bytes = Buffer.from(boc, 'base64');
    cell = Object.create(Cell.fromBoc(bytes)[0], { toBoc: { value: () => Buffer.from(bytes) } }) as Cell;
  }
  receivedCells.set(boc, cell);
  if (receivedCells.size > RECEIVED_CELLS) receivedCells.delete(receivedCells.keys().next().value!);
  return cell;
}

export const encodeGetterArgs = (args: GetMethodArgs): WireGetter => ({ ...args, code: bocOf(args.code), data: bocOf(args.data),
  stack: serializeTuple(args.stack).toBoc().toString('base64'), libs: args.libs ? bocOf(args.libs) : null,
  address: args.address.toRawString(), randomSeed: new Uint8Array(args.randomSeed) });
export const decodeGetterArgs = (args: WireGetter): GetMethodArgs => ({ ...args, code: receivedCell(args.code), data: receivedCell(args.data),
  stack: parseTuple(Cell.fromBase64(args.stack)), libs: args.libs ? receivedCell(args.libs) : undefined, address: Address.parse(args.address),
  randomSeed: Buffer.from(args.randomSeed) });

/** Runs the TVM emulator (historical-replay transactions and get-methods) on a worker thread, so the HTTP
 * thread only hands a run over and reads the answer back. The thread starts with the first run, is replaced
 * after a failure or a timeout, and never keeps the process alive. */
export class EmulatorThreadExecutor implements IExecutor {
  private thread?: Thread;
  private next = 0;
  private idle?: NodeJS.Timeout;
  private readonly pending = new Map<number, Pending>();
  constructor(private readonly spawn: () => Thread = () => new Worker(require.resolve('./emulatorThread')),
    private readonly limits = { runMs: EMULATOR_RUN_TIMEOUT_MS, idleMs: EMULATOR_THREAD_IDLE_MS }) {}

  runTransaction(args: RunTransactionArgs): Promise<EmulationResult> {
    return this.run({ kind: 'transaction', args: { ...args, message: args.message.toBoc().toString('base64'),
      randomSeed: args.randomSeed ? new Uint8Array(args.randomSeed) : null } }) as Promise<EmulationResult>;
  }
  runGetMethod(args: GetMethodArgs): Promise<GetMethodResult> {
    return this.run({ kind: 'getter', args: encodeGetterArgs(args) }) as Promise<GetMethodResult>;
  }
  runTickTock(): never { throw new Error('The emulator thread runs transactions and get-methods only.'); }

  /** Stops the thread; anything still running is refused. */
  async close(): Promise<void> { if (this.thread) this.drop(this.thread, 'Emulator stopped.'); }

  private run(request: { kind: 'transaction'; args: WireTransaction } | { kind: 'getter'; args: WireGetter }): Promise<EmulationResult | GetMethodResult> {
    return new Promise((resolve, reject) => {
      const id = this.next++;
      try {
        const thread = this.start();
        clearTimeout(this.idle);
        const timer = setTimeout(() => this.drop(thread, 'Emulator run timed out.'), this.limits.runMs);
        timer.unref();
        this.pending.set(id, { resolve, reject, timer });
        thread.postMessage({ id, ...request } as EmulatorRequest);
      } catch (error) { this.settle(id); reject(error as Error); }
    });
  }
  private start(): Thread {
    if (this.thread) return this.thread;
    const thread = this.thread = this.spawn();
    thread.unref();
    thread.on('message', (reply: EmulatorReply) => {
      const job = this.settle(reply.id);
      if (!job) return;
      if (reply.result) job.resolve(reply.result); else job.reject(new Error(reply.error ?? 'Emulator run unavailable.'));
      if (!this.pending.size && this.thread === thread) {
        this.idle = setTimeout(() => { if (!this.pending.size) this.drop(thread, 'Emulator stopped.'); }, this.limits.idleMs);
        this.idle.unref();
      }
    });
    thread.on('error', (error: unknown) => this.drop(thread, `Emulator thread failed: ${error instanceof Error ? error.message : String(error)}`));
    thread.on('exit', () => this.drop(thread, 'Emulator thread stopped.'));
    return thread;
  }
  private settle(id: number): Pending | undefined {
    const job = this.pending.get(id);
    if (job) { clearTimeout(job.timer); this.pending.delete(id); }
    return job;
  }
  /** Give up this thread and every run it holds; they are all its own, since a new thread starts only after
   * the old one was dropped. */
  private drop(thread: Thread, reason: string) {
    if (this.thread !== thread) return;
    this.thread = undefined; clearTimeout(this.idle);
    for (const id of [...this.pending.keys()]) this.settle(id)!.reject(new Error(reason));
    void thread.terminate();
  }
}

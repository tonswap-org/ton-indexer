import { parentPort } from 'node:worker_threads';
import { Cell } from '@ton/core';
import { Executor } from '@ton/sandbox';
import type { ReplayReply, ReplayRequest } from './replayExecutor';

/** The TVM emulator, on a thread of its own: one transaction is tens of milliseconds of synchronous
 * WebAssembly, and a replay is up to 32 of them. */
let engine: Promise<Executor> | undefined;
parentPort!.on('message', async ({ id, args }: ReplayRequest) => {
  let reply: ReplayReply;
  try {
    const executor = await (engine ??= Executor.create());
    reply = { id, result: await executor.runTransaction({ ...args, message: Cell.fromBase64(args.message),
      randomSeed: args.randomSeed ? Buffer.from(args.randomSeed) : null }) };
  } catch (error) { reply = { id, error: error instanceof Error ? error.message : String(error) }; }
  parentPort!.postMessage(reply);
});

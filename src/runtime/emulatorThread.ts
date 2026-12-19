import { parentPort } from 'node:worker_threads';
import { Cell } from '@ton/core';
import { Executor } from '@ton/sandbox';
import { decodeGetterArgs, type EmulatorReply, type EmulatorRequest } from './emulatorExecutor';

/** The TVM emulator, on a thread of its own: one transaction is tens of milliseconds of synchronous
 * WebAssembly and a replay is up to 32 of them; one get-method is a few milliseconds and a read batch up to 32. */
let engine: Promise<Executor> | undefined;
parentPort!.on('message', async (request: EmulatorRequest) => {
  let reply: EmulatorReply;
  try {
    const executor = await (engine ??= Executor.create());
    reply = { id: request.id, result: request.kind === 'getter'
      ? await executor.runGetMethod(decodeGetterArgs(request.args))
      : await executor.runTransaction({ ...request.args, message: Cell.fromBase64(request.args.message),
        randomSeed: request.args.randomSeed ? Buffer.from(request.args.randomSeed) : null }) };
  } catch (error) { reply = { id: request.id, error: error instanceof Error ? error.message : String(error) }; }
  parentPort!.postMessage(reply);
});

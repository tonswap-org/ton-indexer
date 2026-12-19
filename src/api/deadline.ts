import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Socket } from 'node:net';
import { ChainReadError } from '../data/dataSource';
import { sendError } from './errors';

export const ROUTE_DEADLINE_MS = { getter: 5000, fresh: 18000, balances: 5000, snapshot: 10000, rpc: 5000 } as const;
// One close listener per keep-alive socket, even when many requests finish before their deadlines.
const sockets = new WeakMap<Socket, { listeners: Set<() => void>; close(): void }>();
export function requestDeadline(request: FastifyRequest, ms: number): AbortSignal {
  const controller = new AbortController(), raw = request.raw, socket = raw.socket;
  let watched = sockets.get(socket);
  if (!watched) {
    const listeners = new Set<() => void>();
    watched = { listeners, close() { [...listeners].forEach(listener => listener()); } };
    sockets.set(socket, watched); socket.once('close', watched.close);
  }
  const cleanup = () => {
    clearTimeout(timer); raw.off('aborted', closed); watched!.listeners.delete(closed);
    if (!watched!.listeners.size) { socket.off('close', watched!.close); sockets.delete(socket); }
  };
  const finish = (code: 'upstream_timeout' | 'upstream_unavailable') => { cleanup(); controller.abort(new ChainReadError(code)); };
  const closed = () => finish('upstream_unavailable');
  const timer = setTimeout(() => finish('upstream_timeout'), Math.max(0, Math.min(2_147_483_647, Number.isFinite(ms) ? ms : 0)));
  timer.unref();
  watched.listeners.add(closed); raw.once('aborted', closed);
  if (raw.aborted || socket.destroyed) closed();
  return controller.signal;
}

// Bound work even if a faulty source ignores its signal. The source still receives
// the real cancellation signal, and an abandoned operation cannot publish state.
export async function withReadDeadline<T>(options: { signal?: AbortSignal }, ms: number, load: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const reason = () => options.signal?.reason instanceof ChainReadError ? options.signal.reason
    : new ChainReadError(options.signal?.reason?.name === 'TimeoutError' ? 'upstream_timeout' : 'upstream_unavailable');
  const cancel = () => controller.abort(reason());
  options.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new ChainReadError('upstream_timeout')), Math.max(1, ms));
  if (options.signal?.aborted) cancel();
  let onAbort!: () => void;
  try {
    controller.signal.throwIfAborted();
    return await Promise.race([load(controller.signal), new Promise<never>((_, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    })]);
  } finally {
    clearTimeout(timer); options.signal?.removeEventListener('abort', cancel);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
  }
}

/** No request outlives `ms`, whatever its handler is waiting for: the client receives a typed 504 with
 * Retry-After and its connection back, and whatever the handler returns later is discarded. Routes
 * keep their own shorter deadlines, which also cancel their work. A response that has started, such
 * as an open balance stream, is left alone. */
export function installRequestDeadline(app: FastifyInstance, ms: number, onExpired?: () => void): void {
  app.addHook('onRequest', async (_request, reply) => {
    const timer = setTimeout(() => {
      if (reply.sent || reply.raw.headersSent || reply.raw.destroyed) return;
      onExpired?.();
      sendError(reply, 504, 'upstream_timeout', 'The request took too long.');
    }, ms);
    timer.unref();
    reply.raw.once('close', () => clearTimeout(timer));
  });
}

/** What the shared evidence gate allows. Each value follows from what one collection costs: it
 * uses one of the orders pool's three worker connections while it decodes (the third serves the
 * order cycle), reads the chain through the shared lite lane and decodes on the HTTP thread. */
export const EVIDENCE_GATE_LIMITS = Object.freeze({
  /** Collections that run at once: the worker connections left beside the order cycle. */
  concurrency: 2,
  /** Longest wait for a free slot. The web gives up on its shortest evidence read after 8 s, so a
   * request that starts at the end of this wait still has half of that time for its own work. */
  waitMs: 4_000,
  /** Requests that may wait at once: about what two slots start within `waitMs` when a collection
   * of retained (warm) evidence takes a quarter of a second. Slower work admits fewer, see `run`. */
  waiting: 32,
  /** One client's running plus waiting requests. A browser reads a few pending operations at
   * once; the rest of the queue stays available to other clients. */
  perClient: 4,
  /** Deadline of one collection, counted from the start of its work. */
  timeoutMs: 20_000,
  /** Service time assumed until this process has measured its own collections. */
  serviceMs: 1_000,
});
export type EvidenceGateLimits = { -readonly [K in keyof typeof EVIDENCE_GATE_LIMITS]: number };

/** The gate has no room for this request now. `client` is the caller's own share (HTTP 429);
 * `service` is the shared queue (HTTP 503). `retryAfterSeconds` is when room is expected, from
 * the measured service time and the requests already admitted. */
export class EvidenceBusyError extends Error {
  readonly status: 429 | 503;
  constructor(readonly scope: 'client' | 'service', readonly retryAfterSeconds: number) {
    super(scope === 'client' ? 'Too many evidence requests from this client are in progress.' : 'Evidence collection is busy.');
    this.name = 'EvidenceBusyError';
    this.status = scope === 'client' ? 429 : 503;
  }
}
export type EvidenceGateObserver = (event: 'started' | 'refused', detail: { waitedMs?: number; scope?: 'client' | 'service' }) => void;

type Waiter = { client: string; start(): void; leave(error: unknown): void; stopped(): void };

/** A shared live-work limit, a bounded fair wait, cancellation and a shutdown boundary. Results
 * are never retained after completion; each operation observes the current chain.
 *
 * A request that finds every slot taken waits for one, at most `waitMs`. A freed slot goes to the
 * waiting client with the fewest running collections, then to the client served longest ago, then
 * to the earliest arrival, so one client cannot keep the slots while another waits. A request is refused only when its client already
 * holds `perClient` places, when `waiting` requests wait, or when the requests ahead of it are not
 * expected to finish within `waitMs` at the measured service time. A refusal says when to ask again. */
export function createOperationEvidenceGate(options: Partial<EvidenceGateLimits> & { now?: () => number; observe?: EvidenceGateObserver } = {}) {
  const limits: EvidenceGateLimits = { ...EVIDENCE_GATE_LIMITS };
  for (const key of Object.keys(EVIDENCE_GATE_LIMITS) as (keyof EvidenceGateLimits)[]) {
    const value = options[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < (key === 'waiting' ? 0 : 1)) throw Error(`Invalid evidence gate ${key}`);
    limits[key] = value;
  }
  if (limits.timeoutMs > 20_000) throw Error('Invalid evidence deadline');
  if (limits.concurrency > 64 || limits.waiting > 4_096 || limits.waitMs > 20_000) throw Error('Invalid evidence gate limits');
  const now = options.now ?? (() => performance.now());
  const active = new Map<AbortController, Promise<unknown>>();
  const running = new Map<string, number>(), queued = new Map<string, number>();
  // When each client that still has a place last started work. Forgotten with its last place.
  const served = new Map<string, number>();
  const waiters = new Set<Waiter>();
  let closed = false, serviceMs = limits.serviceMs, starts = 0;
  const add = (counts: Map<string, number>, client: string, by: number) => {
    const next = (counts.get(client) ?? 0) + by;
    if (next > 0) counts.set(client, next); else counts.delete(client);
    if (!running.has(client) && !queued.has(client)) served.delete(client);
  };
  /** Milliseconds until `count` more collections have finished: slots free at `concurrency` per service time. */
  const finishMs = (count: number) => count * serviceMs / limits.concurrency;
  const busy = (scope: 'client' | 'service', finishing: number) => {
    options.observe?.('refused', { scope });
    return new EvidenceBusyError(scope, Math.min(60, Math.max(1, Math.ceil(finishMs(finishing) / 1000))));
  };
  /** Requests that may wait now: the queue bound, and no more than are expected to start within `waitMs`. */
  const room = () => Math.min(limits.waiting, Math.floor(limits.waitMs * limits.concurrency / serviceMs));
  const dispatch = () => {
    while (active.size < limits.concurrency && waiters.size) {
      let next: Waiter | undefined;
      const rank = (waiter: Waiter) => [running.get(waiter.client) ?? 0, served.get(waiter.client) ?? 0];
      // Iteration is in arrival order: an equally ranked earlier waiter keeps its turn.
      for (const waiter of waiters) {
        const [a, b] = rank(waiter), [c, d] = next ? rank(next) : [Infinity, Infinity];
        if (a < c || (a === c && b < d)) next = waiter;
      }
      next!.start();
    }
  };
  return {
    stats: () => ({ active: active.size, waiting: waiters.size, serviceMs }),
    run<T>(job: (signal: AbortSignal) => Promise<T>, unavailable: () => Error, signal?: AbortSignal, client = ''): Promise<T> {
      const arrived = now();
      /** Takes a slot synchronously, so a dispatch never starts more than the free slots. */
      const begin = async (): Promise<T> => {
        const controller = new AbortController(), abort = () => controller.abort(signal?.reason);
        if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => controller.abort(new DOMException('Operation evidence deadline', 'TimeoutError')), limits.timeoutMs); timer.unref();
        const started = now();
        const pending = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return job(controller.signal); });
        active.set(controller, pending); add(running, client, 1); served.set(client, ++starts);
        options.observe?.('started', { waitedMs: started - arrived });
        try { const result = await pending; controller.signal.throwIfAborted(); return result; }
        finally {
          clearTimeout(timer); signal?.removeEventListener('abort', abort); active.delete(controller); add(running, client, -1);
          // A caller that left early says nothing about what a collection costs; a deadline does.
          if (!controller.signal.aborted || controller.signal.reason?.name === 'TimeoutError')
            serviceMs = Math.max(1, Math.round(serviceMs * 0.8 + (now() - started) * 0.2));
          dispatch();
        }
      };
      try {
        if (closed) throw unavailable();
        if (active.size < limits.concurrency && !waiters.size) return begin();
        signal?.throwIfAborted();
        if ((running.get(client) ?? 0) + (queued.get(client) ?? 0) >= limits.perClient) throw busy('client', limits.concurrency);
        if (waiters.size >= room()) throw busy('service', waiters.size + 1 - room());
      } catch (error) { return Promise.reject(error); }
      return new Promise<T>((resolve, reject) => {
        const leave = (error?: unknown) => {
          if (!waiters.delete(waiter)) return false;
          add(queued, client, -1); clearTimeout(timer); signal?.removeEventListener('abort', cancelled);
          if (error !== undefined) reject(error);
          return true;
        };
        const waiter: Waiter = { client, start: () => { if (leave()) resolve(begin()); }, leave,
          stopped: () => { leave(unavailable()); } };
        const cancelled = () => { leave(signal!.reason); };
        // The estimate was too hopeful: the slots are held by slower work than measured so far.
        const timer = setTimeout(() => { const ahead = waiters.size; leave(busy('service', ahead)); }, limits.waitMs); timer.unref();
        signal?.addEventListener('abort', cancelled, { once: true });
        waiters.add(waiter); add(queued, client, 1);
      });
    },
    async stop() {
      closed = true;
      for (const waiter of [...waiters]) waiter.stopped();
      for (const controller of active.keys()) controller.abort(new DOMException('Operation service stopped', 'AbortError'));
      await Promise.allSettled(active.values());
    },
  };
}

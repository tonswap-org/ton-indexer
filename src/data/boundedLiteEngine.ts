import { EventEmitter } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ADNLClientTCP } from 'adnl';
import type { LiteEngine } from 'ton-lite-client';
import { Codecs, Functions } from 'ton-lite-client/dist/schema';
import { TLReadBuffer, TLWriteBuffer, type TLFunction } from 'ton-tl';
import { ChainReadError } from './dataSource';

/** `peer` asks only that configured peer (an index into the pool), with no hedge and no other peer: it collects one
 * peer's own answer. `bulk` is for an answer that may be megabytes (a long chain of block proofs): `timeout` is
 * then the caller's own budget, not capped by the engine's, and one attempt may use all of it; a hedge to a
 * second peer still covers a peer that stopped answering. */
export type LiteQueryOptions = { timeout?: number; awaitSeqno?: number; signal?: AbortSignal; archive?: boolean;
  validate?: (value: unknown, peer: number) => void; peer?: number; bulk?: boolean };
type PageRoute = { preferred?: number; winner?: number };
const context = new AsyncLocalStorage<LiteQueryOptions & { pageRoute?: PageRoute }>();
const cancelled = () => new ChainReadError('upstream_timeout');
const hedgeCancelled = new Error('Redundant liteserver hedge cancelled');

export class BoundedLiteQueryError extends Error {
  readonly attempts: readonly Readonly<{ endpointIndex: number; cause: unknown }>[];
  /** capacityLimited identifies a targeted probe that local admission prevented from reaching the wire. */
  constructor(attempts: readonly Readonly<{ endpointIndex: number; cause: unknown }>[], readonly timedOut = false,
    readonly capacityLimited = false) {
    super(`Liteserver query failed after ${attempts.length} attempts`, { cause: attempts.at(-1)?.cause });
    this.name = 'BoundedLiteQueryError';
    this.attempts = Object.freeze(attempts.map(attempt => Object.freeze({ ...attempt })));
  }
}

/** A valid peer answer that this caller cannot use, such as a wall-clock-stale
 * head for an unpinned current read. Validation may throw it to ask another peer
 * within the same bounded attempts. It is never a peer failure: like any valid
 * answer it keeps the peer healthy and its circuit closed, and this query does
 * not ask the same peer again. */
export class UnusableLiteAnswer extends Error {
  constructor(cause: unknown) { super('Liteserver answer cannot serve this read', { cause }); this.name = 'UnusableLiteAnswer'; }
}

/** A `liteServer.error` answer. The peer is reachable and answered that it cannot serve this query,
 * for example history it no longer holds ("lt not in db"). Like an unusable answer it is never a peer
 * failure: another peer may still hold the data, and every non-archival peer answers pruned history
 * the same way, so counting it would bench the whole healthy pool. */
export class LiteServerAnswerError extends Error {
  constructor(readonly code: number, message: string) { super(message); this.name = 'LiteServerAnswerError'; }
}

/** True when every peer a query reached answered that it cannot serve it, with no transport failure or
 * timeout: asking again soon will get the same answer. */
export function answeredUnavailable(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 8; current = (current as { cause?: unknown }).cause, depth++) {
    if (current instanceof BoundedLiteQueryError) return !current.timedOut && current.attempts.length > 0
      && current.attempts.every(attempt => attempt.cause instanceof LiteServerAnswerError);
  }
  return false;
}

/** A timeout that yields to pending I/O first. After the process was busy (a long synchronous task or GC),
 * expired timers run before the socket callbacks that arrived meanwhile; deferring the expiry to the check
 * phase lets an answer that arrived in time win, so a stall here never reads as a slow or failed peer. */
export function afterIo(ms: number, expire: () => void): () => void {
  let immediate: NodeJS.Immediate | undefined;
  const timer = setTimeout(() => { immediate = setImmediate(expire); }, ms);
  return () => { clearTimeout(timer); if (immediate) clearImmediate(immediate); };
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason ?? cancelled()); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    work.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

/** adnl passes URL.hostname directly to Socket.connect. Node's URL retains
 * IPv6 brackets, while a socket requires the bare address. */
class PoolADNLClientTCP extends ADNLClientTCP {
  constructor(host: string, publicKey: Buffer) {
    super(host, publicKey);
    if (this.host.startsWith('[') && this.host.endsWith(']')) this.host = this.host.slice(1, -1);
  }
}

/** The installed LiteSingleEngine cannot cancel an individual pending query.
 * This small ADNL adapter owns that lifecycle, including timers and reconnects;
 * cancelling one request never disconnects another request on the same peer. */
export class AbortableLitePeer extends EventEmitter implements LiteEngine {
  private closed = false;
  private ready = false;
  private client?: ADNLClientTCP;
  private reconnect?: NodeJS.Timeout;
  private readonly pending = new Map<string, { finish(error?: unknown, value?: unknown): void; decode(data: Buffer): unknown }>();
  constructor(private readonly host: string, private readonly publicKey: Buffer,
    private readonly clientFactory: (host: string, publicKey: Buffer) => ADNLClientTCP = (host, key) => new PoolADNLClientTCP(host, key)) {
    super();
    this.connect();
  }
  private connect(): void {
    if (this.closed) return;
    const client = this.clientFactory(this.host, this.publicKey);
    this.client = client;
    client.on('connect', () => { if (this.client === client && !this.closed) this.emit('connect'); });
    client.on('ready', () => { if (this.client === client && !this.closed) { this.ready = true; this.emit('ready'); } });
    const disconnected = (error: unknown) => {
      if (this.client !== client) return;
      this.client = undefined;
      this.ready = false;
      for (const query of [...this.pending.values()]) query.finish(error);
      try { client.end(); } catch { /* Already disconnected. */ }
      if (!this.closed) {
        this.emit('close');
        this.reconnect = setTimeout(() => { this.reconnect = undefined; this.connect(); }, 1_000);
        this.reconnect.unref();
      }
    };
    client.on('close', () => disconnected(new Error('Liteserver disconnected')));
    client.on('error', error => { if (this.listenerCount('error')) this.emit('error', error); disconnected(error); });
    client.on('data', data => {
      try {
        const answer = Codecs.adnl_Message.decode(new TLReadBuffer(data));
        if (answer.kind !== 'adnl.message.answer') return;
        const query = this.pending.get(answer.queryId.toString('hex'));
        if (!query) return;
        if (answer.answer.length >= 4 && answer.answer.readInt32LE(0) === -1146494648) {
          const error = Codecs.liteServer_Error.decode(new TLReadBuffer(answer.answer));
          query.finish(new LiteServerAnswerError(error.code, error.message));
        } else {
          try { query.finish(undefined, query.decode(answer.answer)); } catch (error) { query.finish(error); }
        }
      } catch (error) { disconnected(error); }
    });
    void client.connect().catch(disconnected);
  }
  async query<REQ, RES>(f: TLFunction<REQ, RES>, req: REQ, options: LiteQueryOptions = {}): Promise<RES> {
    if (this.closed || !this.ready || !this.client) throw new Error('Liteserver is not ready');
    if (options.signal?.aborted) throw options.signal.reason ?? cancelled();
    const timeout = options.timeout ?? 1_500;
    const writer = new TLWriteBuffer();
    if (options.awaitSeqno !== undefined) Functions.liteServer_waitMasterchainSeqno.encodeRequest({
      kind: 'liteServer.waitMasterchainSeqno', seqno: options.awaitSeqno, timeoutMs: timeout,
    }, writer);
    f.encodeRequest(req, writer);
    const wrapped = new TLWriteBuffer();
    Functions.liteServer_query.encodeRequest({ kind: 'liteServer.query', data: writer.build() }, wrapped);
    const queryId = randomBytes(32), key = queryId.toString('hex');
    const packet = new TLWriteBuffer();
    Codecs.adnl_Message.encode({ kind: 'adnl.message.query', queryId, query: wrapped.build() }, packet);
    return new Promise<RES>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown, value?: unknown) => {
        if (settled) return;
        settled = true;
        this.pending.delete(key);
        cancelTimer();
        options.signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(value as RES);
      };
      const abort = () => finish(options.signal?.reason ?? cancelled());
      const cancelTimer = afterIo(timeout, () => finish(cancelled()));
      this.pending.set(key, { finish, decode: data => f.decodeResponse(new TLReadBuffer(data)) });
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      else { try { this.client!.write(packet.build()); } catch (error) { finish(error); } }
    });
  }
  close(): void {
    if (this.closed) return;
    this.closed = true; this.ready = false;
    if (this.reconnect) clearTimeout(this.reconnect);
    for (const query of [...this.pending.values()]) query.finish(new Error('Engine is closed'));
    const client = this.client; this.client = undefined;
    client?.end(); this.emit('close');
  }
  isClosed() { return this.closed; }
  isReady() { return this.ready && !this.closed; }
}

type PeerState = { failures: number; latencyMs: number | null; until: number; benchedUntil: number; probing: boolean; archiveMissUntil: number; heavy: number; active: number };
// The fresh and shared lanes own independent connections. Four attempts on
// each connection keep a 16-call batch within four peers' measured capacity.
const MAX_ACTIVE_PER_PEER = 4;
const MAX_WAITING_PER_ENGINE = 32;
/** Answers that carry account state, blocks, proofs or history: tens of kilobytes where a head or getter
 * answer is a few hundred bytes. Their transfer takes several round trips, and every answer queued behind
 * one on the same connection waits for it, so the peer's latency (sampled mostly from small answers) is
 * not their budget. */
const HEAVY_ANSWERS = new Set(['liteServer.getAccountState', 'liteServer.getBlock', 'liteServer.getConfigAll', 'liteServer.getConfigParams',
  'liteServer.getTransactions', 'liteServer.getOneTransaction', 'liteServer.getBlockProof', 'liteServer.getShardBlockProof',
  'liteServer.getState', 'liteServer.listBlockTransactions', 'liteServer.getLibraries']);
type Limits = { timeoutMs: number; attemptTimeoutMs: number; maxAttempts: number };

/** One deadline and bounded hedging budget for each complete wire query. */
export class BoundedLiteEngine extends EventEmitter implements LiteEngine {
  private closed = false;
  private readonly shutdown = new AbortController();
  private readonly peers: PeerState[];
  private readonly pagePeers = new Map<string, { peer: number; until: number }>();
  private readonly waiting = new Set<() => void>();
  private hedges = 0;
  constructor(private readonly engines: LiteEngine[],
    private readonly options: Limits = { timeoutMs: 5_000, attemptTimeoutMs: 1_500, maxAttempts: 3 },
    private readonly observer?: (peer: number, ok: boolean, ms: number) => void) {
    super();
    if (!engines.length) throw new Error('No liteserver endpoints configured');
    if (Object.values(options).some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error('Liteserver retry limits must be positive integers');
    this.peers = engines.map(() => ({ failures: 0, latencyMs: null, until: 0, benchedUntil: 0, probing: false, archiveMissUntil: 0, heavy: 0, active: 0 }));
    for (const engine of engines) {
      engine.on('connect', () => this.emit('connect'));
      engine.on('ready', () => { this.wakeWaiters(); this.emit('ready'); });
      engine.on('error', () => {});
    }
  }
  withOptions<T>(options: LiteQueryOptions, run: () => Promise<T>): Promise<T> {
    return context.run({ ...options, archive: options.archive ?? context.getStore()?.archive }, run);
  }
  /** Leave `peer` out of every query for `ms`: the caller holds evidence against it that the engine cannot see
   * in one answer (a block proof that does not verify, a head it claimed and did not prove). Unlike an open
   * circuit, no answer of that peer still in flight ends it early. */
  bench(peer: number, ms: number): void {
    const state = this.peers[peer];
    if (state) state.benchedUntil = Math.max(state.benchedUntil, performance.now() + ms);
  }
  health() {
    return this.peers.map((peer, index) => ({ index, ready: !this.closed && this.engines[index].isReady() && !this.engines[index].isClosed(),
      open: Math.max(peer.until, peer.benchedUntil) > performance.now() || peer.probing, failures: peer.failures, latencyMs: peer.latencyMs }));
  }
  /** Remember only the peer that delivered a verified, nonempty page. A quick
   * current-state peer may have pruned that exact cursor. Re-reading the page
   * should not periodically exhaust the attempt budget rediscovering this. */
  async withArchivePage<T>(key: string, read: () => Promise<T[]>): Promise<T[]> {
    const prior = this.pagePeers.get(key);
    const route: PageRoute = { preferred: prior && prior.until > performance.now() ? prior.peer : undefined };
    const options = context.getStore();
    let accepted = false;
    try {
      const page = await context.run({ ...options, pageRoute: route }, read);
      if (page.length && route.winner !== undefined && !this.closed && !options?.signal?.aborted) {
        this.pagePeers.delete(key);
        if (this.pagePeers.size >= 256) this.pagePeers.delete(this.pagePeers.keys().next().value!);
        this.pagePeers.set(key, { peer: route.winner, until: performance.now() + 120_000 });
        accepted = true;
      }
      return page;
    } finally {
      if (!accepted && prior && this.pagePeers.get(key) === prior) this.pagePeers.delete(key);
    }
  }
  private candidates(used: Set<number>, archive: boolean, only?: number, preferred?: number): number[] {
    const now = performance.now();
    return this.peers.map((_, index) => index).filter(index => (only === undefined || index === only) && !used.has(index) && !this.engines[index].isClosed()
      && this.engines[index].isReady() && this.peers[index].until <= now && this.peers[index].benchedUntil <= now && !this.peers[index].probing)
      .sort((a, b) => Number(archive && this.peers[a].archiveMissUntil > now) - Number(archive && this.peers[b].archiveMissUntil > now)
        || this.peers[a].failures - this.peers[b].failures
        || Number(b === preferred) - Number(a === preferred)
        || (this.peers[a].latencyMs ?? 500) - (this.peers[b].latencyMs ?? 500)
        || this.peers[a].active - this.peers[b].active || a - b);
  }
  private waitForPeer(signal: AbortSignal, pollReadiness: boolean, scannedAt: number) {
    return new Promise<void>(resolve => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', wake);
        this.waiting.delete(wake);
        resolve();
      };
      // An open circuit becomes eligible for a probe on the clock alone.
      // A saturated healthy peer may never complete before that opportunity.
      const now = performance.now();
      let delay = pollReadiness ? 25 : Infinity;
      for (const peer of this.peers) {
        const until = Math.max(peer.until, peer.benchedUntil);
        if (until > scannedAt) delay = Math.min(delay, Math.max(0, Math.ceil(until - now)));
      }
      const timer = Number.isFinite(delay) ? setTimeout(wake, delay) : undefined;
      this.waiting.add(wake);
      signal.addEventListener('abort', wake, { once: true });
      if (signal.aborted) wake();
    });
  }
  private wakeWaiters() {
    for (const wake of this.waiting) wake();
  }
  async query<REQ, RES>(f: TLFunction<REQ, RES>, req: REQ, supplied: LiteQueryOptions = {}): Promise<RES> {
    if (this.closed) throw new Error('Engine is closed');
    const args = { ...context.getStore(), ...supplied };
    const requested = args.timeout ?? this.options.timeoutMs;
    if (!Number.isFinite(requested) || requested <= 0) throw new Error('Liteserver query timeout must be positive');
    const budget = args.bulk ? requested : Math.min(requested, this.options.timeoutMs);
    const started = performance.now();
    const deadline = started + budget;
    const deadlineController = new AbortController();
    const cancelDeadline = afterIo(budget, () => deadlineController.abort(cancelled()));
    const signal = AbortSignal.any([deadlineController.signal, this.shutdown.signal, ...(args.signal ? [args.signal] : [])]);
    const failures: { endpointIndex: number; cause: unknown }[] = [];
    const used = new Set<number>();
    // Peers whose valid answer this caller could not use; repeating them cannot help.
    const answered = new Set<number>();
    let attempts = 0;
    let hedged = false;
    let timedOut = false;
    // Whether the query stopped because its budget was spent with a peer still to ask. It is decided where the
    // query stops, never by reading the clock afterwards: an answer that arrived in time but was read while the
    // process was busy (load, a long synchronous task, GC) is that peer's answer, not a timeout.
    let outOfTime = false;
    // Submission is a side effect. Never hedge or automatically resend a BOC
    // whose first transport attempt may already have reached the network.
    const send = (req as { kind?: string }).kind === 'liteServer.sendMessage';
    const targeted = args.peer !== undefined;
    const maxAttempts = send || targeted ? 1 : this.options.maxAttempts;
    const archive = !send && !targeted && args.archive === true;
    const route = archive && (req as { kind?: string }).kind === 'liteServer.getTransactions'
      ? context.getStore()?.pageRoute : undefined;
    const heavy = HEAVY_ANSWERS.has((req as { kind?: string }).kind ?? '');
    const controllers = new Set<AbortController>();
    let waitedForCapacity = false;
    const attempt = async (index: number): Promise<RES> => {
      attempts++; used.add(index);
      const state = this.peers[index];
      state.active++;
      const probe = !targeted && state.failures >= 2;
      if (probe) state.probing = true;
      const start = performance.now();
      // A large answer, or any answer queued behind one on this connection, gets the whole attempt budget:
      // timing it out at three small-answer round trips blamed a healthy peer and resent the same bytes.
      const sized = heavy || state.heavy > 0;
      const adaptive = sized ? this.options.attemptTimeoutMs : Math.max(400, Math.min(1_500, Math.round(3 * (state.latencyMs ?? 500))));
      const remaining = Math.floor(deadline - start);
      // A census asks one peer once. There is no retry to reserve time for;
      // the enclosing census signal still bounds the entire multi-query lookup.
      const timeout = Math.max(1, targeted || args.bulk ? remaining : Math.min(remaining, this.options.attemptTimeoutMs, adaptive));
      if (heavy) state.heavy++;
      const controller = new AbortController(); controllers.add(controller);
      const cancelAttempt = afterIo(timeout, () => controller.abort(cancelled()));
      const attemptSignal = AbortSignal.any([signal, controller.signal]);
      let ok = false;
      try {
        const value = await abortable(this.engines[index].query(f, req, { timeout, awaitSeqno: args.awaitSeqno, signal: attemptSignal } as LiteQueryOptions), attemptSignal);
        let unusable: UnusableLiteAnswer | undefined;
        try { args.validate?.(value, index); }
        catch (cause) { if (!(cause instanceof UnusableLiteAnswer)) throw cause; unusable = cause; }
        ok = true;
        // Latency stays a small-answer round trip: it orders peers and sets small-answer budgets and hedges.
        const latency = performance.now() - start;
        if (!targeted) {
          if (!sized) state.latencyMs = state.latencyMs === null ? latency : state.latencyMs * 0.75 + latency * 0.25;
          state.failures = 0; state.until = 0;
        }
        if (unusable) throw unusable;
        if (route) route.winner ??= index;
        return value;
      } catch (cause) {
        if (cause instanceof LiteServerAnswerError) {
          // A refusal proves reachability but cannot clear earlier failures or sample successful service time.
          ok = true;
          // A healthy peer can serve current blocks while lacking older history.
          // Let later bounded archive reads reach the rest of the configured pool.
          if (archive) state.archiveMissUntil = performance.now() + 60_000;
        }
        if (cause instanceof UnusableLiteAnswer || cause instanceof LiteServerAnswerError) {
          answered.add(index);
          if (!signal.aborted) failures.push({ endpointIndex: index, cause });
        } else if (attemptSignal.reason === hedgeCancelled) {
          // Another peer answered first. That is no fault, but this peer's small-answer time is at least
          // what it has taken so far. Without raising its latency a peer that stopped answering in time
          // (overloaded, or a half-open connection) stayed first, and every later query waited a hedge
          // delay for it. A bound below the current estimate says nothing and is not sampled. A bound above it
          // is the estimate: averaging it into older fast samples left the loser below the winner whenever the
          // host's load stretched the winner's own sample, and the slow peer stayed first. The bound runs from
          // an earlier start to after the winner's answer, so it always exceeds the winner's sample.
          const floor = performance.now() - start;
          if (!sized && floor > (state.latencyMs ?? 500)) state.latencyMs = floor;
        } else if (!signal.aborted) {
          if (!targeted) {
            state.failures++;
            if (state.failures >= 2) state.until = performance.now() + Math.min(60_000, 2_000 * 2 ** Math.min(state.failures - 2, 5));
          }
          failures.push({ endpointIndex: index, cause });
        }
        if (cause instanceof ChainReadError && cause.code === 'upstream_timeout') timedOut = true;
        throw cause;
      } finally {
        if (heavy) state.heavy--;
        state.active--;
        if (probe) state.probing = false;
        cancelAttempt(); controllers.delete(controller);
        this.wakeWaiters();
        try { this.observer?.(index, ok, performance.now() - start); } catch { /* Telemetry cannot fail a read. */ }
      }
    };
    try {
      while (!signal.aborted && attempts < maxAttempts) {
        const scannedAt = performance.now();
        let available = this.candidates(used, archive, args.peer, route?.preferred);
        if (!available.length && used.size) {
          used.clear(); for (const index of answered) used.add(index);
          available = this.candidates(used, archive, args.peer, route?.preferred);
        }
        const first = available.find(index => this.peers[index].active < MAX_ACTIVE_PER_PEER);
        if (first === undefined && !available.length && (answered.size || attempts || performance.now() - started >= 250)) break;
        // Only a query that still has a peer to ask can run out of time.
        if (Math.floor(deadline - performance.now()) < 1) { outOfTime = true; break; }
        if (first === undefined) {
          waitedForCapacity ||= available.length > 0;
          if (this.waiting.size >= MAX_WAITING_PER_ENGINE) break;
          await this.waitForPeer(signal, !available.length, scannedAt);
          continue;
        }
        const primary = attempt(first);
        let hedgeTimer: NodeJS.Timeout | undefined;
        const mayHedge = !send && !hedged && available.length > 1 && this.hedges < 8 && attempts < maxAttempts;
        try {
          if (!mayHedge) return await primary;
          const delay = Math.max(150, Math.min(800, 2 * (this.peers[first].latencyMs ?? 400)));
          const initial = await Promise.race([
            primary.then(value => ({ kind: 'value' as const, value }), error => ({ kind: 'error' as const, error })),
            new Promise<{ kind: 'hedge' }>(resolve => { hedgeTimer = setTimeout(() => resolve({ kind: 'hedge' }), delay); }),
          ]);
          if (initial.kind === 'value') return initial.value;
          if (initial.kind === 'error') continue;
          const second = this.candidates(used, archive, args.peer, route?.preferred).find(index => this.peers[index].active < MAX_ACTIVE_PER_PEER);
          if (signal.aborted || second === undefined || this.hedges >= 8) return await primary;
          hedged = true; this.hedges++;
          try { return await Promise.any([primary, attempt(second)]); }
          finally { this.hedges--; }
        } catch { /* Only transport/validation failures enter the next bounded attempt. */ }
        finally { if (hedgeTimer) clearTimeout(hedgeTimer); }
      }
    } catch (error) {
      if (this.closed) throw new Error('Engine is closed');
      if (args.signal?.aborted) throw args.signal.reason ?? cancelled();
      if (!(error instanceof ChainReadError)) throw error;
    } finally {
      cancelDeadline();
      for (const controller of controllers) controller.abort(hedgeCancelled);
    }
    if (this.closed) throw new Error('Engine is closed');
    // A census can expire in our queue before this peer ever sees its probe.
    // Carry that fact even when the enclosing census supplied the deadline.
    if (targeted && attempts === 0 && waitedForCapacity) {
      throw new BoundedLiteQueryError([], signal.aborted || outOfTime, true);
    }
    if (args.signal?.aborted) throw args.signal.reason ?? cancelled();
    // A query that ran out of time with a peer to ask timed out, even when a host stall spent the whole budget before
    // its first request: it is no evidence that no peer can serve.
    throw new BoundedLiteQueryError(failures, timedOut || outOfTime || (attempts > 0 || waitedForCapacity)
      && deadlineController.signal.aborted);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true; this.shutdown.abort(new Error('Engine is closed'));
    this.pagePeers.clear();
    for (const engine of this.engines) engine.close();
    this.emit('close');
  }
  isClosed() { return this.closed; }
  isReady() { return this.health().some(peer => peer.ready && !peer.open); }
}

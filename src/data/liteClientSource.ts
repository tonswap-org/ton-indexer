import { AsyncLocalStorage } from 'node:async_hooks';
import { decodeOriginalTransaction, assertOriginalTransactionPage } from './transactionEvidence';
import {
  Address,
  Cell,
  TupleItem,
  loadShardAccount,
  loadTransaction,
  parseTuple,
  serializeTuple,
} from '@ton/core';
import { provenAccount, provenShardAccount, provenConfig, proofRoots, sameProofBlock, type AccountStateAnswer, type ProofBlockId, type ProvenAccount } from './liteProof';
import { isActiveAccount, LocalGetterUnavailableError, runProvenGetter, type GetterAnswer } from './localGetter';
import { LiteClient, type LiteEngine } from 'ton-lite-client';
import { AbortableLitePeer, afterIo, BoundedLiteEngine, BoundedLiteQueryError, LiteServerAnswerError, UnusableLiteAnswer } from './boundedLiteEngine';
import type { LiteserverPeer } from './liteserverPool';
import { HeadTracker } from './headTracker';
import { ChainTrust, SupersededKeyBlockError, type ChainTrustOptions } from './chainTrust';
import { decodeBlockProof, verifyAncestor, type ProvenBlock, type ProvenChain } from './chainProof';
import { createLiteClientCache } from './liteAccountCache';
import { readAccountAnchor, blockHeaderTime, blockHeaderLtRange, shardContainsAccount } from './accountAnchor';
import { emptyHistoricalShardAccount } from './accountState';
import { executeFreshCalls, freshMasterchainBlock,
  FreshReadUnavailableError, type FreshReadCall } from './freshRead';
import { assertFreshHeadTime } from './freshHead';
import { serializeFreshBoc } from './freshBocValidation';
import { errorDiagnostic, type Logger } from '../utils/logger';
import { Functions, type liteServer_blockHeader, type liteServer_getBlockProof, type liteServer_masterchainInfoExt } from 'ton-lite-client/dist/schema';
import type { TLFunction } from 'ton-tl';
import { Network } from '../models';
import {
  AccountStateResponse,
  RawTransaction,
  ChainReadError, type ChainSource, type ChainHead, type ReadOptions, type TonBlockIdExt,
  TransactionCursor, TransactionNotHeldError,
  type RecoveryProofAnchor, type RecoveryProofHistory,
} from './dataSource';
import { validateRecoveryProofHistory } from './t3ProofBundle';
import { Executor, type IExecutor } from '@ton/sandbox';
import {
  MAX_HISTORICAL_REPLAY_TRANSACTIONS, replayHistoricalAccount, replayBlockContext,
  verifiedReplayBlock, replayShardInterval, type HistoricalReplayStep,
} from './historicalReplay';
type LiteBlockId = {
  seqno: number;
  workchain: number;
  shard: string;
  rootHash: Buffer;
  fileHash: Buffer;
};

const blockIdsEqual = (actual: LiteBlockId, expected: LiteBlockId) =>
  actual.seqno === expected.seqno &&
  actual.workchain === expected.workchain &&
  actual.shard === expected.shard &&
  actual.rootHash.equals(expected.rootHash) &&
  actual.fileHash.equals(expected.fileHash);

const assertBlockId = (actual: LiteBlockId, expected: LiteBlockId, label: string) => {
  if (!blockIdsEqual(actual, expected)) {
    throw new Error(`${label} does not match the requested block.`);
  }
};

const bigintToBuffer = (value: bigint, bytes = 32) => {
  let hex = value.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const buf = Buffer.from(hex, 'hex');
  if (buf.length === bytes) return buf;
  if (buf.length > bytes) return buf.slice(-bytes);
  return Buffer.concat([Buffer.alloc(bytes - buf.length, 0), buf]);
};

export type ChainSourceObserver = { query?(peer: number, ok: boolean, ms: number): void; head?(head: ChainHead): void };
/** `trust` is where belief in the chain starts (`loadChainTrust`); every head is proven from it. */
type SourceOptions = { network: Network; peers: LiteserverPeer[]; trust: ChainTrustOptions; logger: Logger; observer?: ChainSourceObserver;
  engineFactory?: (peer: LiteserverPeer) => LiteEngine;
  /** Where the TVM emulator runs historical-replay transactions and get-methods; without one, on the calling thread. */
  executor?: IExecutor };
/** `liteServer.getBlockProof` with its answer left as bytes: `decodeBlockProof` reads them strictly, including
 * the signature sets the SDK's schema does not know. */
const BLOCK_PROOF: TLFunction<liteServer_getBlockProof, Buffer> = {
  encodeRequest: Functions.liteServer_getBlockProof.encodeRequest, decodeResponse: decoder => Buffer.from(decoder.readObject()),
};
/** One answer while catching up may carry 16 links with a full validator set each: 0.7 MB on mainnet, which
 * took 2 to 30 s to arrive from a public lite server 300 ms away. */
const CATCH_UP_ANSWER_MS = 30_000;
/** Claims of the last block tried, each with another peer, before a head read fails. */
const HEAD_ATTEMPTS = 3;
/** How long the peer that claimed a block has to prove it: one answer of one or two links. A claim is asked for
 * only after the walk along the key blocks (`catchUp`), so no honest proof of it is longer. */
const HEAD_PROOF_MS = 2_000;
/** The newest trusted key block is the chain's newest for this long after the time of a block proven from it in
 * one complete answer. Key blocks are hours apart; proofs from one this recent are one or two links. */
const TRUST_RECENT_SECONDS = 600;
/** How long the finding that the chain stands still holds before the peers are asked again. */
const STANDING_CHAIN_MS = 10_000;
/** A peer whose block proof does not verify is left out this long. */
const FORGED_PROOF_BENCH_MS = 60_000;
/** How long an unproven claim counts against its peer. */
const UNPROVEN_MEMORY_MS = 600_000;
/** A proven head this old that a peer still calls its last block is checked with another peer: masterchain
 * blocks come every few seconds. */
const STANDING_HEAD_SECONDS = 10;
/** Peers asked, one after another, to name and prove an older masterchain block before the read fails. */
const ANCESTOR_ATTEMPTS = 3;
/** An older block is proven from a head this source stood on about this long ago when it has one: a peer a few
 * blocks behind the newest head can still answer. Never from one older than the second bound, whose state a
 * peer may no longer keep; with only such a head, a new one is read first. */
const SETTLED_TIP_SECONDS = 10, STALE_TIP_SECONDS = 60;
/** Proven masterchain blocks kept by sequence number. */
const PROVEN_BLOCKS = 4_096;
/** A client's pinned block further than this many blocks from the head is not current (blocks come every few
 * seconds and a current read allows 30 s), so it is refused without a lite query. */
const PINNED_BLOCK_WINDOW = 64;
/** Get-method configurations kept, one per key-block epoch: the current one and the one before it. */
const GETTER_CONFIGS = 2;
const MASTER_SHARD = '-9223372036854775808';
type Flight = { controller: AbortController; promise: Promise<unknown>; users: number };
/** `shared` serves everything by default; `fresh` serves only reads that ask for it (`read` with
 * `lane: 'fresh'`, the public current-read route). */
type LaneName = 'shared' | 'fresh';
type Lane = { engine: BoundedLiteEngine; client: LiteClient };
const liteBlock = (head: ChainHead): LiteBlockId => ({ workchain: head.workchain, shard: head.shard, seqno: head.seqno,
  rootHash: Buffer.from(head.rootHashHex, 'hex'), fileHash: Buffer.from(head.fileHashHex, 'hex') });

const boundedFailure = (error: unknown): BoundedLiteQueryError | undefined => {
  for (let current = error, depth = 0; current && depth < 8; current = (current as { cause?: unknown }).cause, depth++) {
    if (current instanceof BoundedLiteQueryError) return current;
  }
};
/** The most recent lite-server answer, if any peer answered. */
const liteAnswer = (failure: BoundedLiteQueryError | undefined): LiteServerAnswerError | undefined => {
  if (!failure) return;
  for (let i = failure.attempts.length - 1; i >= 0; i--) {
    const cause = failure.attempts[i].cause;
    if (cause instanceof LiteServerAnswerError) return cause;
  }
};
/** One getTransactions answer as original rows: the cursor transaction first, then its linked predecessors. */
function transactionPage(answer: { ids: readonly { workchain: number }[]; transactions: Buffer }, account: Address, lt: string, hash: string): RawTransaction[] {
  const cells = Cell.fromBoc(answer.transactions);
  if (answer.ids.length !== cells.length || answer.ids.some((block) => block.workchain !== account.workChain)) {
    throw new Error('Transaction evidence block identities do not match the requested account workchain.');
  }
  const page = cells.map((cell) => decodeOriginalTransaction(cell, account));
  if (page.length === 0) return [];
  return assertOriginalTransactionPage(page, account, { lt: BigInt(lt).toString(), hash: Buffer.from(hash, 'base64').toString('base64') });
}

/** Bounds public exact reads from their first peer attempt through any absence census. */
const MAX_CONCURRENT_EXACT_READS = 4;

export function createLiteChainSource(options: SourceOptions): LiteClientDataSource { return new LiteClientDataSource(options); }

export class LiteClientDataSource implements ChainSource {
  readonly network: Network;
  private lanes?: Record<LaneName, Lane>;
  /** The lane of the current async call chain. */
  private readonly lane = new AsyncLocalStorage<LaneName>();
  private closed = false;
  private readonly closing = new AbortController();
  private readonly heads: HeadTracker;
  private readonly trust: ChainTrust;
  /** The proven block the tracker stands on. */
  private tip?: ProvenBlock;
  /** The heads this source stood on lately, oldest first: the first is about `SETTLED_TIP_SECONDS` older than the tip. */
  private readonly recentTips: ProvenBlock[] = [];
  /** Masterchain blocks proven here, by sequence number: heads this source stood on and ancestors proven from them.
   * Nothing below a proven block changes, so an entry stays true; the bound is for memory only. */
  private readonly provenBlocks = new Map<number, ProvenBlock>();
  private catchingUp?: Promise<void>;
  /** Wall-clock time until which the newest trusted key block is proven to be the chain's newest (`TRUST_RECENT_SECONDS`). */
  private recentUntil = 0;
  /** Wall-clock time until which the chain is taken to stand still at the newest trusted key block (`catchUp`). */
  private standingUntil = 0;
  /** Claims in a row each peer of each lane made and did not prove. */
  private readonly unproven = new Map<string, { strikes: number; at: number }>();
  private readonly flights = new Map<string, Flight>();
  private exactReads = 0;
  /** The configuration get-methods run with, by key-block epoch (`getterConfig`). */
  private readonly getterConfigs = new Map<number, Cell>();
  private inlineExecutor?: Promise<IExecutor>;
  private readonly logger: Logger;
  constructor(private readonly options: SourceOptions) {
    if (!options.peers.length) throw new Error('No liteserver endpoints configured');
    this.network = options.network;
    this.logger = options.logger;
    this.heads = new HeadTracker(options.observer?.head);
    this.trust = new ChainTrust(this.network, options.trust, error => this.logger.warn('chain trust state not saved', { error: errorDiagnostic(error) }));
  }
  /** Both lanes open together on first use, so the fresh lane is connected before the first user read.
   * Each lane owns its connections and its peer health: background load, failures and open circuits on
   * the shared lane can never leave a user's current read without a peer, and its queries never queue
   * behind large history answers on the same connection. */
  private currentLane(): Lane {
    if (this.closed) throw new ChainReadError('upstream_unavailable');
    if (!this.lanes) {
      const open = (): Lane => {
        const engines = this.options.peers.map(peer => this.options.engineFactory?.(peer)
          ?? new AbortableLitePeer(`tcp://${peer.host}:${peer.port}`, peer.publicKey));
        const engine = new BoundedLiteEngine(engines, undefined, this.options.observer?.query);
        return { engine, client: new LiteClient({ engine, cacheMap: createLiteClientCache }) };
      };
      this.lanes = { shared: open(), fresh: open() };
    }
    return this.lanes[this.lane.getStore() ?? 'shared'];
  }
  private ensure(): BoundedLiteEngine { return this.currentLane().engine; }
  private get client(): LiteClient { return this.currentLane().client; }
  private async call<T>(fn: (client: LiteClient) => Promise<T>): Promise<T> { this.ensure(); return fn(this.client); }
  private async queryLite<T>(fn: () => Promise<T>): Promise<T> { this.ensure(); return fn(); }
  private async scope<T>(options: { signal?: AbortSignal; at?: ChainHead; archive?: boolean }, run: (signal: AbortSignal) => Promise<T>, timeout = 5_000): Promise<T> {
    const controller = new AbortController();
    const cancelTimer = afterIo(timeout, () => controller.abort(new ChainReadError('upstream_timeout')));
    const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
    try {
      if (signal.aborted) throw new ChainReadError('upstream_timeout');
      return await this.ensure().withOptions({ signal, awaitSeqno: options.at?.seqno, archive: options.archive }, () => new Promise<T>((resolve, reject) => {
        const abort = () => { cleanup(); reject(new ChainReadError('upstream_timeout')); };
        const cleanup = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve().then(() => run(signal)).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
      }));
    } catch (cause) {
      if (cause instanceof ChainReadError) throw cause;
      throw new ChainReadError(signal.aborted || (cause instanceof BoundedLiteQueryError && cause.timedOut)
        ? 'upstream_timeout' : 'upstream_unavailable', { cause });
    } finally { cancelTimer(); }
  }
  private shared<T>(key: string, signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(new ChainReadError('upstream_timeout'));
    // A flight runs on the lane that started it; a caller on the other lane never joins it.
    key = `${this.lane.getStore() ?? 'shared'}|${key}`;
    let flight = this.flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      const promise = Promise.resolve().then(() => run(controller.signal));
      flight = { controller, promise, users: 0 }; this.flights.set(key, flight);
      const current = flight;
      const cleanup = () => { if (this.flights.get(key) === current) this.flights.delete(key); };
      void promise.then(cleanup, cleanup);
    }
    const current = flight; current.users++;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (error?: unknown, value?: unknown) => {
        if (done) return; done = true;
        signal.removeEventListener('abort', abort);
        if (--current.users === 0 && this.flights.get(key) === current) {
          this.flights.delete(key); current.controller.abort(new ChainReadError('upstream_timeout'));
        }
        if (error) reject(error); else resolve(value as T);
      };
      const abort = () => finish(new ChainReadError('upstream_timeout'));
      signal.addEventListener('abort', abort, { once: true });
      current.promise.then(value => finish(undefined, value), error => finish(error));
    });
  }
  /** A valid monotonic head remains usable for explicit-block reads even when
   * current reads must wait for a fresh block or a consistent host clock. */
  async head(options: { signal?: AbortSignal; current?: boolean; minSeqno?: number } = {}): Promise<ChainHead> {
    const current = options.current === true;
    return this.scope(options, async signal => {
      const cached = this.heads.fresh();
      if (cached && cached.seqno >= (options.minSeqno ?? 0) && (!current || this.heads.isCurrent(cached))) return cached;
      return this.shared(current ? 'head:current' : 'head', signal, signal => this.provenHead(current, signal));
    });
  }
  private blockProofRequest(known: ProofBlockId, target?: ProofBlockId): liteServer_getBlockProof {
    // Mode 1: a proof of the named block. Mode 2: of whatever the server holds last, for the walk along the key blocks.
    const id = (block: ProofBlockId) => ({ kind: 'tonNode.blockIdExt' as const, workchain: block.workchain, shard: block.shard,
      seqno: block.seqno, rootHash: block.rootHash, fileHash: block.fileHash });
    return { kind: 'liteServer.getBlockProof', mode: target ? 1 : 2, knownBlock: id(known), targetBlock: target ? id(target) : null };
  }
  /** The chain's last block. A peer's word for it (`liteServer.getMasterchainInfoExt`) is only a claim. The peer
   * that made it must prove the claimed block from the newest trusted key block: a chain of links, usually one,
   * each signed by the validators the previous key block names (`verifyBlockProof`). The tracker moves on
   * that proof and on nothing else. A claim its peer does not prove moves nothing and benches the peer, and
   * another peer is asked: a peer that names a block far in the future cannot raise the floor above the
   * honest peers' heads. */
  private async provenHead(current: boolean, signal: AbortSignal): Promise<ChainHead> {
    const engine = this.ensure(), lane = this.lane.getStore() ?? 'shared';
    let failure: unknown;
    for (let attempt = 0; attempt < HEAD_ATTEMPTS && !signal.aborted; attempt++) {
      if (!this.walked()) await this.caughtUp(signal);
      const known = this.trust.keyBlock(), floor = this.heads.current(), tip = this.tip;
      let claimant = -1, target: ProofBlockId | undefined, head: ChainHead | undefined, standing: ProvenBlock | undefined;
      /** Stand on a proven block; a current read needs it fresh, and another peer may hold a fresher one. */
      const accept = (block: ProvenBlock) => {
        const accepted = this.heads.accept(block);
        this.standOn(block);
        if (current) {
          try { this.heads.assertCurrent(accepted); }
          catch (cause) { throw new UnusableLiteAnswer(cause); }
        }
        head = accepted;
      };
      try {
        await engine.query(Functions.liteServer_getMasterchainInfoExt, { kind: 'liteServer.getMasterchainInfoExt', mode: 0 }, {
          signal, awaitSeqno: floor?.seqno, validate: (answer, peer) => {
            const last = (answer as liteServer_masterchainInfoExt).last;
            freshMasterchainBlock(last);
            const claimed: ProofBlockId = { workchain: last.workchain, shard: last.shard, seqno: last.seqno, rootHash: last.rootHash, fileHash: last.fileHash };
            // Blocks already proven need no second proof; a different block at a proven height is not the chain.
            const keyBlock = this.trust.provenKeyBlock();
            const proven = tip && sameProofBlock(claimed, tip.id) ? tip : keyBlock && sameProofBlock(claimed, keyBlock.id) ? keyBlock : undefined;
            if (proven) {
              // A peer that stopped at an old block must not hold the service there: another may be ahead. (Older
              // than a current read allows, the block is refused below and another peer asked for that reason.)
              const age = Date.now() / 1_000 - proven.utime;
              if (age > STANDING_HEAD_SECONDS && (!current || age <= 30)) {
                standing = proven;
                throw new UnusableLiteAnswer(new Error('This peer has no block after an old one.'));
              }
              accept(proven); return;
            }
            // The configured key block itself, before any block after it: there is no link to prove, and its time is unknown.
            if (!floor && sameProofBlock(claimed, known)) throw new UnusableLiteAnswer(new Error('The trusted key block is still the last block.'));
            if (claimed.seqno <= Math.max(known.seqno, floor?.seqno ?? 0)) throw new Error('Lagging or conflicting masterchain head');
            // A block its own peer calls old cannot serve a current read: ask the next peer rather than for its proof.
            if (current) {
              try { assertFreshHeadTime((answer as liteServer_masterchainInfoExt).lastUtime); }
              catch (cause) { throw new UnusableLiteAnswer(cause); }
            }
            claimant = peer; target = claimed;
          },
        });
      } catch (cause) {
        // Every peer asked stands at the same old block: the chain itself stands still, and that block is its head.
        if (!standing || head || target || signal.aborted) throw cause;
        try { accept(standing); } catch { throw cause; }
      }
      if (head) return head;
      if (!target) continue;
      const claimed = target;
      let forged = false, behind = false, proven = false, superseded = false;
      try {
        await engine.query(BLOCK_PROOF, this.blockProofRequest(known, claimed), {
          signal, peer: claimant, awaitSeqno: undefined, archive: false, timeout: HEAD_PROOF_MS, validate: answer => {
            let chain: ProvenChain;
            try { chain = this.trust.verify(known, answer as Buffer, claimed); }
            catch (cause) {
              // The other lane proved a newer key block while this proof was on its way: ask again from that one.
              if (cause instanceof SupersededKeyBlockError) { superseded = true; throw new UnusableLiteAnswer(cause); }
              forged = true; throw cause;
            }
            if (!chain.complete || !chain.block) {
              // Neither the block nor a later key block: no proof at all.
              if (chain.complete || this.trust.keyBlock().seqno <= known.seqno) { forged = true; throw new Error('Block proof made no progress.'); }
              // More key blocks in between than one answer holds (a long pause): walk them before the next claim.
              behind = true; this.recentUntil = this.standingUntil = 0;
              throw new UnusableLiteAnswer(new Error('The trusted key block is too far behind for one proof.'));
            }
            proven = true;
            this.provenFromNewest(chain.block);
            accept(chain.block);
          },
        });
        if (head) return head;
      } catch (cause) {
        if (signal.aborted) throw cause;
        failure = cause;
        if (forged) {
          engine.bench(claimant, FORGED_PROOF_BENCH_MS);
          this.logger.warn('lite server sent a block proof that does not verify', { peer: claimant, seqno: claimed.seqno, error: errorDiagnostic(cause) });
        } else if (!behind && !proven && !superseded) {
          // No proof in time. The first such claim costs the peer two seconds, repeated ones up to a minute. A proof
          // in between does not clear the count, only time does: a peer cannot buy a slow answer with each quick one.
          const key = `${lane}:${claimant}`, last = this.unproven.get(key), at = performance.now();
          const strikes = (last && at - last.at < UNPROVEN_MEMORY_MS ? last.strikes : 0) + 1;
          this.unproven.set(key, { strikes, at });
          engine.bench(claimant, Math.min(FORGED_PROOF_BENCH_MS, 2_000 * 2 ** Math.min(strikes - 1, 5)));
        }
      }
    }
    throw new ChainReadError(signal.aborted ? 'upstream_timeout' : 'upstream_unavailable', { cause: failure });
  }
  /** True while the newest trusted key block is the chain's newest: proven so by a recent block, or with every
   * connected peer found standing there a moment ago. */
  private walked(): boolean { return Date.now() < Math.max(this.recentUntil, this.standingUntil); }
  /** `block` was proven from the newest trusted key block in one complete answer. When it is recent, that key block
   * is the chain's newest: this is proven, where a server's word that its answer is complete says only where
   * that server's own chain ends. */
  private provenFromNewest(block: ProvenBlock): void {
    this.recentUntil = Math.max(this.recentUntil, (block.utime + TRUST_RECENT_SECONDS) * 1_000);
  }
  /** Resolves once the trusted key block is the chain's newest, as far as can be known: proven so by a recent
   * block, or with no reachable peer leading further (`catchUp`). The walk belongs to the source, not to the
   * caller: a caller that gives up leaves it running, and the next caller joins it. */
  private caughtUp(signal: AbortSignal): Promise<void> {
    const walk = this.catchingUp ??= this.catchUp().finally(() => { this.catchingUp = undefined; });
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(new ChainReadError('upstream_timeout'));
      signal.addEventListener('abort', abort, { once: true });
      walk.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      if (signal.aborted) abort();
    });
  }
  /** After a start from an old anchor the chain of key blocks to the present is long: the server answers 16
   * links at a time, each verified before the next is asked from the key block it reached.
   *
   * The walk is over when an answer proves a recent block. That an answer is complete is its server's word and
   * ends nothing: a server that stopped at an old block, or one that lies, says so too. Such a peer stands: its
   * verified answer reaches no later key block and no recent block. Another peer is asked in its place, and when
   * all that answered stand, each remaining peer is asked alone. Only when every configured peer stands does the
   * walk return without a recent block: the chain itself stands still (a stopped local network, an outage), and
   * its last block, old as it is, is the head a peer may then claim and prove; that finding holds for ten
   * seconds. A configured peer that was not heard (not connected, benched, silent) has agreed to nothing. With
   * one such the walk decides nothing and the head read fails as unavailable: the peers that are connected
   * first, or that an attacker leaves reachable, cannot alone have an old block of theirs served as the head.
   * The public lite-server lists are no reason to ask for less (two agreeing servers, say): their servers are
   * few operators' and fall behind together. A list with an entry that never connects serves no head while
   * the chain stands still, until the chain moves or the entry is removed. */
  private async catchUp(): Promise<void> {
    const started = Date.now(), from = this.trust.keyBlock().seqno;
    let answers = 0, failures = 0, undecided: ChainReadError | undefined;
    while (!this.walked()) {
      if (this.closed) throw new ChainReadError('upstream_unavailable');
      // Another thread of the service may have walked further meanwhile.
      this.trust.adoptSaved();
      const known = this.trust.keyBlock(), engine = this.ensure(), request = this.blockProofRequest(known);
      const standing = new Set<number>();
      /** Returns when the answer led further: to a later key block, or to a recent block and so to the walk's end. */
      const validate = (answer: unknown, peer: number) => {
        const refuse = (cause: unknown): never => {
          engine.bench(peer, FORGED_PROOF_BENCH_MS);
          this.logger.warn('lite server sent a block proof that does not verify', { peer, seqno: known.seqno, error: errorDiagnostic(cause) });
          throw cause;
        };
        let chain: ProvenChain;
        try { chain = this.trust.verify(known, answer as Buffer); }
        catch (cause) {
          // A head proof still on its way when the walk began reached a newer key block first: go on from it.
          if (cause instanceof SupersededKeyBlockError) return;
          return refuse(cause);
        }
        if (chain.complete && chain.block) this.provenFromNewest(chain.block);
        if (this.walked() || this.trust.keyBlock().seqno > known.seqno) return;
        if (!chain.complete) refuse(new Error('Block proof made no progress.'));
        standing.add(peer);
        throw new UnusableLiteAnswer(new Error('This peer has no block after an old one.'));
      };
      // Explicit options: this walk must not inherit the deadline or the lane wait of the caller that started it.
      const options = { signal: this.closing.signal, awaitSeqno: undefined, archive: false, timeout: CATCH_UP_ANSWER_MS, bulk: true, validate };
      try {
        try { await engine.query(BLOCK_PROOF, request, options); }
        catch (cause) {
          if (!standing.size || this.closed) throw cause;
          // Every peer that answered stands. The peers not yet heard are asked each alone, all at once; the first
          // that leads further ends the wait for the others.
          const stop = new AbortController(), signal = AbortSignal.any([this.closing.signal, stop.signal]);
          const health = engine.health();
          let further = false;
          await Promise.all(health.map(async (row, peer) => {
            if (standing.has(peer) || !row.ready || row.open) return;
            try { await engine.query(BLOCK_PROOF, request, { ...options, signal, peer }); further = true; stop.abort(); }
            catch (failure) {
              // A peer that lets the whole time for an answer pass is not waited for again soon.
              if (!standing.has(peer) && !stop.signal.aborted && !this.closed && boundedFailure(failure)?.timedOut) engine.bench(peer, FORGED_PROOF_BENCH_MS);
            }
          }));
          if (this.closed) throw cause;
          if (!further) {
            const unheard = health.length - standing.size;
            if (!unheard) { this.standingUntil = Date.now() + STANDING_CHAIN_MS; return; }
            undecided = new ChainReadError('upstream_unavailable', { cause: new Error(
              `The ${standing.size} peers that answered know no recent block and ${unheard} configured peers were not heard.`) });
            throw undecided;
          }
        }
        failures = 0;
        if (++answers % 50 === 0) this.logger.info('chain trust catching up', { keyBlock: this.trust.keyBlock().seqno, answers });
      } catch (cause) {
        if (this.closed) throw new ChainReadError('upstream_unavailable', { cause });
        // Asking the same peers again at once decides nothing more: the next head read walks again.
        if (cause === undecided) throw cause;
        // With no configured peer connected there is nobody to give a moment to (the engine already waited for
        // one to connect). The backoff below spent about four seconds of every waiting read's five-second
        // budget, so on a loaded host a read with no peer at all ended as a timeout instead of being refused.
        if (!engine.health().some(row => row.ready)) throw new ChainReadError('upstream_unavailable', { cause });
        // Keep what is proven; give the peers a moment and go on from there.
        if (++failures >= 5) throw new ChainReadError('upstream_unavailable', { cause });
        await new Promise<void>(resolve => { afterIo(250 * failures, resolve); });
      }
    }
    if (answers > 1) this.logger.info('chain trust caught up', { from, keyBlock: this.trust.keyBlock().seqno, answers, ms: Date.now() - started });
  }
  private standOn(block: ProvenBlock): void {
    this.tip = block;
    this.remember(block);
    const tips = this.recentTips;
    if (tips.at(-1) !== block) tips.push(block);
    while (tips.length > 1 && (block.utime - tips[0].utime > STALE_TIP_SECONDS || block.utime - tips[1].utime >= SETTLED_TIP_SECONDS)) tips.shift();
  }
  private remember(block: ProvenBlock): void {
    this.provenBlocks.delete(block.id.seqno);
    this.provenBlocks.set(block.id.seqno, block);
    if (this.provenBlocks.size > PROVEN_BLOCKS) this.provenBlocks.delete(this.provenBlocks.keys().next().value!);
  }
  /** One link backwards from `descendant`, a block proven here, to `target`, verified (`verifyAncestor`). From
   * `peer` alone when given: the peer that named `target` is the one to prove it. A proof that does not verify
   * benches its peer. */
  private async ancestorLink(descendant: ProvenBlock, target: ProofBlockId, peer?: number): Promise<ReturnType<typeof verifyAncestor>> {
    const engine = this.ensure();
    let proven: ReturnType<typeof verifyAncestor> | undefined;
    await engine.query(BLOCK_PROOF, this.blockProofRequest(descendant.id, target), { peer, awaitSeqno: descendant.id.seqno, validate: (answer, from) => {
      try { proven = verifyAncestor(descendant, decodeBlockProof(answer as Buffer), target); }
      catch (cause) {
        engine.bench(from, FORGED_PROOF_BENCH_MS);
        this.logger.warn('lite server sent a block proof that does not verify', { peer: from, seqno: target.seqno, error: errorDiagnostic(cause) });
        throw cause;
      }
    } });
    return proven!;
  }
  /** The masterchain block of sequence number `seqno`, proven. Which block has a sequence number is a lite
   * server's word (`liteServer.lookupBlock`) and so only a claim: the peer that made it must prove the named block
   * an ancestor of a head this source stands on, by one link backwards through that head's state. Until then
   * nothing reads at the block. A peer that names a block it cannot prove is passed over, and benched if what it
   * sends as proof does not verify. Blocks proven once are kept: the chain below a proven block does not change. */
  private async masterchainBlock(seqno: number, signal?: AbortSignal): Promise<ProvenBlock> {
    if (!Number.isSafeInteger(seqno) || seqno < 1 || seqno > 0xffffffff) throw new Error('Invalid masterchain block sequence number.');
    const known = this.provenBlocks.get(seqno);
    if (known) return known;
    let tip = this.tip;
    if (!tip || tip.id.seqno < seqno || Date.now() / 1_000 - tip.utime > STALE_TIP_SECONDS) {
      // A chain that stands still has no newer head to give: the one held then serves.
      try { await this.head({ signal, minSeqno: seqno }); }
      catch (cause) { if (!tip || tip.id.seqno < seqno) throw cause; }
      tip = this.tip;
    }
    if (!tip || tip.id.seqno < seqno) throw new ChainReadError('upstream_unavailable', { cause: new Error(`Masterchain block ${seqno} is after the proven head.`) });
    if (tip.id.seqno === seqno) return tip;
    const settled = this.recentTips[0], descendant = settled && settled.id.seqno > seqno ? settled : tip;
    const engine = this.ensure(), tried = new Set<number>();
    let failure: unknown;
    for (let attempt = 0; attempt < ANCESTOR_ATTEMPTS && !signal?.aborted; attempt++) {
      let claimant = -1, claimed: ProofBlockId | undefined;
      // A lookup no peer can serve (history every peer has pruned) fails as it always did.
      await engine.query(Functions.liteServer_lookupBlock, { kind: 'liteServer.lookupBlock', mode: 1,
        id: { kind: 'tonNode.blockId', workchain: -1, shard: MASTER_SHARD, seqno }, lt: null, utime: null }, { validate: (answer, peer) => {
        if (tried.has(peer)) throw new UnusableLiteAnswer(new Error('This peer did not prove the block it named.'));
        const id = (answer as liteServer_blockHeader).id;
        if (id.seqno !== seqno) throw new Error('Masterchain lookup returned another sequence number.');
        freshMasterchainBlock(id);
        claimant = peer; claimed = { workchain: id.workchain, shard: id.shard, seqno: id.seqno, rootHash: id.rootHash, fileHash: id.fileHash };
      } });
      tried.add(claimant);
      try {
        const { block } = await this.ancestorLink(descendant, claimed!, claimant);
        this.remember(block);
        return block;
      } catch (cause) { failure = cause; }
    }
    throw new ChainReadError(signal?.aborted ? 'upstream_timeout' : 'upstream_unavailable', { cause: failure });
  }

  private async getBlockData(block: {
    seqno: number;
    workchain: number;
    shard: string;
    rootHash: Buffer;
    fileHash: Buffer;
  }) {
    return this.queryLite(() =>
      this.client.engine.query(Functions.liteServer_getBlock, {
        kind: 'liteServer.getBlock',
        id: {
          kind: 'tonNode.blockIdExt',
          seqno: block.seqno,
          shard: block.shard,
          workchain: block.workchain,
          rootHash: block.rootHash,
          fileHash: block.fileHash,
        },
      })
    );
  }

  /** One original `liteServer.getAccountState` answer, unparsed. Every caller authenticates these bytes itself
   * (`provenShardAccount`, `readAccountAnchor`); the SDK's `getAccountStateRaw` additionally parsed the whole
   * account and shard state for summary fields nothing here reads, about as much CPU as the proof checks. */
  private async accountStateAnswer(account: Address, block: LiteBlockId) {
    const res = await this.queryLite(() => this.client.engine.query(Functions.liteServer_getAccountState, {
      kind: 'liteServer.getAccountState',
      id: { kind: 'tonNode.blockIdExt', seqno: block.seqno, shard: block.shard, workchain: block.workchain, rootHash: block.rootHash, fileHash: block.fileHash },
      account: { kind: 'liteServer.accountId', workchain: account.workChain, id: account.hash },
    }));
    return { block: res.id, shardBlock: res.shardblk, shardProof: res.shardProof, proof: res.proof, raw: res.state };
  }

  private async getMasterchainConfigProof(block: {
    seqno: number;
    workchain: number;
    shard: string;
    rootHash: Buffer;
    fileHash: Buffer;
  }) {
    return this.queryLite(() =>
      this.client.engine.query(Functions.liteServer_getConfigAll, {
        kind: 'liteServer.getConfigAll',
        mode: 0,
        id: {
          kind: 'tonNode.blockIdExt',
          seqno: block.seqno,
          shard: block.shard,
          workchain: block.workchain,
          rootHash: block.rootHash,
          fileHash: block.fileHash,
        },
      })
    );
  }

  private async readConfigAtBlock(expected: LiteBlockId, signal: AbortSignal, expectedTime?: number): Promise<Cell> {
    const owned = new AbortController();
    const combined = AbortSignal.any([signal, owned.signal]);
    const fail = (error: unknown): never => { owned.abort(error); throw error; };
    // Drain both physical calls on either failure before releasing this read.
    const [blockResult, configResult] = await this.ensure().withOptions({ signal: combined, awaitSeqno: expected.seqno }, () =>
      Promise.allSettled([this.getBlockData(expected).catch(fail), this.getMasterchainConfigProof(expected).catch(fail)]));
    if (blockResult.status === 'rejected') throw blockResult.reason;
    if (configResult.status === 'rejected') throw configResult.reason;
    const blockResponse = blockResult.value, configResponse = configResult.value;
    assertBlockId(blockResponse.id, expected, 'Config block response');
    assertBlockId(configResponse.id, expected, 'Config proof response');
    const block = verifiedReplayBlock(blockResponse.data, expected);
    const [blockProof] = proofRoots(configResponse.stateProof, 1);
    if (!blockProof.hash(0).equals(block.hash(0))) throw new Error('Config block proof identity mismatch.');
    const [state] = proofRoots(configResponse.configProof, 1);
    return provenConfig(block, state, expected, expectedTime ?? blockHeaderTime(block, expected));
  }

  async getConfig(options: ReadOptions = {}): Promise<{ head: ChainHead; configBoc: string }> {
    return this.scope(options, async signal => {
      const head = { ...(options.at ?? await this.head({ signal })) };
      const expected = liteBlock(head);
      // The proven block of that sequence number. Caller-supplied labels alone
      // never authenticate config, including a caller-supplied timestamp.
      const selected = await this.masterchainBlock(head.seqno, signal);
      assertBlockId(selected.id, expected, 'Config selected masterchain block');
      const config = await this.readConfigAtBlock(expected, signal, head.utime);
      return { head: { ...head }, configBoc: config.toBoc().toString('base64') };
    });
  }

  async getAccountState(address: string, options: ReadOptions = {}): Promise<AccountStateResponse> {
    return this.scope(options, async signal => {
      const head = options.at ?? await this.head({ signal });
      const normalized = Address.parse(address).toRawString();
      return this.shared(`account:${head.seqno}:${head.rootHashHex}:${head.fileHashHex}:${head.utime}:${normalized}`, signal, signal =>
        this.ensure().withOptions({ signal, awaitSeqno: head.seqno }, () => this.readAccountStateAtBlock(normalized, head, signal)));
    });
  }

  async getRecoveryProofAnchor(address: string, options: ReadOptions = {}): Promise<RecoveryProofAnchor> {
    return this.scope(options, async signal => {
      const head = { ...(options.at ?? await this.head({ signal })) }, parsed = Address.parse(address);
      if (parsed.workChain !== 0) throw new Error('Recovery proofs require a basechain account.');
      return this.ensure().withOptions({ signal, awaitSeqno: head.seqno }, async () => {
        const selected = await this.masterchainBlock(head.seqno, signal);
        assertBlockId(selected.id, liteBlock(head), 'Recovery selected masterchain block');
        const state = await this.accountStateAnswer(parsed, liteBlock(head));
        const exact = provenShardAccount(state, head, parsed);
        if (!exact) throw new Error('Recovery account is absent.');
        const id = state.shardBlock;
        return { account: parsed.toRawString(), head, shardBlock: { workchain: id.workchain, shard: id.shard,
          seqno: id.seqno, rootHashHex: id.rootHash.toString('hex'), fileHashHex: id.fileHash.toString('hex') },
          masterchainProofBoc: state.shardProof.toString('base64'), accountProofBoc: state.proof.toString('base64'),
          accountBoc: state.raw.toString('base64'), shardAccountBoc: exact.toBoc().toString('base64') };
      });
    });
  }

  async getRecoveryProofHistory(anchor: ChainHead, options: ReadOptions = {}): Promise<RecoveryProofHistory> {
    return this.scope(options, async signal => {
      const head = { ...(options.at ?? await this.head({ signal })) };
      if (anchor.seqno >= head.seqno) throw new Error('Recovery historical anchor is not earlier than the current head.');
      return this.ensure().withOptions({ signal, awaitSeqno: head.seqno }, async () => {
        const selected = await this.masterchainBlock(head.seqno, signal);
        assertBlockId(selected.id, liteBlock(head), 'Recovery current masterchain block');
        // The anchor is proven an ancestor of that head by the very link this returns.
        const { link } = await this.ancestorLink(selected, liteBlock(anchor));
        const [block] = proofRoots(link.proof, 1), [state] = proofRoots(link.stateProof, 1);
        const result = { head, anchor: { ...anchor }, blockBoc: block.toBoc().toString('base64'), stateBoc: state.toBoc().toString('base64') };
        validateRecoveryProofHistory(result);
        return result;
      });
    });
  }
  async read(calls: FreshReadCall[], options: ReadOptions = {}) {
    const run = () => this.scope(options, async signal => {
      const head = options.at ?? (options.pin ? await this.pinnedHead(options.pin, signal) : await this.head({ signal, current: true }));
      const results = await executeFreshCalls(calls, async (call, ownedSignal) => {
        if (ownedSignal.aborted) throw new ChainReadError('upstream_timeout');
        const address = Address.parse(call.address).toRawString();
        if (call.kind === 'account') return { kind: 'account', address, state: await this.getAccountState(address, { at: head, signal: ownedSignal }) };
        return { kind: 'getter', address, ...await this.runGetMethod(address, call.method, call.args, { at: head, signal: ownedSignal }) };
      }, signal);
      // Unpinned reads are current preflight batches. Explicit historical/cycle
      // boundaries retain their original block identity without wall-time reuse;
      // a client's pinned block was checked current before anything was read.
      if (!options.at && !options.pin) this.heads.assertCurrent(head);
      return { head, results };
    }, 18_000);
    // Everything this read does, including its head, runs on the fresh lane's connections and health.
    return options.lane === 'fresh' ? this.lane.run('fresh', run) : run();
  }
  /** The block a client named for the rest of a read that one request cannot hold (`ReadOptions.pin`). It must be
   * a masterchain block this source has proven, or proves one link back from its head, with the very hashes named,
   * and still current (`assertFreshHeadTime`). A block more than `PINNED_BLOCK_WINDOW` from the head cannot be
   * current and is refused before any lite query, so a pin never makes this source read history. */
  private async pinnedHead(pin: TonBlockIdExt, signal: AbortSignal): Promise<ChainHead> {
    const tip = this.tip;
    if (pin.workchain !== -1 || pin.shard !== MASTER_SHARD || !Number.isSafeInteger(pin.seqno) || pin.seqno < 1
      || (!this.provenBlocks.has(pin.seqno) && tip && Math.abs(tip.id.seqno - pin.seqno) > PINNED_BLOCK_WINDOW))
      throw new FreshReadUnavailableError(new Error('The named block is not a current block of this chain.'));
    const block = await this.masterchainBlock(pin.seqno, signal);
    const head: ChainHead = { ...freshMasterchainBlock(block.id), utime: block.utime };
    if (head.rootHashHex !== pin.rootHashHex || head.fileHashHex !== pin.fileHashHex)
      throw new FreshReadUnavailableError(new Error('The named block is not the chain\'s block at that sequence number.'));
    assertFreshHeadTime(head.utime);
    return head;
  }
  async getMasterchainSeqnoAtTime(utime: number, options: { signal?: AbortSignal } = {}): Promise<number> {
    return this.scope({ ...options, archive: true }, async () => {
      const block = await this.call(client => client.lookupBlockByUtime({ workchain: -1, shard: '-9223372036854775808', utime }));
      return freshMasterchainBlock(block.id).seqno;
    });
  }
  private async historicalHead(seqno: number): Promise<ChainHead> {
    if (!Number.isSafeInteger(seqno) || seqno < 1 || seqno > 0xffffffff) throw new Error('Invalid archival block');
    const block = await this.masterchainBlock(seqno);
    return { ...freshMasterchainBlock(block.id), utime: block.utime };
  }
  async getMasterchainHeadAtSeqno(seqno: number, options: { signal?: AbortSignal } = {}): Promise<ChainHead> {
    return this.scope({ ...options, archive: true }, signal =>
      this.ensure().withOptions({ signal, awaitSeqno: seqno }, () => this.historicalHead(seqno)));
  }
  async getAccountStateAtSeqno(address: string, seqno: number, options: { signal?: AbortSignal } = {}): Promise<AccountStateResponse> {
    return this.scope({ ...options, archive: true }, signal => this.ensure().withOptions({ signal, awaitSeqno: seqno }, async () => {
      const head = await this.historicalHead(seqno);
      return this.readAccountStateAtBlock(address, head, signal);
    }));
  }
  async getAccountStateAtTransaction(address: string, cursor: TransactionCursor, containingSeqno: number, options: { signal?: AbortSignal } = {}): Promise<AccountStateResponse> {
    return this.scope({ ...options, archive: true }, signal => this.ensure().withOptions({ signal, awaitSeqno: containingSeqno },
      () => this.readAccountStateAtTransaction(address, cursor, containingSeqno, signal)), 30_000);
  }
  private async readAccountStateAtTransaction(address: string, cursor: TransactionCursor, containingSeqno: number, signal: AbortSignal): Promise<AccountStateResponse> {
    if (!Number.isSafeInteger(containingSeqno) || containingSeqno < 1 ||
        !/^[1-9][0-9]*$/.test(cursor.lt)) throw new Error('Invalid exact archival cursor.');
    const parsed = Address.parse(address);
    if (parsed.workChain !== 0) throw new Error('Intermediate replay supports basechain accounts only.');
    const beforeProven = await this.masterchainBlock(containingSeqno - 1, signal);
    const beforeBlock = beforeProven.id;
    const beforeHead = { ...freshMasterchainBlock(beforeBlock), utime: beforeProven.utime };
    const before = await this.accountStateAnswer(parsed, beforeBlock);
    const original = provenShardAccount(before, beforeHead, parsed);
    // An absent dictionary entry has no serialized ShardAccount to preserve.
    // Only authenticated absence permits the canonical empty genesis boundary.
    const predecessor = original ?? emptyHistoricalShardAccount;
    const beforePointer = loadShardAccount(predecessor.beginParse());
    if (beforePointer.lastTransactionLt >= BigInt(cursor.lt)) {
      throw new Error('Historical predecessor is not before the requested cursor.');
    }
    const containingProven = await this.masterchainBlock(containingSeqno, signal);
    const containingHead = { ...freshMasterchainBlock(containingProven.id), utime: containingProven.utime };
    const containing = await this.accountStateAnswer(parsed, containingProven.id);
    provenShardAccount(containing, containingHead, parsed);
    const hash = /^[0-9a-f]{64}$/i.test(cursor.hash)
      ? Buffer.from(cursor.hash, 'hex') : Buffer.from(cursor.hash, 'base64');
    if (hash.length !== 32) throw new Error('Invalid exact archival hash.');
    const page = await this.call((client) => client.getAccountTransactions(
      parsed, cursor.lt, hash, MAX_HISTORICAL_REPLAY_TRANSACTIONS));
    const roots = Cell.fromBoc(page.transactions);
    if (!roots.length || roots.length !== page.ids.length || !roots[0].hash().equals(hash)) {
      throw new Error('Historical transaction page identity mismatch.');
    }
    const selected: { transaction: Cell; blockId: LiteBlockId }[] = [];
    let complete = false;
    for (let index = 0; index < roots.length; index++) {
      const tx = loadTransaction(roots[index].beginParse());
      if (index && page.ids[index].seqno > page.ids[index - 1].seqno) throw Error('Historical shard order mismatch.');
      selected.push({ transaction: roots[index], blockId: page.ids[index] });
      if (tx.prevTransactionLt === beforePointer.lastTransactionLt && tx.prevTransactionHash === beforePointer.lastTransactionHash) {
        complete = true; break;
      }
    }
    if (!complete) throw new Error('Historical transaction replay exceeds its bounded predecessor segment.');
    const fetchShard = async (id: LiteBlockId) => {
      if (signal.aborted) throw new ChainReadError('upstream_timeout');
      const response = await this.getBlockData(id);
      assertBlockId(response.id, id, 'Historical shard block');
      return response.data;
    };
    const interval = selected.every(item => blockIdsEqual(item.blockId, containing.shardBlock))
      ? undefined : await replayShardInterval(before.shardBlock, containing.shardBlock, fetchShard);
    for (const { blockId } of selected) {
      const expected = interval ? interval.get(blockId.seqno)?.id : containing.shardBlock;
      if (!expected) throw Error('Historical transaction outside shard interval.');
      assertBlockId(blockId, expected, 'Historical transaction containing shard block');
    }
    const contexts = new Map<string, { block: Cell; config: Cell }>();
    const steps: HistoricalReplayStep[] = [];
    for (const item of selected.reverse()) {
      if (signal.aborted) throw new ChainReadError('upstream_timeout');
      const key = item.blockId.rootHash.toString('hex');
      let context = contexts.get(key);
      if (!context) {
        const block = interval?.get(item.blockId.seqno)?.block ?? verifiedReplayBlock(await fetchShard(item.blockId), item.blockId);
        const { masterRef } = replayBlockContext(block);
        const config = await this.readConfigAtBlock(masterRef, signal);
        context = { block, config };
        contexts.set(key, context);
      }
      steps.push({ transaction: item.transaction, ...context });
    }
    const state = await replayHistoricalAccount({ address: parsed, cursor, predecessor, steps }, this.options.executor);
    const final = selected.at(-1)!;
    const genUtime = blockHeaderTime(steps.at(-1)!.block, final.blockId);
    return Object.freeze({ ...state, sourceMasterchain: Object.freeze({ ...containingHead }), anchor: { shardBlock: { workchain: final.blockId.workchain, shard: final.blockId.shard,
      seqno: final.blockId.seqno, rootHashHex: final.blockId.rootHash.toString('hex'), fileHashHex: final.blockId.fileHash.toString('hex') }, genUtime } });
  }

  private async readAccountStateAtBlock(address: string, head: ChainHead, signal: AbortSignal): Promise<AccountStateResponse> {
    const parsed = Address.parse(address);
    const { state, proofCells, proven: { shardAccount: exact } } = await this.provenAnswer(parsed, head, signal);
    const anchor = await readAccountAnchor(state, head, shard => this.client.getBlockHeader(shard), address, proofCells);
    const proven = exact ? loadShardAccount(exact.beginParse()) : null;
    const lastTx = proven ? { lt: proven.lastTransactionLt, hash: proven.lastTransactionHash } : null;
    if (lastTx && (lastTx.lt === 0n) !== (lastTx.hash === 0n)) throw new Error('Invalid proven account transaction pointer.');
    const account = proven?.account ?? null;
    const storageState = account?.storage?.state;
    const storageType = storageState?.type;
    if (account && !['uninit', 'active', 'frozen'].includes(storageType ?? '')) throw new Error('Invalid current lite account storage state.');
    const accountState =
      !account || storageType === 'uninit'
        ? ('uninitialized' as const)
        : storageType === 'frozen'
          ? ('frozen' as const)
          : ('active' as const);
    const activeState = storageType === 'active' && storageState ? storageState.state : null;
    const codeCell = activeState?.code ?? null;
    const dataCell = activeState?.data ?? null;
    let shardAccountBoc: string | undefined;
    return {
      anchor,
      sourceMasterchain: Object.freeze({ ...head }),
      balance: account?.storage.balance.coins.toString() ?? '0',
      // Serialized on first use, once: current-read batches return code and data, never the whole ShardAccount,
      // which is about as large as both together.
      get shardAccountBoc() { return exact ? shardAccountBoc ??= exact.toBoc().toString('base64') : undefined; },
      ...(exact === null ? { provenAbsent: true as const } : {}),
      lastTxLt: lastTx?.lt?.toString(),
      lastTxHash: lastTx ? bigintToBuffer(lastTx.hash).toString('base64') : undefined,
      accountState,
      codeBoc: codeCell ? serializeFreshBoc(codeCell) : null,
      codeHash: codeCell ? codeCell.hash().toString('hex') : null,
      dataBoc: dataCell ? serializeFreshBoc(dataCell) : null
    };
  }

  async getTransactions(address: string, limit: number, lt?: string, hash?: string, options: { signal?: AbortSignal; definiteAbsence?: boolean } = {}): Promise<RawTransaction[]> {
    const censusEligible = options.definiteAbsence === true && !!lt && !!hash;
    if (censusEligible) {
      if (this.exactReads >= MAX_CONCURRENT_EXACT_READS) throw new ChainReadError('upstream_unavailable');
      this.exactReads++;
    }
    try {
      return await this.scope({ ...options, archive: !!lt && !!hash }, signal => {
        const read = () => this.readTransactions(address, limit, lt, hash, signal);
        return lt && hash ? this.ensure().withArchivePage(JSON.stringify([address, lt, hash, limit]), read) : read();
      });
    } catch (error) {
      // Only a read that some lite server answered, rather than one no peer could serve, can turn out not held.
      if (!censusEligible || !liteAnswer(boundedFailure(error))) throw error;
      const census = await this.transactionCensus(address, limit, lt, hash, options.signal);
      if (census === 'not_held') throw new TransactionNotHeldError({ lt, hash });
      if (census) return census;
      throw error;
    } finally { if (censusEligible) this.exactReads--; }
  }
  private async readTransactions(address: string, limit: number, lt: string | undefined, hash: string | undefined, signal: AbortSignal): Promise<RawTransaction[]> {
    const parsed = Address.parse(address);
    let cursorLt = lt;
    let cursorHash = hash;

    if (!cursorLt || !cursorHash) {
      const state = await this.getAccountState(address, { signal });
      if (!state.lastTxLt || state.lastTxLt === '0') return [];
      cursorLt = state.lastTxLt; cursorHash = state.lastTxHash!;
    }

    const txs = await this.call((client) =>
      client.getAccountTransactions(parsed, cursorLt, Buffer.from(cursorHash, 'base64'), limit)
    );
    return transactionPage(txs, parsed, cursorLt, cursorHash);
  }
  /** Whether the chain holds the exact transaction `lt`/`hash` of `address`, asked of every configured lite server
   * after an exact read failed with at least one lite-server answer. Each peer's own answers decide its verdict:
   * - a page that starts with that transaction: held. The page is returned, whatever the other peers say.
   * - "transaction hash mismatch": the peer found the account's transaction at exactly `lt` with another hash. An
   *   account has at most one transaction at a logical time, so this is absent, from an archive peer or any other.
   * - "cannot locate transaction in block with specified logical time": the block the peer looked in has no
   *   transaction of the account at `lt`. The peer chooses that block by `lt` without an exact match (the first
   *   block of the account's shard whose end lt is at least `lt`, ArchiveSlice::get_block_common): a pruned peer
   *   that restarted chooses its oldest retained block for an older `lt`, and a block that ends exactly at `lt`
   *   cannot hold it either. So it is absent only when the same peer's lookupBlock by `lt` (the same block search)
   *   returns a header, bound to its block id, of a block of the account's shard whose range holds `lt`
   *   (startLt <= lt < endLt). Otherwise it is unknown.
   * - any other answer ("lt not in db" or "block not found" from a pruned or lagging peer, a timeout answer, a
   *   malformed or empty page): unknown.
   * - an unsent probe refused by local admission or left waiting for a wire slot: unknown.
   * - transport failure, wire timeout, peer not ready or benched: unreachable.
   * The chain does not hold the id when every peer that answered answered absent and at least two servers (distinct
   * public keys) did. So one lying server cannot make an id not held, even listed twice, one pruned or lagging peer
   * keeps it unavailable, and an unreachable peer is left out. A held transaction is answered not held only when every
   * peer that answered lies and at least two servers do.
   * Returns the held page, 'not_held', or null (unavailable: the caller keeps its own failure). */
  private async transactionCensus(address: string, limit: number, lt: string, hash: string, outer?: AbortSignal): Promise<RawTransaction[] | 'not_held' | null> {
    const engine = this.ensure(), client = this.client;
    const account = Address.parse(address), target = BigInt(lt), hashBytes = Buffer.from(hash, 'base64');
    const controller = new AbortController();
    const cancelTimer = afterIo(3_000, () => controller.abort(new ChainReadError('upstream_timeout')));
    const signal = AbortSignal.any([controller.signal, ...(outer ? [outer] : [])]);
    const ask = <T>(peer: number, run: () => Promise<T>) => engine.withOptions({ signal, peer }, run);
    // getTransactions searches by the account's 64-bit prefix (extract_addr_prefix) and lookupBlock by the shard it is
    // given; both search shard prefixes of at most 60 bits (shard_prefix), so the account's 60-bit shard, a valid shard
    // id, makes lookupBlock the same search.
    const prefix = BigInt.asIntN(64, (account.hash.readBigUInt64BE(0) & ~0xfn) | 0x8n).toString();
    const verdict = async (peer: number): Promise<RawTransaction[] | 'absent' | 'unknown' | 'unreachable'> => {
      let answer: Awaited<ReturnType<LiteClient['getAccountTransactions']>>;
      try { answer = await ask(peer, () => client.getAccountTransactions(account, lt, hashBytes, limit)); }
      catch (error) {
        const failure = boundedFailure(error);
        if (failure?.capacityLimited) return 'unknown';
        const refusal = liteAnswer(failure);
        if (!refusal) return 'unreachable';
        if (refusal.message === 'transaction hash mismatch') return 'absent';
        if (refusal.message !== 'cannot locate transaction in block with specified logical time') return 'unknown';
        try {
          const header = await ask(peer, () => engine.query(Functions.liteServer_lookupBlock, { kind: 'liteServer.lookupBlock', mode: 2,
            id: { kind: 'tonNode.blockId', workchain: account.workChain, shard: prefix, seqno: 0 }, lt, utime: null }));
          if (!shardContainsAccount(header.id, account)) return 'unknown';
          const { startLt, endLt } = blockHeaderLtRange(proofRoots(header.headerProof, 1)[0], header.id);
          return startLt <= target && target < endLt ? 'absent' : 'unknown';
        } catch { return 'unknown'; }
      }
      try { const page = transactionPage(answer, account, lt, hash); return page.length ? page : 'unknown'; }
      catch { return 'unknown'; }
    };
    try {
      const verdicts = await Promise.all(this.options.peers.map((_, peer) => verdict(peer)));
      const held = verdicts.find((entry): entry is RawTransaction[] => Array.isArray(entry));
      const answered = verdicts.filter(entry => entry !== 'unreachable');
      // Two configured entries with one public key are one server (its host name and its address, or two ports of one
      // proxy; the pool removes only exact host:port:key repeats): they are one vote.
      const servers = new Set(verdicts.flatMap((entry, peer) => entry === 'absent' ? [this.options.peers[peer].publicKey.toString('hex')] : []));
      const notHeld = !held && servers.size >= 2 && answered.every(entry => entry === 'absent');
      this.logger.info('exact transaction census', { address: account.toRawString(), lt, held: !!held, notHeld,
        absent: answered.filter(entry => entry === 'absent').length, unknown: answered.filter(entry => entry === 'unknown').length,
        unreachable: verdicts.length - answered.length });
      return held ?? (notHeld ? 'not_held' : null);
    } finally { cancelTimer(); }
  }

  /** Get-method `method` of `address` at the masterchain block `options.at` (else the proven head), computed here
   * as a lite server computes it, from the account and configuration proven at that block (`runProvenGetter`). No
   * lite server's answer to `runSmcMethod` is ever taken: a server can only refuse, not choose, the result. */
  async runGetMethod(address: string, method: string, args: TupleItem[] = [], options: ReadOptions = {}): Promise<GetterAnswer> {
    try {
      return await this.scope(options, async signal => {
        const head = options.at ?? await this.head({ signal }), target = Address.parse(address);
        const encoded = serializeTuple(args).toBoc({ idx: false }).toString('base64');
        return this.shared(`getter:${head.seqno}:${head.rootHashHex}:${head.fileHashHex}:${target.toRawString()}:${method}:${encoded}`, signal, signal =>
          this.ensure().withOptions({ signal, awaitSeqno: head.seqno }, () => this.runGetMethodAtBlock(target, method, args, head, signal)));
      });
    } catch (error) {
      this.logger.warn('getter unavailable', { address, method, error: errorDiagnostic(error) });
      throw error;
    }
  }
  private async runGetMethodAtBlock(target: Address, method: string, args: TupleItem[], head: ChainHead, signal: AbortSignal): Promise<GetterAnswer> {
    // Only a block this source proved: a caller-supplied label alone never selects the state a getter runs on.
    const selected = await this.masterchainBlock(head.seqno, signal);
    assertBlockId(selected.id, liteBlock(head), `Getter ${method} masterchain block`);
    const { proven } = await this.provenAnswer(target, head, signal);
    // An absent or inactive account answers without running anything (and without the configuration).
    const config = isActiveAccount(proven) ? await this.getterConfig(head, selected, signal) : Cell.EMPTY;
    try {
      return await runProvenGetter(await this.getterExecutor(), { address: target, account: proven, config, method, args },
        hashes => this.libraries(hashes));
    } catch (cause) {
      if (cause instanceof LocalGetterUnavailableError) throw new ChainReadError('upstream_unavailable', { cause });
      throw cause;
    }
  }
  private getterExecutor(): Promise<IExecutor> {
    return this.options.executor ? Promise.resolve(this.options.executor) : (this.inlineExecutor ??= Executor.create());
  }
  /** One `liteServer.getAccountState` answer at `head`, proven (`provenAccount`), shared by the account reads and
   * get-methods of one batch. */
  private provenAnswer(address: Address, head: ChainHead, signal: AbortSignal): Promise<{ state: AccountStateAnswer; proofCells?: Cell[]; proven: ProvenAccount }> {
    return this.shared(`account-answer:${head.seqno}:${head.rootHashHex}:${head.fileHashHex}:${address.toRawString()}`, signal, async () => {
      const block = liteBlock(head);
      const state = await this.accountStateAnswer(address, block);
      assertBlockId(state.block, block, 'Account masterchain block');
      // The block/state proof is parsed once: it proves both the account's time and its state.
      let proofCells: Cell[] | undefined;
      try { proofCells = state.proof.length ? Cell.fromBoc(state.proof) : undefined; }
      catch (cause) { throw new ChainReadError('upstream_unavailable', { cause }); }
      return { state, proofCells, proven: provenAccount(state, head, address, proofCells) };
    });
  }
  /** The configuration a get-method at `head` runs with: the one `head`'s state holds (a lite server's
   * `extract_config` of that state). A masterchain state takes a new configuration only in a key block
   * (`Collator::create_mc_state_extra` marks the block a key block whenever it installs one), so every block of
   * one key-block epoch holds the same: proven once per epoch, at the first head read in it. */
  private async getterConfig(head: ChainHead, block: ProvenBlock, signal: AbortSignal): Promise<Cell> {
    const epoch = block.keyBlock ? block.id.seqno : block.prevKeyBlockSeqno;
    const known = this.getterConfigs.get(epoch);
    if (known) return known;
    return this.shared(`getter-config:${epoch}`, signal, async signal => {
      const config = await this.readConfigAtBlock(liteBlock(head), signal, head.utime);
      this.getterConfigs.set(epoch, config);
      while (this.getterConfigs.size > GETTER_CONFIGS) this.getterConfigs.delete(Math.min(...this.getterConfigs.keys()));
      return config;
    });
  }
  /** Library cells by hash. Any server's bytes do: `runProvenGetter` keeps only a cell whose hash is the one the
   * proven code names. */
  private async libraries(hashes: readonly Buffer[]): Promise<Cell[]> {
    const answer = await this.queryLite(() => this.ensure().query(Functions.liteServer_getLibraries,
      { kind: 'liteServer.getLibraries', libraryList: hashes.map(hash => Buffer.from(hash)) }));
    return answer.result.flatMap(entry => {
      try { const roots = Cell.fromBoc(entry.data); return roots.length === 1 ? [roots[0]] : []; }
      catch { return []; }
    });
  }

  async sendMessage(boc: Buffer, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.scope(options, async () => { await this.client.sendMessage(boc); });
  }
  /** One row per peer across both lanes: a failure or open circuit on either lane shows. `peersReady` is
   * the smaller lane's count of peers it can use now, so a lane left without peers reads as unhealthy
   * even while the other lane still serves. */
  health() {
    const lanes = this.lanes ? [this.lanes.shared.engine.health(), this.lanes.fresh.engine.health()] : [];
    const peers = this.options.peers.map((_, index) => {
      const rows = lanes.map(lane => lane[index]);
      return { index, ready: rows.some(row => row.ready), open: rows.some(row => row.open),
        failures: Math.max(0, ...rows.map(row => row.failures)),
        latencyMs: rows.map(row => row.latencyMs).find(ms => ms !== null) ?? null };
    });
    const usable = lanes.map(lane => lane.filter(row => row.ready && !row.open).length);
    return { peersConfigured: peers.length, peersReady: usable.length ? Math.min(...usable) : 0, head: this.heads.current(), peers };
  }
  async close(): Promise<void> {
    if (this.closed) return; this.closed = true;
    this.closing.abort(new ChainReadError('upstream_unavailable'));
    for (const flight of this.flights.values()) flight.controller.abort(new ChainReadError('upstream_unavailable'));
    this.flights.clear();
    for (const lane of Object.values(this.lanes ?? {})) lane.engine.close();
  }
}

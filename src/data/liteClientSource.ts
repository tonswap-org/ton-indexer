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
import { provenShardAccount, provenConfig, proofRoots } from './liteProof';
import { LiteClient, type LiteEngine } from 'ton-lite-client';
import { AbortableLitePeer, afterIo, BoundedLiteEngine, BoundedLiteQueryError, LiteServerAnswerError, UnusableLiteAnswer } from './boundedLiteEngine';
import type { LiteserverPeer } from './liteserverPool';
import { HeadTracker } from './headTracker';
import { createLiteClientCache } from './liteAccountCache';
import { readAccountAnchor, blockHeaderTime, blockHeaderLtRange, shardContainsAccount } from './accountAnchor';
import { emptyHistoricalShardAccount } from './accountState';
import { executeFreshCalls, freshMasterchainBlock,
  FreshReadUnavailableError, type FreshReadCall } from './freshRead';
import { serializeFreshBoc } from './freshBocValidation';
import { errorDiagnostic, type Logger } from '../utils/logger';
import { Functions } from 'ton-lite-client/dist/schema';
import { Network } from '../models';
import {
  AccountStateResponse,
  RawTransaction,
  ChainReadError, type ChainSource, type ChainHead, type ReadOptions,
  TransactionCursor, TransactionNotHeldError,
  type RecoveryProofAnchor, type RecoveryProofHistory,
} from './dataSource';
import { validateRecoveryProofHistory } from './t3ProofBundle';
import type { IExecutor } from '@ton/sandbox';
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
type SourceOptions = { network: Network; peers: LiteserverPeer[]; logger: Logger; observer?: ChainSourceObserver;
  engineFactory?: (peer: LiteserverPeer) => LiteEngine;
  /** Where historical replay runs its transactions; without one they run on the calling thread. */
  replayExecutor?: IExecutor };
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
  private readonly heads: HeadTracker;
  private readonly flights = new Map<string, Flight>();
  private exactReads = 0;
  private readonly logger: Logger;
  constructor(private readonly options: SourceOptions) {
    if (!options.peers.length) throw new Error('No liteserver endpoints configured');
    this.network = options.network;
    this.logger = options.logger;
    this.heads = new HeadTracker(this.network, options.observer?.head);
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
      return this.shared(current ? 'head:current' : 'head', signal, async signal => {
        let accepted: ChainHead | undefined;
        await this.ensure().query(Functions.liteServer_getMasterchainInfoExt, { kind: 'liteServer.getMasterchainInfoExt', mode: 0 }, {
          signal, awaitSeqno: this.heads.current()?.seqno, validate: candidate => {
            const head = this.heads.accept(candidate as Parameters<HeadTracker['accept']>[0]);
            if (current) {
              try { this.heads.assertCurrent(head); }
              catch (cause) { throw new UnusableLiteAnswer(cause); }
            }
            accepted = head;
          },
        });
        return accepted!;
      });
    });
  }
  private async lookupMasterchainBlock(seqno: number) {
    const block = await this.queryLite(() =>
      this.client.lookupBlockByID({
        workchain: -1,
        shard: '-9223372036854775808',
        seqno,
      })
    );
    if (block.id.seqno !== seqno) throw new Error('Masterchain lookup returned another sequence number.');
    freshMasterchainBlock(block.id);
    return block;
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
      // Re-resolve the requested masterchain identity. Caller-supplied labels
      // alone never authenticate config, including a caller-supplied timestamp.
      const selected = await this.lookupMasterchainBlock(head.seqno);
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
        this.ensure().withOptions({ signal, awaitSeqno: head.seqno }, () => this.readAccountStateAtBlock(normalized, liteBlock(head), head)));
    });
  }

  async getRecoveryProofAnchor(address: string, options: ReadOptions = {}): Promise<RecoveryProofAnchor> {
    return this.scope(options, async signal => {
      const head = { ...(options.at ?? await this.head({ signal })) }, parsed = Address.parse(address);
      if (parsed.workChain !== 0) throw new Error('Recovery proofs require a basechain account.');
      return this.ensure().withOptions({ signal, awaitSeqno: head.seqno }, async () => {
        const selected = await this.lookupMasterchainBlock(head.seqno);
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
        const selected = await this.lookupMasterchainBlock(head.seqno);
        assertBlockId(selected.id, liteBlock(head), 'Recovery current masterchain block');
        const old = await this.lookupMasterchainBlock(anchor.seqno);
        assertBlockId(old.id, liteBlock(anchor), 'Recovery historical masterchain block');
        const response = await this.queryLite(() => this.client.engine.query(Functions.liteServer_getBlockProof, {
          kind: 'liteServer.getBlockProof', mode: 1,
          knownBlock: { kind: 'tonNode.blockIdExt', ...liteBlock(head) },
          targetBlock: { kind: 'tonNode.blockIdExt', ...liteBlock(anchor) },
        }));
        assertBlockId(response.from, liteBlock(head), 'Recovery history source');
        assertBlockId(response.to, liteBlock(anchor), 'Recovery history target');
        if (!response.complete || response.steps.length !== 1 || response.steps[0].kind !== 'liteServer.blockLinkBack') {
          throw new Error('Direct original prev_blocks path is unavailable.');
        }
        const link = response.steps[0];
        assertBlockId(link.from, liteBlock(head), 'Recovery history link source');
        assertBlockId(link.to, liteBlock(anchor), 'Recovery history link target');
        const [block] = proofRoots(link.proof, 1), [state] = proofRoots(link.stateProof, 1);
        const result = { head, anchor: { ...anchor }, blockBoc: block.toBoc().toString('base64'), stateBoc: state.toBoc().toString('base64') };
        validateRecoveryProofHistory(result);
        return result;
      });
    });
  }
  async read(calls: FreshReadCall[], options: ReadOptions = {}) {
    const run = () => this.scope(options, async signal => {
      const head = options.at ?? await this.head({ signal, current: true });
      const results = await executeFreshCalls(calls, async (call, ownedSignal) => {
        if (ownedSignal.aborted) throw new ChainReadError('upstream_timeout');
        const address = Address.parse(call.address).toRawString();
        if (call.kind === 'account') return { kind: 'account', address, state: await this.getAccountState(address, { at: head, signal: ownedSignal }) };
        return { kind: 'getter', address, ...await this.runGetMethod(address, call.method, call.args, { at: head, signal: ownedSignal }) };
      }, signal);
      // Unpinned reads are current preflight batches. Explicit historical/cycle
      // boundaries retain their original block identity without wall-time reuse.
      if (!options.at) this.heads.assertCurrent(head);
      return { head, results };
    }, 18_000);
    // Everything this read does, including its head, runs on the fresh lane's connections and health.
    return options.lane === 'fresh' ? this.lane.run('fresh', run) : run();
  }
  async getMasterchainSeqnoAtTime(utime: number, options: { signal?: AbortSignal } = {}): Promise<number> {
    return this.scope({ ...options, archive: true }, async () => {
      const block = await this.call(client => client.lookupBlockByUtime({ workchain: -1, shard: '-9223372036854775808', utime }));
      return freshMasterchainBlock(block.id).seqno;
    });
  }
  private async historicalHead(seqno: number): Promise<ChainHead> {
    if (!Number.isSafeInteger(seqno) || seqno < 1 || seqno > 0xffffffff) throw new Error('Invalid archival block');
    const header = await this.lookupMasterchainBlock(seqno);
    const [block] = proofRoots(header.headerProof, 1);
    return { ...freshMasterchainBlock(header.id), utime: blockHeaderTime(block, header.id) };
  }
  async getMasterchainHeadAtSeqno(seqno: number, options: { signal?: AbortSignal } = {}): Promise<ChainHead> {
    return this.scope({ ...options, archive: true }, signal =>
      this.ensure().withOptions({ signal, awaitSeqno: seqno }, () => this.historicalHead(seqno)));
  }
  async getAccountStateAtSeqno(address: string, seqno: number, options: { signal?: AbortSignal } = {}): Promise<AccountStateResponse> {
    return this.scope({ ...options, archive: true }, signal => this.ensure().withOptions({ signal, awaitSeqno: seqno }, async () => {
      const head = await this.historicalHead(seqno);
      return this.readAccountStateAtBlock(address, liteBlock(head), head);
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
    const beforeHeader = await this.lookupMasterchainBlock(containingSeqno - 1);
    const beforeBlock = beforeHeader.id;
    const [beforeHeaderRoot] = proofRoots(beforeHeader.headerProof, 1);
    const beforeHead = { ...freshMasterchainBlock(beforeBlock), utime: blockHeaderTime(beforeHeaderRoot, beforeBlock) };
    const before = await this.accountStateAnswer(parsed, beforeBlock);
    const original = provenShardAccount(before, beforeHead, parsed);
    // An absent dictionary entry has no serialized ShardAccount to preserve.
    // Only authenticated absence permits the canonical empty genesis boundary.
    const predecessor = original ?? emptyHistoricalShardAccount;
    const beforePointer = loadShardAccount(predecessor.beginParse());
    if (beforePointer.lastTransactionLt >= BigInt(cursor.lt)) {
      throw new Error('Historical predecessor is not before the requested cursor.');
    }
    const containingHeader = await this.lookupMasterchainBlock(containingSeqno);
    const [containingRoot] = proofRoots(containingHeader.headerProof, 1);
    const containingHead = { ...freshMasterchainBlock(containingHeader.id), utime: blockHeaderTime(containingRoot, containingHeader.id) };
    const containing = await this.accountStateAnswer(parsed, containingHeader.id);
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
    const state = await replayHistoricalAccount({ address: parsed, cursor, predecessor, steps }, this.options.replayExecutor);
    const final = selected.at(-1)!;
    const genUtime = blockHeaderTime(steps.at(-1)!.block, final.blockId);
    return Object.freeze({ ...state, sourceMasterchain: Object.freeze({ ...containingHead }), anchor: { shardBlock: { workchain: final.blockId.workchain, shard: final.blockId.shard,
      seqno: final.blockId.seqno, rootHashHex: final.blockId.rootHash.toString('hex'), fileHashHex: final.blockId.fileHash.toString('hex') }, genUtime } });
  }

  private async readAccountStateAtBlock(address: string, block: LiteBlockId, head: ChainHead): Promise<AccountStateResponse> {
    const parsed = Address.parse(address);
    const state = await this.accountStateAnswer(parsed, block);
    assertBlockId(state.block, block, 'Account masterchain block');
    // The block/state proof is parsed once: it proves both the account's time and its state.
    let proofCells: Cell[] | undefined;
    try { proofCells = state.proof.length ? Cell.fromBoc(state.proof) : undefined; }
    catch (cause) { throw new ChainReadError('upstream_unavailable', { cause }); }
    const anchor = await readAccountAnchor(state, head, shard => this.client.getBlockHeader(shard), address, proofCells);
    const exact = provenShardAccount(state, head, parsed, proofCells);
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

  async runGetMethod(address: string, method: string, args: TupleItem[] = [], options: ReadOptions = {}): Promise<{ exitCode: number; stack: TupleItem[] }> {
    try {
      return await this.scope(options, async signal => {
        const head = options.at ?? await this.head({ signal }), target = Address.parse(address);
        const encoded = serializeTuple(args).toBoc({ idx: false }).toString('base64');
        return this.shared(`getter:${head.seqno}:${head.rootHashHex}:${head.fileHashHex}:${target.toRawString()}:${method}:${encoded}`, signal, signal =>
          this.ensure().withOptions({ signal, awaitSeqno: head.seqno }, () => this.runGetMethodAtBlock(target, method, args, liteBlock(head))));
      });
    } catch (error) {
      this.logger.warn('liteserver getter unavailable', { address, method, error: errorDiagnostic(error) });
      throw error;
    }
  }
  private async runGetMethodAtBlock(
    target: Address,
    method: string,
    args: TupleItem[],
    block: LiteBlockId
  ): Promise<{ exitCode: number; stack: TupleItem[] }> {
    const params = args.length > 0 ? serializeTuple(args).toBoc({ idx: false, crc32: false }) : Buffer.alloc(0);
    const res = await this.call((client) => client.runMethod(target, method, params, block));
    assertBlockId(res.block, block, `Getter ${method} masterchain block`);
    if (!Number.isSafeInteger(res.exitCode) || (res.result !== null && typeof res.result !== 'string'))
      throw new FreshReadUnavailableError();
    const exitCode = typeof res?.exitCode === 'number' ? res.exitCode : Number.NaN;
    if (!Number.isSafeInteger(exitCode)) throw new ChainReadError('upstream_unavailable');
    const stack =
      res?.result && typeof res.result === 'string'
        ? parseTuple(Cell.fromBoc(Buffer.from(res.result, 'base64'))[0])
        : [];
    return {
      exitCode,
      stack
    };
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
    for (const flight of this.flights.values()) flight.controller.abort(new ChainReadError('upstream_unavailable'));
    this.flights.clear();
    for (const lane of Object.values(this.lanes ?? {})) lane.engine.close();
  }
}

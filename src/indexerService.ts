import { withReadDeadline } from './api/deadline';
import { assertFreshHeadTime, MAX_FUTURE_HEAD_SECONDS } from './data/freshHead';
import { hasEmptyAccountHistory } from './data/accountState';
import { readOriginalTransactionEvidence, originalTransactionToToncenter } from './data/transactionEvidence';
import { isRetiredPerpsGetter } from './data/currentGetters';
import { Address, Cell, TupleItem, parseTuple, serializeTuple } from '@ton/core';
import { Config } from './config';
import { MemoryStore, type AddressEntry } from './store/memoryStore';
import { SHARED_CLIENT } from './store/watchInterest';
import {
  RawTransaction,
  ChainSource, ChainHead, ChainReadError, type TonBlockIdExt,
  transactionPageIsLinkedInclusiveSegment,
  transactionPageReachesHistoryStart
} from './data/dataSource';
import { OpcodeSets } from './utils/opcodes';
import {
  AccountState,
  PageCursor,
  HealthStatus,
  IndexedTx,
  Network,
  UiTx,
} from './models';
import { classifyTransaction } from './utils/txClassifier';
import { MetricsCollector } from './metricsCollector';
import { PoolTracker } from './poolTracker';
import { LRUCache } from 'lru-cache';
import { readDlmmPoolTrade } from './utils/dlmmPoolTrade';
import { assertFreshReadBatch, FreshReadUnavailableError, type FreshReadCall } from './data/freshRead';

import { createSnapshotReader, type SnapshotReader } from './api/snapshotReader';

type ServiceReadOptions = { signal?: AbortSignal };

type ToncenterStackEntry = [string, unknown];
type ToncenterRunResult = {
  stack: ToncenterStackEntry[];
  exit_code: number;
  gas_used: number | null;
};

const normalizeAddress = (value: string) => {
  try {
    return Address.parse(value).toRawString();
  } catch {
    return value.trim().toLowerCase();
  }
};

const transactionIdentity = (transaction: { lt: string; hash: string }) =>
  `${transaction.lt}:${transaction.hash}`;

const retainedExactInitialTransactionPage = (
  raw: readonly RawTransaction[],
  retained: readonly IndexedTx[]
) => {
  const rawIdentities = new Set(raw.map(transactionIdentity));
  if (rawIdentities.size !== raw.length || retained.length !== raw.length) return false;
  const retainedIdentities = new Set(retained.map(transactionIdentity));
  return retainedIdentities.size === retained.length &&
    [...rawIdentities].every((identity) => retainedIdentities.has(identity));
};

export type MarketCandleInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export type MarketCandle = {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeBase: number;
  volumeQuote: number;
  tradeCount: number;
  sourceTxIds: string[];
};

export type MarketCandlesResponse = {
  market_key: string;
  market_address: string;
  interval: MarketCandleInterval;
  from_utime: number | null;
  to_utime: number | null;
  candle_count: number;
  history_complete: boolean;
  synced_at: number;
  network: Network;
  candles: MarketCandle[];
};

const MARKET_CANDLE_INTERVAL_SECONDS: Record<MarketCandleInterval, number> = {
  '1m': 60,
  '5m': 5 * 60,
  '15m': 15 * 60,
  '1h': 60 * 60,
  '4h': 4 * 60 * 60,
  '1d': 24 * 60 * 60,
};

const rawAmountToNumber = (value: string | undefined, decimals: number): number | null => {
  if (!value || !/^\d+$/.test(value)) return null;
  let raw: bigint;
  try {
    raw = BigInt(value);
  } catch {
    return null;
  }
  if (raw <= 0n) return null;
  const result = Number(raw) / 10 ** decimals;
  return Number.isFinite(result) && result > 0 ? result : null;
};

// `engine_config` is a canonical, fixed-width getter for the first Perps
// release. Keep its arity and fee slot explicit so a truncated or unrelated
// tuple can never be mistaken for a trade-fee quote.
const toBocBase64 = (cell: any): string | null => {
  if (!cell) return null;
  try {
    return Buffer.from(cell.toBoc()).toString('base64');
  } catch {
    return null;
  }
};

const tupleItemToTvmStackEntry = (item: TupleItem): Record<string, unknown> => {
  if (item.type === 'null') return { '@type': 'tvm.stackEntryNull' };
  if (item.type === 'nan') return { '@type': 'tvm.stackEntryNaN' };
  if (item.type === 'int') {
    return {
      '@type': 'tvm.stackEntryNumber',
      number: {
        '@type': 'tvm.numberDecimal',
        number: item.value.toString(10),
      },
    };
  }
  if (item.type === 'cell') {
    return {
      '@type': 'tvm.stackEntryCell',
      cell: {
        '@type': 'tvm.cell',
        bytes: toBocBase64(item.cell) ?? '',
      },
    };
  }
  if (item.type === 'slice') {
    return {
      '@type': 'tvm.stackEntrySlice',
      slice: {
        '@type': 'tvm.slice',
        bytes: toBocBase64(item.cell) ?? '',
      },
    };
  }
  if (item.type === 'builder') {
    return {
      '@type': 'tvm.stackEntryBuilder',
      builder: {
        '@type': 'tvm.builder',
        bytes: toBocBase64(item.cell) ?? '',
      },
    };
  }
  if (item.type === 'tuple') {
    return {
      '@type': 'tvm.stackEntryTuple',
      tuple: {
        '@type': 'tvm.tuple',
        elements: item.items.map(tupleItemToTvmStackEntry),
      },
    };
  }
  throw new Error('Unsupported nested TVM stack item.');
};

const tupleItemToToncenterStackEntry = (item: TupleItem): ToncenterStackEntry => {
  if (item.type === 'null') return ['null', null];
  if (item.type === 'int') return ['num', item.value.toString(10)];
  if (item.type === 'nan') return ['nan', null];
  if (item.type === 'cell') {
    const b64 = toBocBase64(item.cell);
    return ['cell', { bytes: b64 ?? '' }];
  }
  if (item.type === 'slice') {
    const b64 = toBocBase64(item.cell);
    return ['slice', { bytes: b64 ?? '' }];
  }
  if (item.type === 'builder') {
    const b64 = toBocBase64(item.cell);
    return ['builder', { bytes: b64 ?? '' }];
  }
  if (item.type === 'tuple') {
    return ['tuple', { elements: item.items.map(tupleItemToTvmStackEntry) }];
  }
  return ['unknown', null];
};

export class IndexerService {
  private config: Config;
  private store: MemoryStore;
  private source: ChainSource;
  private opcodes: OpcodeSets;
  private network: Network;
  private lastHead?: ChainHead;
  private readonly snapshotReader: SnapshotReader;
  private enqueueBackfill?: (address: string, client: string) => void;
  private catchUp?: (address: string, signal: AbortSignal) => Promise<void>;
  /** When the head before the current one arrived. A state read since then is at most one head behind. */
  private previousHeadAt?: number;
  private lastHeadAt?: number;
  private metrics?: MetricsCollector;
  private poolTracker?: PoolTracker;
  private txCache: LRUCache<string, { value: any; signature: string }>;
  private healthCache?: { value: HealthStatus; expiresAt: number };
  constructor(
    config: Config,
    store: MemoryStore,
    source: ChainSource,
    opcodes: OpcodeSets,
    jettonRoots: Array<{ master: string; symbol?: string }>,
    metrics?: MetricsCollector,
    poolTracker?: PoolTracker,
    private readonly runtime: { ledgerStatus?: () => HealthStatus['ledger']; diskState?: () => HealthStatus['disk'] } = {}
  ) {
    this.config = config;
    this.store = store;
    this.source = source;
    this.opcodes = opcodes;
    this.network = config.network;
    this.snapshotReader = createSnapshotReader(source);
    this.metrics = metrics;
    this.poolTracker = poolTracker;

    const txCacheMax = Math.max(
      1000,
      Math.min(config.globalMaxPages, config.maxAddresses * config.maxPagesPerAddress)
    );

    this.txCache = new LRUCache({
      max: txCacheMax,
      ttl: config.txCacheTtlMs,
      allowStale: false,
    });
  }

  setBackfillEnqueue(fn: (address: string, client: string) => void) {
    this.enqueueBackfill = fn;
  }

  /** How a request brings a retained history that is no longer followed up to the account's head. */
  setCatchUp(fn: (address: string, signal: AbortSignal) => Promise<void>) {
    this.catchUp = fn;
  }

  setMasterchainInfo(head: ChainHead) {
    if (head.seqno !== this.lastHead?.seqno) {
      this.previousHeadAt = this.lastHeadAt;
      this.lastHeadAt = Date.now();
    }
    this.lastHead = head;
    this.healthCache = undefined;
  }

  getHealth(): HealthStatus {
    if (this.config.responseCacheEnabled && this.config.healthCacheTtlMs > 0) {
      if (this.healthCache && this.healthCache.expiresAt > Date.now()) {
        return this.healthCache.value;
      }
    }

    const chain = this.source.health();
    const head = chain.head;
    const rawAge = head ? Math.floor(Date.now() / 1000) - head.utime : null;
    // A clock offset outside current-read tolerance must remain visible to operators.
    const headAgeSec = rawAge !== null && rawAge >= -MAX_FUTURE_HEAD_SECONDS ? Math.max(0, rawAge) : rawAge;
    const response: HealthStatus = {
      lastMasterSeqno: this.lastHead?.seqno ?? head?.seqno,
      indexerLagSec: headAgeSec ?? undefined,
      chain: { peersConfigured: chain.peersConfigured, peersReady: chain.peersReady,
        headSeqno: head?.seqno ?? null, headAgeSec },
      ledger: this.runtime.ledgerStatus?.() ?? 'disabled', disk: this.runtime.diskState?.() ?? 'ok',
    };
    if (this.config.responseCacheEnabled && this.config.healthCacheTtlMs > 0) {
      this.healthCache = { value: response, expiresAt: Date.now() + this.config.healthCacheTtlMs };
    }
    return response;
  }

  private getTxHistorySignature(entry: AddressEntry | undefined) {
    return entry ? `${entry.historyRevision}:${entry.stats.historyComplete}` : null;
  }

  private getCached<T>(
    cache: LRUCache<string, { value: T; signature: string }>,
    key: string,
    signature: string
  ) {
    const cached = cache.get(key);
    if (!cached) return null;
    if (cached.signature !== signature) return null;
    return cached.value;
  }

  private setCached<T>(
    cache: LRUCache<string, { value: T; signature: string }>,
    key: string,
    value: T,
    signature: string | null,
    ttl: number
  ) {
    if (!this.config.responseCacheEnabled || !signature || ttl <= 0) return;
    cache.set(key, { value, signature }, { ttl });
  }

  /** Select the block once, before reading any state. A historical read cannot change the process head. */
  async withRpcBlock<T>(seqno: number | undefined, options: ServiceReadOptions,
    read: (head: ChainHead, signal: AbortSignal) => Promise<T>) {
    return withReadDeadline(options, 5_000, async signal => {
      if (this.source.network !== this.network) throw new ChainReadError('upstream_unavailable');
      const latest = await this.source.head({ signal, current: seqno === undefined, minSeqno: seqno });
      if (seqno !== undefined && seqno > latest.seqno) throw new ChainReadError('upstream_unavailable');
      const head = seqno === undefined || seqno === latest.seqno ? latest : await this.source.getMasterchainHeadAtSeqno(seqno, { signal });
      if (head.workchain !== -1 || head.shard !== '-9223372036854775808' ||
        !Number.isSafeInteger(head.seqno) || head.seqno < 1 || head.seqno > 0xffffffff ||
        (seqno !== undefined && seqno !== head.seqno) || !Number.isSafeInteger(head.utime) || head.utime <= 0 ||
        ![head.rootHashHex, head.fileHashHex].every(hash => /^[a-f0-9]{64}$/.test(hash) && !/^0+$/.test(hash)))
        throw new ChainReadError('upstream_unavailable');
      signal.throwIfAborted();
      const result = await read(head, signal);
      signal.throwIfAborted();
      if (seqno === undefined) {
        try { assertFreshHeadTime(head.utime); } catch (cause) { throw new ChainReadError('upstream_unavailable', { cause }); }
      }
      return { head, result };
    });
  }

  async getAccountAnchor(address: string, options: ServiceReadOptions & { at?: ChainHead } = {}) {
    address = normalizeAddress(address);
    return withReadDeadline(options, 5_000, async signal => {
      const head = options.at ?? await this.source.head({ signal });
      const state = await this.source.getAccountState(address, { at: head, signal });
      signal.throwIfAborted();
      const anchor = state.anchor;
      const validBlock = (block: ChainHead | NonNullable<typeof anchor>['shardBlock']) =>
        Number.isSafeInteger(block.seqno) && block.seqno >= 0 && Number.isSafeInteger(block.workchain) &&
        /^-?\d+$/.test(block.shard) && [block.rootHashHex, block.fileHashHex].every(hash => /^[a-f0-9]{64}$/i.test(hash) && !/^0+$/.test(hash));
      if (!anchor || !validBlock(head) || !validBlock(anchor.shardBlock) ||
        !Number.isSafeInteger(head.utime) || head.utime <= 0 || !Number.isSafeInteger(anchor.genUtime) || anchor.genUtime <= 0)
        throw new ChainReadError('upstream_unavailable');
      const sourceHead = state.sourceMasterchain;
      if (options.at && (anchor.genUtime > head.utime || !sourceHead ||
        (['workchain', 'shard', 'seqno', 'rootHashHex', 'fileHashHex', 'utime'] as const).some(key => sourceHead[key] !== head[key])))
        throw new ChainReadError('upstream_unavailable');
      return { state, head, anchor };
    });
  }

  async getState(address: string, options: ServiceReadOptions = {}) {
    address = normalizeAddress(address);
    const { state, head, anchor } = await this.getAccountAnchor(address, options);
    return { address, last_tx_lt: state.lastTxLt, last_tx_hash: state.lastTxHash,
      last_seen_utime: this.store.get(address)?.txs[0]?.utime ?? null,
      last_confirmed_seqno: head.seqno, account_state: state.accountState ?? null,
      code_boc: state.codeBoc ?? null, data_boc: state.dataBoc ?? null,
      balance_raw: state.balance, network: this.network,
      shard_block: anchor.shardBlock, shard_utime: anchor.genUtime };
  }

  /** `at`: the masterchain block of the client's own earlier current read, for the rest of a read that one request
   * cannot hold. It is served only at that exact block, while the source proves it current; otherwise refused. */
  async readFresh(calls: FreshReadCall[], options: ServiceReadOptions & { at?: TonBlockIdExt } = {}) {
    const startedAt = Date.now(), pin = options.at;
    if (this.source.network !== this.network
      || calls.some(call => call.kind === 'getter' && isRetiredPerpsGetter(call.method))) throw new FreshReadUnavailableError();
    // Capture the complete tuple before handing it to a source. This path never
    // enters MemoryStore or any ordinary read's pending/completed cache.
    const captured = calls.map(call => call.kind === 'account' ? { ...call } :
      { ...call, args: parseTuple(serializeTuple(call.args)) });
    // A user's current read runs on its own lite lane: indexing load or failures cannot leave it without a peer.
    const read = await withReadDeadline(options, 18_000, signal => this.source.read(captured, { signal, lane: 'fresh', ...(pin ? { pin } : {}) }));
    if (pin && (['workchain', 'shard', 'seqno', 'rootHashHex', 'fileHashHex'] as const).some(key => read.head[key] !== pin[key])) throw new FreshReadUnavailableError();
    const batch = { network: this.source.network, readContext: { source: 'proven' as const, head: read.head, queriedAt: startedAt }, results: read.results };
    assertFreshReadBatch(batch, captured, this.network, startedAt);
    return { network: batch.network, readContext: batch.readContext, results: batch.results.map((result, index) => {
      if (result.kind === 'getter') return { kind: result.kind, address: result.address,
        stack: result.stack.map(tupleItemToToncenterStackEntry), exit_code: result.exitCode, gas_used: null };
      const state = result.state, call = captured[index];
      const hashOnly = call.kind === 'account' && call.code === 'hash';
      // The source hashes the code root of the same proven state it serialized into codeBoc. Without that
      // hash, or with one that does not match the presence of code, the read is refused, never recomputed.
      const codeHash = state.codeHash;
      if (hashOnly && (state.codeBoc ? typeof codeHash !== 'string' || !/^[0-9a-f]{64}$/.test(codeHash) : codeHash !== null))
        throw new FreshReadUnavailableError();
      if (hashOnly) return { kind: result.kind, address: result.address, balance_raw: state.balance,
        account_state: state.accountState, code_hash: codeHash ?? null, data_boc: state.dataBoc ?? null,
        last_tx_lt: state.lastTxLt ?? null, last_tx_hash: state.lastTxHash ?? null,
        shard_block: state.anchor?.shardBlock ?? null, shard_utime: state.anchor?.genUtime ?? null };
      return { kind: result.kind, address: result.address, balance_raw: state.balance,
        account_state: state.accountState, code_boc: state.codeBoc ?? null, data_boc: state.dataBoc ?? null,
        last_tx_lt: state.lastTxLt ?? null, last_tx_hash: state.lastTxHash ?? null,
        shard_block: state.anchor?.shardBlock ?? null, shard_utime: state.anchor?.genUtime ?? null };
    }) };
  }

  async runGetMethod(
    address: string,
    method: string,
    args: TupleItem[] = [], options: ServiceReadOptions & { at?: ChainHead } = {}
  ): Promise<ToncenterRunResult> {
    if (isRetiredPerpsGetter(method)) throw new Error('Retired Perps getter is unsupported.');
    const result = await this.runGetMethodSource(normalizeAddress(address), method, args, options);
    return {
      stack: result.stack.map(tupleItemToToncenterStackEntry),
      exit_code: result.exitCode,
      gas_used: null
    };
  }

  private async runGetMethodSource(address: string, method: string, args: TupleItem[] = [], options: ServiceReadOptions & { at?: ChainHead } = {}) {
    const encoded = serializeTuple(args);
    const key = JSON.stringify(['getter', address, method, encoded.toBoc({idx: false, crc32: false}).toString('base64')]);
    const result = await this.snapshotReader.read({ key, at: options.at, deadlineMs: 5_000, signal: options.signal,
      load: ({head, signal}) => this.source.runGetMethod(address, method, parseTuple(encoded), {at: head, signal}) });
    return { exitCode: result.exitCode, stack: result.stack };
  }

  async getTransactionEvidence(address: string, limit: number, lt?: string, hash?: string, options: ServiceReadOptions = {}) {
    if (Boolean(lt) !== Boolean(hash)) throw new Error('Transaction evidence requires both cursor fields.');
    const page = await withReadDeadline(options, this.config.initialHistoryTimeoutMs, signal =>
      readOriginalTransactionEvidence(this.source, address, limit, lt && hash ? {lt, hash} : undefined, {signal}));
    return page.map(originalTransactionToToncenter);
  }

  /** `client` is the visitor the history is read for. Its budgets bound what the request may cost;
   * only the service's own reads leave it out. */
  async getTransactions(address: string, page: number, options: ServiceReadOptions = {}, client: string = SHARED_CLIENT) {
    return this.readAccountHistory(address, options, client, account => this.getHistoryPage(account, page, undefined, client));
  }

  async getTransactionsByCursor(address: string, lt: string, hash: string, options: ServiceReadOptions = {}, client: string = SHARED_CLIENT) {
    return this.readAccountHistory(address, options, client, account => this.getHistoryPage(account, 1, { lt, hash }, client));
  }

  private getHistoryPage(address: string, page: number, cursor: PageCursor | undefined, client: string) {
    const signature = this.getTxHistorySignature(this.store.get(address));
    const cacheKey = cursor ? `${address}:cursor:${cursor.lt}:${cursor.hash}` : `${address}:page:${page}`;
    if (this.config.responseCacheEnabled && signature) {
      const cachedValue = this.getCached(this.txCache, cacheKey, signature);
      if (cachedValue) return cachedValue;
    }

    const result = cursor ? this.store.getPageByCursor(address, cursor) : this.store.getPage(address, page);
    this.metrics?.recordTxCache(Boolean(result));
    if (!result) {
      return {
        page,
        page_size: this.config.pageSize,
        total_txs: 0,
        total_pages: null,
        total_pages_min: 0,
        history_complete: false,
        txs: [],
        network: this.network,
      };
    }

    if (!cursor && !result.historyComplete && this.enqueueBackfill) {
      const maxPages = Math.min(
        this.config.backfillMaxPagesPerAddress,
        this.store.maxPagesPerAddress
      );
      const backfillCapped = result.totalTxs >= this.config.pageSize * maxPages;
      if (!backfillCapped && page >= result.totalPagesMin) {
        this.enqueueBackfill(address, client);
      }
    }

    const txs = result.txs.map(this.toApiTx);

    const response = {
      page: result.page,
      page_size: result.pageSize,
      total_txs: result.totalTxs,
      total_pages: result.totalPages,
      total_pages_min: result.totalPagesMin,
      history_complete: result.historyComplete,
      txs,
      network: this.network,
    };
    this.setCached(this.txCache, cacheKey, response, signature, this.config.txCacheTtlMs);
    return response;
  }

  async getMarketCandles(
    marketKey: string,
    marketAddress: string,
    options: {
      assetDecimals?: number;
      quoteDecimals?: number;
      interval?: MarketCandleInterval;
      fromUtime?: number;
      toUtime?: number;
      limit?: number;
    }, readOptions: ServiceReadOptions = {}, client: string = SHARED_CLIENT
  ): Promise<MarketCandlesResponse> {
    marketAddress = normalizeAddress(marketAddress);
    const syncedAt = Math.trunc(Date.now() / 1000);
    const interval = options.interval ?? '1m';
    const intervalSeconds = MARKET_CANDLE_INTERVAL_SECONDS[interval];
    if (!intervalSeconds) {
      throw new Error('unsupported candle interval');
    }
    const fromUtime =
      typeof options.fromUtime === 'number' && Number.isFinite(options.fromUtime)
        ? Math.max(1, Math.trunc(options.fromUtime))
        : null;
    const toUtime =
      typeof options.toUtime === 'number' && Number.isFinite(options.toUtime)
        ? Math.max(1, Math.trunc(options.toUtime))
        : null;
    if (fromUtime !== null && toUtime !== null && fromUtime > toUtime) {
      throw new Error('fromUtime must be less than or equal to toUtime');
    }
    const limit =
      typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(1_000, Math.trunc(options.limit)))
        : 320;
    const assetDecimals =
      typeof options.assetDecimals === 'number' && Number.isFinite(options.assetDecimals)
        ? Math.max(0, Math.min(30, Math.trunc(options.assetDecimals)))
        : 9;
    const quoteDecimals =
      typeof options.quoteDecimals === 'number' && Number.isFinite(options.quoteDecimals)
        ? Math.max(0, Math.min(30, Math.trunc(options.quoteDecimals)))
        : 9;

    const entry = await this.readAccountHistory(marketAddress, readOptions, client, account => this.store.get(account));
    if (!entry) {
      return {
        market_key: marketKey,
        market_address: marketAddress,
        interval,
        from_utime: fromUtime,
        to_utime: toUtime,
        candle_count: 0,
        history_complete: false,
        synced_at: syncedAt,
        network: this.network,
        candles: [],
      };
    }

    const trades: Array<{
      utime: number;
      lt: bigint;
      txId: string;
      price: number;
      base: number;
      quote: number;
    }> = [];
    // Every candle market is a DLMM pool quoted in T3 (side 0). Trades are the
    // pool's own executed swaps, so a hop of a route prints at its own pool.
    for (const tx of entry.txs) {
      const trade = readDlmmPoolTrade(marketAddress, tx);
      if (!trade) continue;
      if (fromUtime !== null && tx.utime < fromUtime) continue;
      if (toUtime !== null && tx.utime > toUtime) continue;
      const [baseRaw, quoteRaw] = trade.inSide === 0
        ? [trade.amountOutRaw, trade.amountInRaw]
        : [trade.amountInRaw, trade.amountOutRaw];
      const base = rawAmountToNumber(baseRaw, assetDecimals);
      const quote = rawAmountToNumber(quoteRaw, quoteDecimals);
      if (base === null || quote === null) continue;
      const price = quote / base;
      if (!Number.isFinite(price) || price <= 0) continue;
      trades.push({ utime: tx.utime, lt: BigInt(tx.lt), txId: tx.ui.txId, price, base, quote });
    }

    trades.sort((left, right) => {
      if (left.utime !== right.utime) return left.utime - right.utime;
      if (left.lt !== right.lt) return left.lt < right.lt ? -1 : 1;
      return left.txId.localeCompare(right.txId);
    });

    const byBucket = new Map<number, MarketCandle>();
    for (const trade of trades) {
      const ts = Math.floor(trade.utime / intervalSeconds) * intervalSeconds;
      const candle = byBucket.get(ts);
      if (!candle) {
        byBucket.set(ts, {
          ts,
          open: trade.price,
          high: trade.price,
          low: trade.price,
          close: trade.price,
          volumeBase: trade.base,
          volumeQuote: trade.quote,
          tradeCount: 1,
          sourceTxIds: [trade.txId],
        });
        continue;
      }
      candle.high = Math.max(candle.high, trade.price);
      candle.low = Math.min(candle.low, trade.price);
      candle.close = trade.price;
      candle.volumeBase += trade.base;
      candle.volumeQuote += trade.quote;
      candle.tradeCount += 1;
      if (!candle.sourceTxIds.includes(trade.txId)) {
        candle.sourceTxIds.push(trade.txId);
      }
    }

    const candles = [...byBucket.values()]
      .sort((left, right) => left.ts - right.ts)
      .slice(-limit);
    return {
      market_key: marketKey,
      market_address: marketAddress,
      interval,
      from_utime: fromUtime,
      to_utime: toUtime,
      candle_count: candles.length,
      history_complete: entry.stats.historyComplete,
      synced_at: syncedAt,
      network: this.network,
      candles,
    };
  }

  async refreshAccountState(
    address: string,
    options: ServiceReadOptions = {},
    expectedWorkflowGeneration?: number
  ) {
    address = normalizeAddress(address);
    await this.store.withAddressLock(
      address,
      () => this.refreshAccountStateUnlocked(address, options),
      expectedWorkflowGeneration
    );
  }

  /** Caller must already hold MemoryStore's lock for this normalized address. */
  async refreshAccountStateWithinAddressLock(
    address: string,
    options: ServiceReadOptions = {}
  ) {
    address = normalizeAddress(address);
    await this.refreshAccountStateUnlocked(address, options);
  }

  private async refreshAccountStateUnlocked(address: string, options: ServiceReadOptions = {}) {
    const state = await withReadDeadline(options, 5_000, signal => this.source.getAccountState(address, {signal}));
    options.signal?.throwIfAborted();
    const accountState: AccountState = {
      address,
      balance: state.balance,
      lastTxLt: state.lastTxLt,
      lastTxHash: state.lastTxHash,
      accountState: state.accountState ?? null,
      codeBoc: state.codeBoc ?? null,
      dataBoc: state.dataBoc ?? null,
      updatedAt: Date.now(),
    };
    this.storeAccountState(address, accountState);
    return accountState;
  }

  /** Caller must hold MemoryStore's lock for this normalized address. */
  private storeAccountState(address: string, accountState: AccountState) {
    this.store.setBalance(address, accountState);
    const retainedHead = this.store.get(address)?.txs[0];
    if (!retainedHead && hasEmptyAccountHistory(accountState)) {
      this.store.markHistoryComplete(address);
      return;
    }
    if (!retainedHead || retainedHead.lt !== accountState.lastTxLt || retainedHead.hash !== accountState.lastTxHash) {
      this.store.markHistoryIncomplete(address);
    }
  }

  async ensureInitialTransactions(address: string, options: ServiceReadOptions = {}, client: string = SHARED_CLIENT) {
    await this.readAccountHistory(address, options, client, () => undefined);
  }

  private readAccountHistory<T>(address: string, options: ServiceReadOptions, client: string, read: (account: string) => T) {
    address = normalizeAddress(address);
    return withReadDeadline(options, this.config.initialHistoryTimeoutMs, signal =>
      this.store.withAddressLock(address, async () => {
        signal.throwIfAborted();
        const retained = this.store.get(address);
        // A history is current while the follower re-reads it. One that is retained but no longer
        // followed, or that the head budget passed over, is brought up to date by the request itself.
        const behind = Boolean(this.catchUp && retained?.balance && retained.txs.length > 0
          && this.previousHeadAt !== undefined && retained.balance.updatedAt < this.previousHeadAt);
        // Reading the chain for an address is what a visitor can make the service do: it is budgeted
        // per client and for all clients before anything is retained, followed or read.
        if (behind || !retained?.balance || retained.txs.length === 0) this.store.interest.spend(client);
        this.store.touch(address, client);
        await this.ensureInitialTransactionsUnlocked(address, { signal }, client);
        if (behind && this.store.get(address)?.balance === retained!.balance) {
          await this.catchUp!(address, signal);
          const current = this.store.get(address);
          if (current && !current.stats.historyComplete
            && current.stats.txCount < this.config.pageSize * Math.min(this.config.backfillMaxPagesPerAddress, this.store.maxPagesPerAddress))
            this.enqueueBackfill?.(address, client);
        }
        // Releasing the lock may immediately evict this account under capacity pressure.
        return read(address);
      })
    );
  }

  private async ensureInitialTransactionsUnlocked(address: string, options: ServiceReadOptions, client: string) {
    options.signal?.throwIfAborted();
    const entry = this.store.get(address);
    let replaceRetainedHistory = false;
    const maxPages = Math.min(
      this.config.backfillMaxPagesPerAddress,
      this.store.maxPagesPerAddress
    );
    const maxTransactions = this.config.pageSize * maxPages;
    if (entry && entry.txs.length > 0) {
      const newest = entry.txs[0];
      const oldest = entry.txs[entry.txs.length - 1];
      const retainedSegmentIsLinked = Boolean(
        newest &&
        oldest &&
        transactionPageIsLinkedInclusiveSegment(entry.txs, newest, oldest)
      );
      const retainedCompleteHistoryIsValid = Boolean(
        retainedSegmentIsLinked &&
        newest &&
        entry.balance?.lastTxLt === newest.lt &&
        entry.balance?.lastTxHash === newest.hash &&
        transactionPageReachesHistoryStart(entry.txs, newest)
      );
      const hasBalanceHeadLt = Boolean(entry.balance?.lastTxLt);
      const hasBalanceHeadHash = Boolean(entry.balance?.lastTxHash);
      const retainedHistoryContradictsBalance = Boolean(
        entry.balance &&
        (
          hasBalanceHeadLt !== hasBalanceHeadHash ||
          (!hasBalanceHeadLt && !hasBalanceHeadHash) ||
          (hasBalanceHeadLt &&
            hasBalanceHeadHash &&
            (entry.balance.lastTxLt !== newest?.lt || entry.balance.lastTxHash !== newest?.hash))
        )
      );
      if (entry.stats.historyComplete && !retainedCompleteHistoryIsValid) {
        this.store.markHistoryIncomplete(address);
      }
      if (!retainedSegmentIsLinked || retainedHistoryContradictsBalance) {
        // Legacy or malformed snapshots cannot be extended safely because the
        // retained transactions no longer prove one predecessor chain or its
        // head is contradicted by the last observed account state. Keep the
        // old incomplete suffix available until a replacement source page has
        // been fetched, linked, and anchored to a fresh account head.
        replaceRetainedHistory = true;
        this.store.markHistoryIncomplete(address);
        this.store.setLastBackfillLt(address, undefined);
      } else {
        if (
          !entry.stats.historyComplete &&
          entry.stats.txCount < maxTransactions &&
          this.enqueueBackfill
        ) {
          this.enqueueBackfill(address, client);
        }
        return;
      }
    }

    const limit = Math.min(
      this.config.pageSize * this.config.backfillPageBatch,
      maxTransactions
    );
    let head = await withReadDeadline(options, this.config.initialHistoryTimeoutMs, signal =>
      this.source.getAccountState(address, { signal }));
    let raw: RawTransaction[] = [];
    let initialResponseTruncated = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      options.signal?.throwIfAborted();
      const { lastTxLt, lastTxHash } = head;
      let received: RawTransaction[] = [];
      if (!hasEmptyAccountHistory(head)) {
        if (!lastTxLt || lastTxLt === '0' || !lastTxHash) throw new ChainReadError('upstream_unavailable');
        received = await withReadDeadline(options, this.config.initialHistoryTimeoutMs, signal =>
          this.source.getTransactions(address, limit, lastTxLt, lastTxHash, { signal }));
      }
      options.signal?.throwIfAborted();
      const observed = await this.refreshAccountStateUnlocked(address, options);
      if (hasEmptyAccountHistory(observed)) {
        if (replaceRetainedHistory) this.store.replaceTransactions(address, []);
        this.store.setLastBackfillLt(address, undefined);
        this.store.markHistoryComplete(address);
        return;
      }
      // Retry from the newly observed cursor once, within the original request deadline.
      const changed = lastTxLt !== observed.lastTxLt || lastTxHash !== observed.lastTxHash;
      const hasObservedCursor = Boolean(observed.lastTxLt && observed.lastTxLt !== '0' && observed.lastTxHash);
      if (changed && attempt === 0 && hasObservedCursor) {
        head = observed;
        continue;
      }

      raw = received.slice(0, limit);
      initialResponseTruncated = received.length > limit;
      const oldest = raw[raw.length - 1];
      if (changed || !lastTxLt || !lastTxHash || !oldest ||
          !transactionPageIsLinkedInclusiveSegment(raw, { lt: lastTxLt, hash: lastTxHash }, oldest)) {
        this.store.setLastBackfillLt(address, undefined);
        this.store.markHistoryIncomplete(address);
        if (hasObservedCursor) this.enqueueBackfill?.(address, client);
        return;
      }
      break;
    }
    const reachesHistoryStart = transactionPageReachesHistoryStart(raw);

    this.poolTracker?.observeTransactions(raw);
    const indexed = raw.map((tx) => classifyTransaction(address, tx, this.opcodes));
    if (replaceRetainedHistory) {
      this.store.replaceTransactions(address, indexed);
    } else {
      this.store.addTransactions(address, indexed);
    }

    const updated = this.store.get(address);
    if (!updated) return;
    const oldest = updated.txs[updated.txs.length - 1];
    this.store.setLastBackfillLt(address, oldest?.lt);
    if (
      !initialResponseTruncated &&
      reachesHistoryStart &&
      retainedExactInitialTransactionPage(raw, updated.txs)
    ) {
      const confirmed = this.store.get(address);
      const newest = confirmed?.txs[0];
      if (
        confirmed &&
        newest &&
        confirmed.balance?.lastTxLt === newest.lt &&
        confirmed.balance?.lastTxHash === newest.hash &&
        transactionPageReachesHistoryStart(confirmed.txs, {
          lt: newest.lt,
          hash: newest.hash
        }) &&
        retainedExactInitialTransactionPage(raw, confirmed.txs)
      ) {
        this.store.markHistoryComplete(address);
        return;
      }
    }
    // Lite servers may return a proof-size-capped short page even when older
    // transactions exist. Without an intact predecessor chain through the
    // canonical history-start marker, the page remains incomplete.
    this.store.markHistoryIncomplete(address);
    if (updated.stats.txCount < maxTransactions && this.enqueueBackfill) {
      this.enqueueBackfill(address, client);
    }
  }

  async updateWithNewTransactions(address: string, rawTxs: IndexedTx[]) {
    address = normalizeAddress(address);
    if (rawTxs.length === 0) return;
    await this.store.withAddressLock(address, () => {
      this.store.addTransactions(address, rawTxs);
    });
  }

  classify(address: string, raw: any[]): IndexedTx[] {
    address = normalizeAddress(address);
    return raw.map((tx) => classifyTransaction(address, tx, this.opcodes));
  }

  private toApiTx(tx: IndexedTx): UiTx & {
    kind: string;
    actions: any[];
    lt: string;
    hash: string;
    prevTransactionLt?: string;
    prevTransactionHash?: string;
    totalFeesRaw?: string;
    inMessage?: IndexedTx['inMessage'];
    outMessages?: IndexedTx['outMessages'];
  } {
    return {
      ...tx.ui,
      kind: tx.kind,
      actions: tx.actions,
      lt: tx.lt,
      hash: tx.hash,
      prevTransactionLt: tx.prevTransactionLt,
      prevTransactionHash: tx.prevTransactionHash,
      totalFeesRaw: tx.totalFeesRaw,
      inMessage: tx.inMessage,
      outMessages: tx.outMessages,
    };
  }
}

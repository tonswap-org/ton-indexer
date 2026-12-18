import { Config } from '../config';
import { MemoryStore } from '../store/memoryStore';
import { SHARED_CLIENT } from '../store/watchInterest';
import {
  RawTransaction,
  ChainSource,
  type AccountStateResponse,
  type TransactionCursor,
  transactionPredecessorCursor,
  transactionPageIsLinkedInclusiveSegment,
  transactionPageReachesHistoryStart
} from '../data/dataSource';
import { classifyTransaction } from '../utils/txClassifier';
import { OpcodeSets } from '../utils/opcodes';
import { Logger } from '../utils/logger';
import { MetricsCollector } from '../metricsCollector';
import { PoolTracker } from '../poolTracker';

const transactionIdentity = (transaction: { lt: string; hash: string }) =>
  `${transaction.lt}:${transaction.hash}`;

const retainedExactInclusiveBackfillPage = (
  raw: readonly RawTransaction[],
  before: readonly { lt: string; hash: string }[],
  after: readonly { lt: string; hash: string }[]
) => {
  if (raw.length === 0) return false;
  const rawIdentities = raw.map(transactionIdentity);
  const rawIdentitySet = new Set(rawIdentities);
  const beforeIdentities = new Set(before.map(transactionIdentity));
  const afterIdentities = new Set(after.map(transactionIdentity));
  if (
    rawIdentitySet.size !== raw.length ||
    beforeIdentities.size !== before.length ||
    afterIdentities.size !== after.length ||
    (before.length > 0 && !beforeIdentities.has(rawIdentities[0])) ||
    rawIdentities.slice(before.length > 0 ? 1 : 0).some((identity) => beforeIdentities.has(identity)) ||
    after.length !== before.length + raw.length - (before.length > 0 ? 1 : 0)
  ) {
    return false;
  }
  return rawIdentities.every((identity) => afterIdentities.has(identity));
};

/** Older history is read in the background, for whoever asked for the address. The work is bounded:
 * BACKFILL_CONCURRENCY addresses at a time of which one client has at most one, and a queue of
 * BACKFILL_QUEUE_MAX addresses of which one client holds at most BACKFILL_QUEUE_PER_CLIENT. Clients are
 * served in turn. A full queue never refuses the newest request: a client over its own share gives up
 * its oldest queued address, and a full queue gives up the oldest address of the client holding the
 * most. A dropped address is queued again by the next request for it. */
export class BackfillWorker {
  private config: Config;
  private store: MemoryStore;
  private source: ChainSource;
  private opcodes: OpcodeSets;
  private logger: Logger;
  private metrics?: MetricsCollector;
  private poolTracker?: PoolTracker;
  private timer?: NodeJS.Timeout;
  private controller = new AbortController();
  /** client -> its queued addresses, oldest first. Clients are in the order they are next served. */
  private readonly queues = new Map<string, string[]>();
  /** queued address -> the client it is queued for. */
  private readonly queued = new Map<string, string>();
  private readonly inFlight = new Map<string, string>();
  private dropped = 0;

  constructor(
    config: Config,
    store: MemoryStore,
    source: ChainSource,
    opcodes: OpcodeSets,
    logger: Logger,
    metrics?: MetricsCollector,
    poolTracker?: PoolTracker
  ) {
    this.config = config;
    this.store = store;
    this.source = source;
    this.opcodes = opcodes;
    this.logger = logger;
    this.metrics = metrics;
    this.poolTracker = poolTracker;
  }

  enqueue(address: string, client: string = SHARED_CLIENT) {
    if (this.queued.has(address) || this.inFlight.has(address)) return;
    let own = this.queues.get(client);
    if (client !== SHARED_CLIENT && own && own.length >= this.config.backfillQueuePerClient) this.drop(client);
    else if (this.queued.size >= this.config.backfillQueueMax) {
      let largest = client, size = own?.length ?? 0;
      // Among equally long queues the asking client gives way first, then whoever is served last.
      for (const [other, addresses] of this.queues)
        if (addresses.length > size || (addresses.length === size && largest !== client)) { largest = other; size = addresses.length; }
      if (!size) { this.dropped++; return; }
      this.drop(largest);
    }
    own = this.queues.get(client);
    if (!own) { own = []; this.queues.set(client, own); }
    own.push(address);
    this.queued.set(address, client);
  }

  private drop(client: string) {
    const own = this.queues.get(client)!;
    this.queued.delete(own.shift()!);
    if (!own.length) this.queues.delete(client);
    this.dropped++;
  }

  /** The next address of the first client in turn that has nothing running; that client then goes last. */
  private next(): [string, string] | undefined {
    const running = new Set(this.inFlight.values());
    for (const [client, own] of this.queues) {
      if (client !== SHARED_CLIENT && running.has(client)) continue;
      const address = own.shift()!;
      this.queued.delete(address);
      this.queues.delete(client);
      if (own.length) this.queues.set(client, own);
      return [address, client];
    }
    return undefined;
  }

  start() {
    if (this.timer) return;
    if (this.controller.signal.aborted) this.controller = new AbortController();
    this.timer = setInterval(() => this.tick(), this.config.watchlistRefreshMs);
  }

  stop() {
    this.controller.abort();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  getStats() {
    return {
      pending: this.queued.size,
      inflight: this.inFlight.size,
      dropped: this.dropped,
    };
  }

  private async tick() {
    const { signal } = this.controller;
    if (signal.aborted) return;
    const limit = this.config.backfillConcurrency;

    while (this.inFlight.size < limit) {
      const job = this.next();
      if (!job) break;
      this.inFlight.set(job[0], job[1]);
      void this.runQueuedAddress(job[0], job[1], signal);
    }
  }

  private async runQueuedAddress(address: string, client: string, signal: AbortSignal) {
    let resume = false;
    try {
      resume = await this.processAddress(address, signal) === true;
    } catch (error) {
      if (!signal.aborted) this.logger.error('backfill failed', { address, error: (error as Error).message });
    } finally {
      this.inFlight.delete(address);
      const entry = this.store.get(address);
      if ((resume || signal.aborted) && entry && !entry.stats.historyComplete) this.enqueue(address, client);
    }
  }

  private async processAddress(address: string, signal = this.controller.signal) {
    return this.store.withAddressLock(address, () => this.processAddressLocked(address, signal));
  }

  private async processAddressLocked(address: string, signal: AbortSignal) {
    signal.throwIfAborted();
    let entry = this.store.get(address);
    if (!entry) return;
    if (entry.stats.historyComplete) return;

    const startingCount = entry.stats.txCount;
    const limit = this.config.pageSize * this.config.backfillPageBatch;
    const maxPages = Math.min(
      this.config.backfillMaxPagesPerAddress,
      this.store.maxPagesPerAddress
    );
    const maxTransactions = this.config.pageSize * maxPages;
    let maxRequests = Math.max(1, maxPages);
    let continuation: { anchor: RawTransaction; cursor: TransactionCursor } | undefined;
    const pendingPoolTransactions: RawTransaction[] = [];
    const pendingPoolTransactionKeys = new Set<string>();

    for (let requestIndex = 0; requestIndex < maxRequests; requestIndex += 1) {
      entry = this.store.get(address);
      if (!entry || entry.stats.historyComplete) return;
      if (entry.stats.txCount >= maxTransactions) {
        this.store.markHistoryIncomplete(address);
        return;
      }

      const oldest = entry.txs[entry.txs.length - 1];
      const cursor = continuation?.cursor ?? oldest ?? (
        entry.balance?.lastTxLt && entry.balance.lastTxHash
          ? { lt: entry.balance.lastTxLt, hash: entry.balance.lastTxHash }
          : undefined
      );
      if (!cursor || cursor.lt === '0') return;
      const remainingCapacity = maxTransactions - entry.stats.txCount;
      const requestLimit = Math.max(
        1,
        Math.min(limit, remainingCapacity + (oldest && !continuation ? 1 : 0))
      );
      const receivedRawTxs = await this.source.getTransactions(
        address,
        requestLimit,
        cursor.lt,
        cursor.hash, { signal }
      );
      signal.throwIfAborted();
      this.metrics?.recordBackfillBatch(receivedRawTxs.length);
      const responseTruncated = receivedRawTxs.length > requestLimit;
      const page = receivedRawTxs.slice(0, requestLimit);
      const anchor = continuation?.anchor ?? cursor;
      if (page.length === 0) {
        this.store.setLastBackfillLt(address, anchor.lt);
        this.store.markHistoryIncomplete(address);
        this.logger.warn('backfill returned empty inclusive page without history-start proof', {
          address,
          cursorLt: cursor.lt
        });
        return;
      }

      // Keep the overlap for link and retention checks, without requesting it from the source twice.
      const rawTxs = continuation ? [continuation.anchor, ...page] : page;
      const rawOldest = rawTxs[rawTxs.length - 1];
      if (
        !rawOldest ||
        !transactionPageIsLinkedInclusiveSegment(rawTxs, anchor, rawOldest)
      ) {
        this.store.setLastBackfillLt(address, anchor.lt);
        this.store.markHistoryIncomplete(address);
        this.logger.warn('backfill rejected an unlinked inclusive transaction page', {
          address,
          cursorLt: cursor.lt
        });
        return;
      }

      const reachesHistoryStart = transactionPageReachesHistoryStart(rawTxs, anchor);
      const beforeTransactions = entry.txs.map((transaction) => ({
        lt: transaction.lt,
        hash: transaction.hash,
      }));
      const beforeCount = entry.stats.txCount;
      for (const transaction of page) {
        const identity = transactionIdentity(transaction);
        if (pendingPoolTransactionKeys.has(identity)) continue;
        pendingPoolTransactionKeys.add(identity);
        pendingPoolTransactions.push(transaction);
      }
      // Keep the final page retryable if its account-head check fails or is cancelled.
      let accountState: AccountStateResponse | undefined;
      if (!responseTruncated && reachesHistoryStart) {
        const previousBalance = entry.balance;
        accountState = await this.source.getAccountState(address, { signal });
        signal.throwIfAborted();
        if (entry.balance !== previousBalance) {
          this.store.markHistoryIncomplete(address);
          return;
        }
      }
      const indexed = page.map((tx) => classifyTransaction(address, tx, this.opcodes));
      this.store.addTransactions(address, indexed);

      const updated = this.store.get(address);
      if (!updated) return;
      const newOldest = updated.txs[updated.txs.length - 1];
      this.store.setLastBackfillLt(address, newOldest?.lt);
      if (
        accountState &&
        retainedExactInclusiveBackfillPage(rawTxs, beforeTransactions, updated.txs)
      ) {
        this.store.setBalance(address, {
          address,
          balance: accountState.balance,
          lastTxLt: accountState.lastTxLt,
          lastTxHash: accountState.lastTxHash,
          accountState: accountState.accountState ?? null,
          codeBoc: accountState.codeBoc ?? null,
          dataBoc: accountState.dataBoc ?? null,
          updatedAt: Date.now(),
        });
        const finalEntry = this.store.get(address);
        const newest = finalEntry?.txs[0];
        const retainedHistoryIsLinked = Boolean(
          finalEntry &&
          newest &&
          transactionPageReachesHistoryStart(finalEntry.txs, {
            lt: newest.lt,
            hash: newest.hash
          })
        );
        if (
          finalEntry &&
          newest &&
          accountState.lastTxLt === newest.lt &&
          accountState.lastTxHash === newest.hash &&
          finalEntry.balance?.lastTxLt === newest.lt &&
          finalEntry.balance?.lastTxHash === newest.hash &&
          retainedHistoryIsLinked &&
          retainedExactInclusiveBackfillPage(rawTxs, beforeTransactions, finalEntry.txs)
        ) {
          this.poolTracker?.observeTransactions(pendingPoolTransactions);
          this.store.markHistoryComplete(address);
          return;
        }
        this.store.markHistoryIncomplete(address);
        this.logger.warn('backfill reached history start but retained head does not match account state', {
          address,
          retainedHeadLt: newest?.lt,
          accountHeadLt: accountState.lastTxLt
        });
        return;
      }
      if (responseTruncated) {
        this.store.markHistoryIncomplete(address);
        this.logger.warn('backfill response exceeded remaining address capacity', {
          address,
          received: receivedRawTxs.length,
          retained: page.length,
          maxTransactions,
        });
        return;
      }
      const nextCursor = transactionPredecessorCursor(rawOldest);
      const rereadAnchor = !continuation && oldest && page.length === 1;
      if (!nextCursor || !newOldest || transactionIdentity(newOldest) !== transactionIdentity(rawOldest) ||
          (!rereadAnchor && updated.stats.txCount <= beforeCount)) {
        this.store.markHistoryIncomplete(address);
        this.logger.warn('backfill cursor stalled before history exhaustion', {
          address,
          cursorLt: cursor.lt
        });
        return;
      }
      // A singleton first page may only confirm the retained anchor. Allow that
      // one read in addition to the bounded pages which can add older transactions.
      if (rereadAnchor) maxRequests++;
      continuation = { anchor: rawOldest, cursor: nextCursor };
    }

    this.store.markHistoryIncomplete(address);
    // Short provider pages can exhaust this pass before filling the retained window.
    return entry.stats.txCount > startingCount && entry.stats.txCount < maxTransactions;
  }
}

import { Config } from '../config';
import { MemoryStore } from '../store/memoryStore';
import { hasEmptyAccountHistory } from '../data/accountState';
import {
  RawTransaction,
  ChainSource, ChainHead,
  transactionPredecessorCursor,
  transactionPageIsLinkedInclusiveSegment,
  transactionPageReachesHistoryStart
} from '../data/dataSource';
import { OpcodeSets } from '../utils/opcodes';
import { classifyTransaction } from '../utils/txClassifier';
import { errorDiagnostic, Logger } from '../utils/logger';
import { IndexerService } from '../indexerService';
import { PoolTracker } from '../poolTracker';
import type { HeadFeed } from '../runtime/headFeed';
import { answeredUnavailable } from '../data/boundedLiteEngine';

const transactionIdentity = (transaction: { lt: string; hash: string }) =>
  `${transaction.lt}:${transaction.hash}`;

/** How long an account head whose history no reachable liteserver holds (pruned blocks of a dormant
 * account) is left alone before asking again. A new transaction asks at once. */
export const UNAVAILABLE_HISTORY_RETRY_MS = 10 * 60_000;

const retainedExactTransactions = (
  expected: readonly { lt: string; hash: string }[],
  actual: readonly { lt: string; hash: string }[]
) => {
  if (expected.length === 0 || expected.length !== actual.length) return false;
  const expectedIdentities = expected.map(transactionIdentity);
  const actualIdentities = actual.map(transactionIdentity);
  if (
    new Set(expectedIdentities).size !== expectedIdentities.length ||
    new Set(actualIdentities).size !== actualIdentities.length
  ) {
    return false;
  }
  return expectedIdentities.every((identity, index) => identity === actualIdentities[index]);
};

export class BlockFollower {
  private config: Config;
  private store: MemoryStore;
  private source: ChainSource;
  private opcodes: OpcodeSets;
  private logger: Logger;
  private service: IndexerService;
  private poolTracker?: PoolTracker;
  private unsubscribe?: () => void;
  private controller = new AbortController();
  private pendingHead?: ChainHead;
  private lastSeqno?: number;
  private inFlight = false;
  /** Watched accounts whose current head history every reachable liteserver answered it no longer holds. */
  private readonly unavailableHistory = new Map<string, { head: string; retryAt: number }>();

  constructor(
    config: Config,
    store: MemoryStore,
    source: ChainSource,
    opcodes: OpcodeSets,
    logger: Logger,
    service: IndexerService,
    poolTracker?: PoolTracker,
    private readonly heads?: HeadFeed
  ) {
    this.config = config;
    this.store = store;
    this.source = source;
    this.opcodes = opcodes;
    this.logger = logger;
    this.service = service;
    this.poolTracker = poolTracker;
  }

  start() {
    if (this.unsubscribe) return;
    if (!this.heads) throw new Error('BlockFollower requires the shared HeadFeed.');
    if (this.controller.signal.aborted) this.controller = new AbortController();
    const { signal } = this.controller;
    this.unsubscribe = this.heads.subscribe(head => { void this.poll(head, signal); });
  }

  stop() {
    this.unsubscribe?.(); this.unsubscribe = undefined;
    this.pendingHead = undefined;
    this.lastSeqno = undefined;
    this.controller.abort();
  }

  private async poll(master: ChainHead, signal = this.controller.signal) {
    if (signal.aborted) return;
    if (this.inFlight) {
      if (!this.pendingHead || master.seqno > this.pendingHead.seqno) this.pendingHead = master;
      return;
    }
    this.inFlight = true;

    try {
      if (this.lastSeqno && master.seqno <= this.lastSeqno) return;
      this.lastSeqno = master.seqno;
      this.service.setMasterchainInfo(master);

      this.store.purgeStale();
      const workflowGeneration = this.store.getWorkflowGeneration();
      // Only histories somebody is looking at are re-read, and never more than one head's budget.
      const followed = this.store.followed();
      for (const address of this.unavailableHistory.keys()) {
        if (!this.store.get(address)) this.unavailableHistory.delete(address);
      }
      if (followed.length === 0) return;

      const batchSize = 10;
      for (let i = 0; i < followed.length; i += batchSize) {
        if (signal.aborted) return;
        const batch = followed.slice(i, i + batchSize);
        await Promise.all(
          batch.map((address) =>
            this.refreshAddress(address, master.seqno, workflowGeneration, signal).catch((error) => {
              if (signal.aborted) return;
              this.logger.warn('watchlist refresh failed', {
                address,
                error: errorDiagnostic(error),
              });
            })
          )
        );
      }

      if (!signal.aborted) this.store.purgeStale();
    } catch (error) {
      if (!signal.aborted) this.logger.error('block follower error', { error: errorDiagnostic(error) });
    } finally {
      this.inFlight = false;
      const next = this.pendingHead; this.pendingHead = undefined;
      if (next && !this.controller.signal.aborted) void this.poll(next);
    }
  }

  private async refreshAddress(
    address: string,
    seqno: number,
    workflowGeneration = this.store.getWorkflowGeneration(),
    signal = this.controller.signal
  ) {
    await this.store.withAddressLock(
      address,
      async () => {
        signal.throwIfAborted();
        if (!this.store.get(address)) return;
        await this.service.refreshAccountStateWithinAddressLock(address, { signal });
        signal.throwIfAborted();
        await this.refreshAddressLocked(address, seqno, signal);
      },
      workflowGeneration
    );
  }

  /** Brings one retained history up to the account's current head for the request that asked for it.
   * The caller holds the address lock. It reads the account and at most one batch of transactions in
   * at most BACKFILL_PAGE_BATCH reads, about what a first read of the address costs: a history that
   * fell further behind is replaced by its newest batch and extended again in the background. */
  async catchUpWithinAddressLock(address: string, signal: AbortSignal) {
    await this.service.refreshAccountStateWithinAddressLock(address, { signal });
    signal.throwIfAborted();
    await this.refreshAddressLocked(address, this.lastSeqno, signal,
      { transactions: this.config.pageSize * this.config.backfillPageBatch, requests: this.config.backfillPageBatch });
  }

  private async refreshAddressLocked(address: string, seqno: number | undefined, signal: AbortSignal,
    budget: { transactions: number; requests: number } = { transactions: Infinity, requests: Infinity }) {
    const stamp = () => { if (seqno !== undefined) this.store.setLastUpdateSeqno(address, seqno); };
    const previousEntry = this.store.get(address);
    const previousLatest = previousEntry?.txs[0];
    const previousTransactions = [...(previousEntry?.txs ?? [])];
    const entry = this.store.get(address);
    if (!entry?.balance) return;

    const headLt = entry.balance.lastTxLt;
    const headHash = entry.balance.lastTxHash;
    const hasHeadLt = typeof headLt === 'string' && headLt.length > 0;
    const hasHeadHash = typeof headHash === 'string' && headHash.length > 0;
    if (!hasHeadLt || !hasHeadHash || headLt === '0') {
      if (!previousLatest && hasEmptyAccountHistory(entry.balance)) {
        this.store.markHistoryComplete(address);
      } else {
        this.store.markHistoryIncomplete(address);
      }
      stamp();
      return;
    }

    if (
      previousLatest &&
      previousLatest.lt === headLt &&
      previousLatest.hash === headHash
    ) {
      if (
        transactionPageReachesHistoryStart(previousTransactions, {
          lt: headLt,
          hash: headHash
        })
      ) {
        this.store.markHistoryComplete(address);
      } else {
        this.store.markHistoryIncomplete(address);
      }
      stamp();
      return;
    }

    // Once a fresh account head differs from the retained head, the cached
    // history is incomplete until continuity and exact retention are proven.
    this.store.markHistoryIncomplete(address);

    // Every reachable liteserver already answered that it no longer holds this head's history. Asking
    // again on every poll cannot change that answer; it only loads the pool. Ask after the account
    // changes or the retry window passes.
    const headIdentity = `${headLt}:${headHash}`;
    const unavailable = this.unavailableHistory.get(address);
    if (unavailable?.head === headIdentity && unavailable.retryAt > Date.now()) {
      stamp();
      return;
    }
    this.unavailableHistory.delete(address);

    const batchSize = Math.max(1, this.config.pageSize * this.config.backfillPageBatch);
    const maxPages = Math.min(
      this.config.backfillMaxPagesPerAddress,
      this.store.maxPagesPerAddress
    );
    const maxFetchedTransactions = Math.max(1, Math.min(budget.transactions, this.config.pageSize * maxPages));
    // A lite-server proof can be much shorter than the requested batch. Bound
    // work by actual unique history progress rather than the requested size.
    const maxRequests = Math.max(1, Math.min(budget.requests, maxFetchedTransactions));
    const raw: RawTransaction[] = [];
    const seen = new Set<string>();
    const previousIndexByIdentity = new Map(
      previousTransactions.map((transaction, index) => [transactionIdentity(transaction), index])
    );
    let cursorLt = headLt;
    let cursorHash = headHash;
    let reachedCachedIndex: number | undefined;
    let truncatedByCapacity = false;
    let historyUnavailable = false;

    for (
      let requestIndex = 0;
      requestIndex < maxRequests && raw.length < maxFetchedTransactions;
      requestIndex += 1
    ) {
      const requestLimit = Math.min(
        batchSize,
        Math.max(1, maxFetchedTransactions - raw.length + (raw.length > 0 ? 1 : 0))
      );
      let batch: RawTransaction[];
      try {
        batch = await this.source.getTransactions(
          address,
          requestLimit,
          cursorLt,
          cursorHash, { signal }
        );
      } catch (error) {
        signal.throwIfAborted();
        // Pruned history is an answer, not an outage: keep any linked prefix fetched so far.
        if (!answeredUnavailable(error)) throw error;
        historyUnavailable = true;
        break;
      }
      signal.throwIfAborted();
      if (batch.length === 0) break;

      let added = 0;
      for (const tx of batch) {
        const key = `${tx.lt}:${tx.hash}`;
        if (seen.has(key)) continue;
        if (raw.length >= maxFetchedTransactions) {
          truncatedByCapacity = true;
          break;
        }
        seen.add(key);
        raw.push(tx);
        added += 1;
        const cachedIndex = previousIndexByIdentity.get(key);
        if (cachedIndex !== undefined) {
          reachedCachedIndex = cachedIndex;
          break;
        }
      }

      const oldest = raw[raw.length - 1];
      // Lite servers may return a proof-size-capped short page before the requested
      // limit. Only the prior head, an empty page, or a stalled cursor proves that
      // catch-up cannot continue.
      if (!oldest || reachedCachedIndex !== undefined || truncatedByCapacity) break;
      if (transactionPageReachesHistoryStart([oldest])) break;
      if (oldest.lt === cursorLt && oldest.hash === cursorHash) {
        // An inclusive singleton can only repeat its own cursor. Follow its
        // original predecessor and verify the joined chain before publication.
        const next = batch.length === 1 && transactionIdentity(batch[0]) === transactionIdentity(oldest)
          ? transactionPredecessorCursor(oldest) : null;
        if (!next) break;
        cursorLt = next.lt;
        cursorHash = next.hash;
        continue;
      }
      if (added === 0) break;
      cursorLt = oldest.lt;
      cursorHash = oldest.hash;
    }

    if (historyUnavailable) {
      this.unavailableHistory.set(address, { head: headIdentity, retryAt: Date.now() + UNAVAILABLE_HISTORY_RETRY_MS });
      if (raw.length === 0) {
        this.logger.info('watchlist history is not held by any reachable liteserver', { address, lt: headLt });
        stamp();
        return;
      }
    }

    const rawOldest = raw[raw.length - 1];
    const rawIsLinked = Boolean(
      rawOldest &&
      transactionPageIsLinkedInclusiveSegment(
        raw,
        { lt: headLt, hash: headHash },
        rawOldest
      )
    );
    const reachedHistoryStart =
      rawIsLinked && transactionPageReachesHistoryStart(raw, { lt: headLt, hash: headHash });

    let retainedExactly = false;
    let completeHistoryProven = false;
    if (rawIsLinked) {
      this.poolTracker?.observeTransactions(raw);
      const indexed = raw.map((tx) => classifyTransaction(address, tx, this.opcodes));
      let replacement = indexed;
      if (reachedCachedIndex !== undefined) {
        // The inclusive anchor is already part of the retained, certified
        // suffix. Keep that copy (and its predecessor proof) while replacing
        // only the prefix above it.
        const joined = [
          ...indexed.slice(0, -1),
          ...previousTransactions.slice(reachedCachedIndex)
        ];
        const joinedOldest = joined[joined.length - 1];
        if (
          joinedOldest &&
          transactionPageIsLinkedInclusiveSegment(
            joined,
            { lt: headLt, hash: headHash },
            joinedOldest
          )
        ) {
          replacement = joined;
        }
      }
      if (replacement.length > maxFetchedTransactions) {
        replacement = replacement.slice(0, maxFetchedTransactions);
        truncatedByCapacity = true;
      }

      // Replacing, rather than appending, removes orphaned prefixes after a
      // reorg. A linked head prefix is still useful when the configured work
      // budget cannot reach a cached ancestor in one poll; it remains incomplete.
      this.store.replaceTransactions(address, replacement);
      const updated = this.store.get(address);
      retainedExactly = Boolean(updated && retainedExactTransactions(replacement, updated.txs));
      const newest = updated?.txs[0];
      completeHistoryProven = Boolean(
        !truncatedByCapacity &&
        retainedExactly &&
        updated &&
        newest &&
        updated.balance?.lastTxLt === newest.lt &&
        updated.balance?.lastTxHash === newest.hash &&
        transactionPageReachesHistoryStart(updated.txs, {
          lt: newest.lt,
          hash: newest.hash
        })
      );
      this.store.setLastBackfillLt(address, updated?.txs[updated.txs.length - 1]?.lt);
      if (completeHistoryProven) {
        this.store.markHistoryComplete(address);
      }
    }

    if (!rawIsLinked || !retainedExactly || !completeHistoryProven) {
      this.logger.warn('watchlist catch-up retained only a partial canonical history segment', {
        address,
        fetched: raw.length,
        previousLt: previousLatest?.lt,
        reachedCachedLt:
          reachedCachedIndex === undefined ? undefined : previousTransactions[reachedCachedIndex]?.lt,
        reachedHistoryStart,
        truncatedByCapacity,
        rawIsLinked,
        retainedExactly,
        completeHistoryProven
      });
    }
    stamp();
  }
}

import { createHash } from 'node:crypto';
import type { AccountStateResponse, ChainHead, ChainSource, RawTransaction } from '../data/dataSource';
import { ChainReadError } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { canonicalLedgerHash } from '../ledger/normalize';
import { replayBytes } from '../ledger/currentT3Receipts';
import type { ProjectionInput } from '../ledger/project';
import { factoryOrderCreation, type OrderCreation, type OrderGap, type OrderRelease } from '../orders/discovery';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { buildOpenOrderSnapshot, currentOrder, type CurrentOrderAccount, type FactoryCoverage, type OpenOrderItem, type OpenOrderSnapshot, type OrderHead } from '../orders/openOrders';
import { decodeOrderFactoryData } from '../orders/state';
import { accountReplays, type AccountReplay } from './accountReplayIndex';
import { boundaryHash, createPhysicalEvidenceReader, type PhysicalEvidenceStore } from './physicalEvidence';

/** Archive reads one collection may make; orders it reads at the head (the keeper reads at most 100 pages of 100);
 * and how many of those reads run at once. */
export const ORDER_COLLECTION_LIMITS = Object.freeze({ newTransactions: 64, orders: 10_000, concurrency: 16 });
const asOf = (head: ChainHead): OrderHead => ({ masterchainSeqno: head.seqno, unixTime: head.utime, blockRootHash: head.rootHashHex });
const hexHash = (value: string) => Buffer.from(canonicalLedgerHash(value), 'base64').toString('hex');
async function cooperate(index: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (index % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  signal?.throwIfAborted();
}

/** The order factory replayed forward from its first transaction, kept between collections, so a collection replays
 * only the factory's transactions since the previous one. Each accepted order request is recorded under the child
 * address it derives (owner, nonce, terms, the initialization sent); a record leaves when a collection sees the child
 * ended, or sees that initialization consumed without leaving an order. What stays is the factory's orders that are
 * open or not yet initialized, never its lifetime: a collection reads one current state for each. */
export class OrderFactoryReplay implements AccountReplay {
  private lastTx: { lt: string; hash: string } | null = null;
  private previousSeqno = 0;
  private steps = 0;
  /** Lt of the factory's first transaction, and a hash chained over every replayed transaction hash in order. */
  fromLt: string | null = null;
  historyHash = '0'.repeat(64);
  /** Recorded creations by child address, oldest first; map order is the order of each address's first creation. */
  readonly creations = new Map<string, OrderCreation[]>();
  /** Factory transactions that accepted an order request whose creation could not be authenticated. */
  readonly refused: OrderGap[] = [];
  constructor(readonly release: OrderRelease) {}
  get last() { return this.lastTx; }
  get transactions() { return this.steps; }
  get bytes() { let held = this.refused.length; for (const list of this.creations.values()) held += list.length; return replayBytes(0, held); }
  async extend(transactions: readonly RawTransaction[], stateAt: ProjectionInput['stateAt'], headSeqno: number, signal?: AbortSignal) {
    const factory = this.release.factory;
    for (const raw of transactions) {
      await cooperate(this.steps, signal);
      const previous = this.lastTx;
      if (!raw.rawBoc || !raw.prevTransactionHash) throw Error('transaction_evidence_mismatch');
      if (previous ? raw.prevTransactionLt !== previous.lt || hexHash(raw.prevTransactionHash) !== previous.hash
        : raw.prevTransactionLt !== '0' || BigInt('0x' + hexHash(raw.prevTransactionHash)) !== 0n) throw Error(previous ? 'history_gap' : 'history_start_missing');
      const after = await stateAt(factory, raw.lt, raw.hash), before = await stateAt(factory, raw.prevTransactionLt!, raw.prevTransactionHash, raw);
      if (!after?.state.shardAccountBoc || !before?.state.shardAccountBoc || !Number.isSafeInteger(after.seqno) || after.seqno < this.previousSeqno || after.seqno > headSeqno)
        throw Error('original_state_boundary_unavailable');
      const evidence = { account: factory, transactionBoc: raw.rawBoc, beforeShardAccountBoc: before.state.shardAccountBoc, afterShardAccountBoc: after.state.shardAccountBoc };
      const checked = verifyOrderTransaction(evidence);
      if (checked.tx.lt.toString() !== raw.lt || checked.hash !== hexHash(raw.hash)) throw Error('transaction_evidence_mismatch');
      let creation: OrderCreation | null = null, refused = false;
      try { creation = factoryOrderCreation(this.release, evidence, after.seqno); } catch { refused = true; }
      if (refused) this.refused.push({ code: 'creation_unresolved', account: factory, lt: raw.lt });
      if (creation) this.creations.set(creation.address, [...this.creations.get(creation.address) ?? [], creation]);
      this.lastTx = { lt: raw.lt, hash: checked.hash }; this.previousSeqno = after.seqno; this.fromLt ??= raw.lt; this.steps++;
      this.historyHash = createHash('sha256').update(this.historyHash + checked.hash).digest('hex');
    }
  }
  /** Drops the creations of `address` up to and including `creation`, or all of them. */
  forget(address: string, creation?: OrderCreation) {
    const list = this.creations.get(address);
    if (!list) return;
    const rest = creation ? list.slice(list.indexOf(creation) + 1) : [];
    if (rest.length) this.creations.set(address, rest); else this.creations.delete(address);
  }
}

/** Every open order of the release's factory at the current head. The factory's history comes from its kept replay
 * (a collection replays only its new transactions) and each recorded order's state is read at the head, so a
 * collection costs the factory's new transactions plus one state read per open or pending order, however many orders
 * the factory created before. Current account envelopes and original transaction boundaries come only from
 * ChainSource's authenticated lite/archive path. The list is a candidate list: completeness is the indexer's word,
 * ownership and state are each consumer's own chain read. */
export async function collectCurrentOrders(source: ChainSource, release: OrderRelease, store: PhysicalEvidenceStore,
  options: { signal?: AbortSignal; now?: () => number; limits?: typeof ORDER_COLLECTION_LIMITS } = {}): Promise<OpenOrderSnapshot> {
  const now = options.now ?? Date.now, limits = options.limits ?? ORDER_COLLECTION_LIMITS, signal = options.signal;
  if (`ton:${source.network}` !== release.network) throw new ChainReadError('upstream_unavailable');
  const head = await source.head({ signal }); assertFreshHeadTime(head.utime, now());
  const boundary = asOf(head), reader = createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: limits.newTransactions });
  const factoryState = await reader.current(release.factory), factoryShard = orderShard(factoryState.shardAccountBoc!, release.factory).shard;
  const factoryData = decodeOrderFactoryData(activeOrderAccount(factoryShard, release.factoryCodeHash).data);
  if (factoryData.code.hash().toString('hex') !== release.orderCodeHash) throw Error('Order evidence: factory child code mismatch');
  const gaps: OrderGap[] = [], orders: OpenOrderItem[] = [];
  const coverage = (replay: OrderFactoryReplay | null): FactoryCoverage => ({ factoryAddress: release.factory, codeHash: release.factoryCodeHash, asOf: { ...boundary },
    factoryHistoryHash: replay?.historyHash ?? '0'.repeat(64), fromLt: replay?.fromLt ?? null, toLt: factoryShard.lastTransactionLt.toString(),
    toHash: boundaryHash(factoryShard.lastTransactionHash), complete: !!replay && gaps.length === 0, gaps });
  const current = { seqno: head.seqno, state: factoryState };
  const indexed = await accountReplays(store).at(`orders|${release.factory}|${release.factoryCodeHash}|${release.orderCodeHash}`, release.factory,
    () => new OrderFactoryReplay(release), reader, current, () => undefined, signal);
  if (!indexed.replay) {
    gaps.push(...indexed.gaps, { code: 'factory_history_incomplete', account: release.factory });
    assertFreshHeadTime(head.utime, now());
    return buildOpenOrderSnapshot(release, boundary, coverage(null), [], now());
  }
  const replay = indexed.replay, recorded = [...replay.creations.entries()];
  if (recorded.length > limits.orders) gaps.push({ code: 'order_account_limit', account: release.factory });
  const read = async ([address, creations]: [string, OrderCreation[]]) => {
    try {
      const state: AccountStateResponse = await source.getAccountState(address, { at: head, signal });
      signal?.throwIfAborted();
      if (state.provenAbsent === true && !state.shardAccountBoc) return; // nothing delivered there yet
      if (!state.shardAccountBoc || !state.anchor || state.anchor.genUtime > head.utime) throw new ChainReadError('upstream_unavailable');
      const shard = orderShard(state.shardAccountBoc, address).shard;
      if (state.lastTxLt !== shard.lastTransactionLt.toString() || !state.lastTxHash || hexHash(state.lastTxHash) !== boundaryHash(shard.lastTransactionHash))
        throw new ChainReadError('upstream_unavailable');
      const account: CurrentOrderAccount = { address, asOf: { ...boundary }, shardAccountBoc: state.shardAccountBoc };
      const found = currentOrder(release, creations, account);
      if (found.kind === 'open') { orders.push(found.item); return; }
      if (found.kind === 'ended') { replay.forget(address); return; }
      // Not initialized at the head, so not open there. Once the child has a transaction after a creation, that
      // creation's initialization was either consumed without leaving an order, or is still in flight.
      for (const creation of creations) {
        if (found.lastTxLt <= BigInt(creation.factoryLt)) break;
        try {
          const sent = await reader.exact(release.factory, creation.factoryLt, creation.factoryHash);
          const init = [...verifyOrderTransaction(sent.evidence).outgoing.values()].find(cell => cell.hash().toString('hex') === creation.messageHash);
          if (!init) break;
          await reader.consumer(address, init, sent);
          replay.forget(address, creation);
        } catch (error) { if (signal?.aborted) throw error; break; }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      gaps.push({ code: 'current_order_unavailable', account: address });
    }
  };
  const queue = recorded.slice(0, limits.orders);
  await Promise.all(Array.from({ length: Math.min(limits.concurrency, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await read(next);
  }));
  gaps.push(...replay.refused);
  assertFreshHeadTime(head.utime, now());
  return buildOpenOrderSnapshot(release, boundary, coverage(replay), orders, now());
}

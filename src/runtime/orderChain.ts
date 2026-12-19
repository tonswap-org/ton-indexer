import { createHash } from 'node:crypto';
import type { AccountStateResponse, ChainHead, ChainSource, RawTransaction } from '../data/dataSource';
import { ChainReadError } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { canonicalLedgerHash } from '../ledger/normalize';
import { ReplayPage, readReplayJson, replayJson, replayId, type ReplayMetadata } from './replayPage';
import type { ProjectionInput } from '../ledger/project';
import { factoryOrderCreation, type OrderCreation, type OrderGap, type OrderRelease } from '../orders/discovery';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { buildOpenOrderSnapshot, currentOrder, type CurrentOrderAccount, type FactoryCoverage, type OpenOrderItem, type OpenOrderSnapshot, type OrderHead } from '../orders/openOrders';
import { decodeOrderFactoryData, decodeOrderState } from '../orders/state';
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

type PendingChild = {
  address: string; owner: string; nonce: string; mixedIdentity: boolean;
  // Fixed-width LT keys. The original Map position survives partial retirement.
  position: string; after: string; last: string;
};
const CREATION_PAGE = 32;
/** The creations an open order item lists: the earliest, the original first, and always the one the child's state is
 * explained by. Only an order's owner creates at its address (the factory derives it from the sender) and each repeat
 * costs the owner the factory and child fees, the bond passed back; nothing on chain bounds the count. The web restores
 * an order from at most 16 listed creations. One open order costs a cycle at most OPEN_ORDER_CREATIONS + 1 rows and a
 * snapshot OPEN_ORDER_CREATIONS references. */
export const OPEN_ORDER_CREATIONS = 16;
function readCreation(child: PendingChild, id: string, bytes: Buffer) {
  const creation = readReplayJson<OrderCreation>(bytes);
  if (creation.address !== child.address || creation.owner !== child.owner || creation.nonce !== child.nonce || replayId(creation.factoryLt) !== id)
    throw Error('Order creation identity mismatch');
  return creation;
}

/** Each authenticated factory request retains the creation and its terms index
 * at the original LT. A separate ordered set names the children still open or
 * awaiting initialization. Retirement advances their lower bound or drops the
 * child, so an older pinned read can still finish from its immutable range. */
export class OrderFactoryReplay implements AccountReplay {
  private lastTx: { lt: string; hash: string } | null = null;
  private previousSeqno = 0;
  private steps = 0;
  /** Lt of the factory's first transaction, and a hash chained over every replayed transaction hash in order. */
  fromLt: string | null = null;
  historyHash = '0'.repeat(64);
  private page = new ReplayPage();
  constructor(readonly release: OrderRelease) {}
  get last() { return this.lastTx; }
  get transactions() { return this.steps; }
  async open(page: ReplayPage, checkpoint?: Buffer) {
    this.page = page;
    if (checkpoint) {
      const meta = readReplayJson<ReplayMetadata & { fromLt: string; historyHash: string }>(checkpoint);
      this.lastTx = meta.lastTx; this.steps = meta.steps; this.previousSeqno = meta.previousSeqno; this.fromLt = meta.fromLt; this.historyHash = meta.historyHash;
    }
  }
  checkpoint() { return replayJson({ lastTx: this.lastTx, previousSeqno: this.previousSeqno, steps: this.steps, fromLt: this.fromLt, historyHash: this.historyHash }); }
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
      if (refused) this.page.put('refused/' + replayId(raw.lt), replayJson({ code: 'creation_unresolved', account: factory, lt: raw.lt }));
      if (creation) {
        const id = replayId(raw.lt), address = creation.address, key = 'child/' + address;
        await this.page.load([key]);
        const position = this.page.get(key)?.toString() ?? id, pendingKey = 'pending/' + position;
        await this.page.load([pendingKey]);
        const prior = this.page.get(pendingKey);
        const child: PendingChild = prior ? readReplayJson(prior) : { address, owner: creation.owner, nonce: creation.nonce,
          position, after: replayId(BigInt(raw.lt) - 1n), last: id, mixedIdentity: false };
        child.mixedIdentity ||= child.owner !== creation.owner || child.nonce !== creation.nonce;
        child.last = id;
        this.page.put(key, Buffer.from(position)); this.page.put(pendingKey, replayJson(child));
        this.page.put('creation/' + address + '/' + id, replayJson(creation));
        this.page.put('terms/' + address + '/' + creation.termsHash + '/' + id, Buffer.alloc(0));
      }
      this.lastTx = { lt: raw.lt, hash: checked.hash }; this.previousSeqno = after.seqno; this.fromLt ??= raw.lt; this.steps++;
      this.historyHash = createHash('sha256').update(this.historyHash + checked.hash).digest('hex');
    }
  }
  async selection(limit: number) {
    const children = await this.page.scan('pending/', limit + 1);
    return { historyHash: this.historyHash, fromLt: this.fromLt, recorded: children.slice(0, limit).map(c => readReplayJson<PendingChild>(c.value)),
      overflow: children.length > limit, revision: this.page.sourceRevision, generation: this.page.generation };
  }
  /** Immutable originals can be paged after releasing the replay lock. A later
   * append or retirement does not change the selected (after,last] interval. */
  static async creations(page: ReplayPage, child: PendingChild, after: string, limit: number) {
    const prefix = 'creation/' + child.address + '/';
    return (await page.range(prefix, prefix + after, limit)).filter(r => r.key <= prefix + child.last)
      .map(r => readCreation(child, r.key.slice(prefix.length), r.value));
  }
  static async creationReferences(page: ReplayPage, child: PendingChild, live: OpenOrderItem['creations'][number]):
    Promise<Pick<OpenOrderItem, 'creations' | 'creationsComplete'>> {
    // Include earlier, retired attempts as well. Their factory rows remain
    // immutable and can be consumed by an independent settlement proof.
    const rows = await this.creations(page, child, replayId(0), OPEN_ORDER_CREATIONS + 1);
    const earliest = rows.slice(0, OPEN_ORDER_CREATIONS).map(({ factoryLt, factoryHash }) => ({ factoryLt, factoryHash }));
    if (earliest.some(c => c.factoryLt === live.factoryLt && c.factoryHash === live.factoryHash))
      return { creations: earliest, creationsComplete: rows.length <= OPEN_ORDER_CREATIONS };
    if (rows.length <= OPEN_ORDER_CREATIONS) throw Error('Order creation identity mismatch');
    return { creations: [...earliest.slice(0, OPEN_ORDER_CREATIONS - 1), { factoryLt: live.factoryLt, factoryHash: live.factoryHash }], creationsComplete: false };
  }
  static async candidates(page: ReplayPage, child: PendingChild, terms: string | null) {
    const first = (await this.creations(page, child, child.after, 1))[0];
    if (!first || child.mixedIdentity) throw Error('Order creation identity mismatch');
    if (!terms || first.termsHash === terms) return [first];
    const prefix = 'terms/' + child.address + '/' + terms + '/';
    const [match] = await page.range(prefix, prefix + child.after, 1);
    if (!match || match.key > prefix + child.last) return [first];
    const id = match.key.slice(prefix.length), key = 'creation/' + child.address + '/' + id;
    await page.load([key]);
    const value = page.get(key);
    if (!value) throw Error('Indexed order creation is missing');
    return [first, readCreation(child, id, value)];
  }
  static async forget(page: ReplayPage, selected: PendingChild, through: string) {
    const key = 'pending/' + selected.position;
    await page.load([key]);
    const value = page.get(key); if (!value) return;
    const child = readReplayJson<PendingChild>(value);
    if (through <= child.after) return;
    if (through >= child.last) { page.put(key, null); page.put('child/' + child.address, null); }
    else page.put(key, replayJson({ ...child, after: through }));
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
  const coverage = (replay: Pick<OrderFactoryReplay, 'historyHash' | 'fromLt'> | null): FactoryCoverage => ({ factoryAddress: release.factory, codeHash: release.factoryCodeHash, asOf: { ...boundary },
    factoryHistoryHash: replay?.historyHash ?? '0'.repeat(64), fromLt: replay?.fromLt ?? null, toLt: factoryShard.lastTransactionLt.toString(),
    toHash: boundaryHash(factoryShard.lastTransactionHash), complete: !!replay && gaps.length === 0, gaps });
  const current = { seqno: head.seqno, state: factoryState };
  const key = `orders|${release.factory}|${release.factoryCodeHash}|${release.orderCodeHash}`, index = accountReplays(store);
  const indexed = await index.at(key, release.factory,
    () => new OrderFactoryReplay(release), reader, current, replay => replay.selection(limits.orders), signal);
  if (!indexed.replay) {
    gaps.push(...indexed.gaps, { code: 'factory_history_incomplete', account: release.factory });
    assertFreshHeadTime(head.utime, now());
    return buildOpenOrderSnapshot(release, boundary, coverage(null), [], now());
  }
  const replay = indexed.replay, point = { lt: String(factoryShard.lastTransactionLt), hash: boundaryHash(factoryShard.lastTransactionHash) };
  const view = <T>(fn: (page: ReplayPage) => Promise<T>) => index.readView(key, release.factory, replay.generation, fn);
  const retire = (child: PendingChild, through: string) => index.editAt(key, release.factory, point, replay.revision,
    page => OrderFactoryReplay.forget(page, child, through), replay.generation);
  if (replay.overflow) gaps.push({ code: 'order_account_limit', account: release.factory });
  // The array-based decoder emitted a child's gap immediately when its head
  // read settled. Subsequent SQL lookup latency must not reorder those gaps.
  let observed = 0;
  const childGaps: (OrderGap | undefined)[] = [];
  const read = async (child: PendingChild) => {
    const { address } = child;
    let ordinal: number | undefined;
    try {
      const state: AccountStateResponse = await source.getAccountState(address, { at: head, signal });
      ordinal = observed++;
      signal?.throwIfAborted();
      if (state.provenAbsent === true && !state.shardAccountBoc) return;
      if (!state.shardAccountBoc || !state.anchor || state.anchor.genUtime > head.utime) throw new ChainReadError('upstream_unavailable');
      const shard = orderShard(state.shardAccountBoc, address).shard;
      if (state.lastTxLt !== shard.lastTransactionLt.toString() || !state.lastTxHash || hexHash(state.lastTxHash) !== boundaryHash(shard.lastTransactionHash))
        throw new ChainReadError('upstream_unavailable');
      const account: CurrentOrderAccount = { address, asOf: { ...boundary }, shardAccountBoc: state.shardAccountBoc };
      // The immutable terms hash selects its earliest unretired factory creation.
      // currentOrder independently checks the identity, code, stage, LT and terms.
      const active = shard.account?.storage.state.type === 'active' ? decodeOrderState(activeOrderAccount(shard, release.orderCodeHash).data) : null;
      const terms = active && (active.state === 1 || active.state === 2) ? active.termsHash : null;
      const candidates = await view(page => OrderFactoryReplay.candidates(page, child, terms));
      const found = currentOrder(release, candidates, account);
      if (found.kind === 'open') {
        orders.push({ ...found.item, ...await view(page => OrderFactoryReplay.creationReferences(page, child, found.item.creation)) });
        return;
      }
      if (found.kind === 'ended') { await retire(child, child.last); return; }
      // Stop at the first pending initialization. A confirmed prefix can be
      // retired immediately even if the request is cancelled in a later page.
      let after = child.after;
      while (after < child.last) {
        const creations = await view(page => OrderFactoryReplay.creations(page, child, after, CREATION_PAGE));
        if (!creations.length) throw Error('Pending order creation is missing');
        for (const creation of creations) {
          if (found.lastTxLt <= BigInt(creation.factoryLt)) return;
          try {
            const sent = await reader.exact(release.factory, creation.factoryLt, creation.factoryHash);
            const init = [...verifyOrderTransaction(sent.evidence).outgoing.values()].find(cell => cell.hash().toString('hex') === creation.messageHash);
            if (!init) return;
            await reader.consumer(address, init, sent);
          } catch (error) { if (signal?.aborted) throw error; return; }
          after = replayId(creation.factoryLt);
          await retire(child, after);
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      childGaps[ordinal ?? observed++] = { code: 'current_order_unavailable', account: address };
    }
  };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limits.concurrency, replay.recorded.length) }, async () => {
    while (next < replay.recorded.length) await read(replay.recorded[next++]);
  }));
  for (const gap of childGaps) if (gap) gaps.push(gap);
  // Refusals are required response rows. Append them directly without holding
  // another lifetime-sized list. Exclude factory traffic after this publication.
  let after: string | null = null;
  const last = 'refused/' + replayId(point.lt);
  try {
    for (;;) {
      signal?.throwIfAborted();
      const rows = await view(page => page.range('refused/', after, 128));
      for (const row of rows) if (row.key <= last) gaps.push(readReplayJson<OrderGap>(row.value));
      if (rows.length < 128 || rows.at(-1)!.key >= last) break;
      after = rows.at(-1)!.key;
    }
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'replay_generation_changed') throw error;
    gaps.length = 0;
    gaps.push({ code: 'replay_history_unavailable', account: release.factory }, { code: 'factory_history_incomplete', account: release.factory });
    assertFreshHeadTime(head.utime, now());
    return buildOpenOrderSnapshot(release, boundary, coverage(null), [], now());
  }
  assertFreshHeadTime(head.utime, now());
  return buildOpenOrderSnapshot(release, boundary, coverage(replay), orders, now());
}

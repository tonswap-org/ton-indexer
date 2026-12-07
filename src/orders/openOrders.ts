import { activeOrderAccount, orderShard, requireOrder } from './evidence';
import { creationTerms, orderHash, orderJson, type OrderCreation, type OrderGap, type OrderRelease } from './discovery';
import { decodeOrderState } from './state';

export type OrderHead = { masterchainSeqno: number; unixTime: number; blockRootHash: string };
/** Supplied only by the authenticated chain adapter, at this exact immutable
 * masterchain boundary. A caller-provided label is not a chain proof. */
export type CurrentOrderAccount = { address: string; asOf: OrderHead; shardAccountBoc: string };
/** The factory's transactions from its first one (`fromLt`) to its current state (`toLt`, `toHash`) were replayed
 * without a gap; `factoryHistoryHash` chains their hashes in order. `complete` also requires that every order the
 * replay recorded was read at this head. Completeness is the indexer's word: an omitted order is a liveness fault.
 * Ownership and state are not: a consumer checks every listed order against its own chain read. */
export type FactoryCoverage = { factoryAddress: string; codeHash: string; asOf: OrderHead; factoryHistoryHash: string; fromLt: string | null; toLt: string; toHash: string; complete: boolean; gaps: OrderGap[] };
export type OpenOrderItem = {
  address: string; codeHash: string; factory: string; owner: string; nonce: string; termsHash: string; terms: Record<string, unknown>;
  creationLt: string; creationTxHash: string; creation: { factoryLt: string; factoryHash: string; messageHash: string }; observed: { lastTxLt: string; lastTxHash: string };
  /** The creations of this order the factory received, oldest first, at most 16: the earliest (the original, then any
   * recovery or duplicate) and always `creation`, the one the child's state is explained by. A consumer reads each
   * factory transaction by this exact LT and hash; the list is the indexer's word. `creationsComplete` is false when
   * the order has more creations than are listed. */
  creations: { factoryLt: string; factoryHash: string }[]; creationsComplete: boolean;
  stage: 'ACTIVE' | 'EXECUTING'; executedSlices: number; execId: number; lastExecutedAt: number; attemptAt: number;
  cancelRequested: boolean; refundSeen: boolean; refundKind: number; refusal: number;
  inputWallet: string | null; keeper: string | null; prevKeeper: string | null;
  soldInRaw: string; inFlightRaw: string; unexecutedInRaw: string;
  cash: { output: 'unverified'; inputRefund: 'unverified' };
};
export type OpenOrderSnapshot = {
  schema: 'tonswap-open-orders-v1'; releaseId: string; manifestHash: string; asOf: OrderHead;
  coverage: FactoryCoverage; orders: OpenOrderItem[]; snapshotId: string;
};

function fresh(head: OrderHead, now: number) {
  requireOrder(Number.isSafeInteger(head.masterchainSeqno) && head.masterchainSeqno >= 0 && Number.isSafeInteger(head.unixTime) && head.unixTime >= 0
    && Number.isSafeInteger(now) && /^[a-f0-9]{64}$/.test(head.blockRootHash), 'invalid current head');
  requireOrder(head.unixTime * 1000 <= now + 5000 && now - head.unixTime * 1000 <= 30_000, 'stale current head');
}
const address = (value: { toRawString(): string } | null) => value?.toRawString() ?? null;
function termJson(creation: OrderCreation): Record<string, unknown> {
  const t = creationTerms(creation);
  return { ...t, inputMaster: address(t.inputMaster), pool: address(t.pool), recipient: address(t.recipient), executor: address(t.executor),
    amountIn: t.amountIn.toString(), minOutTotal: t.minOutTotal.toString(), tipPerSlice: t.tipPerSlice.toString(), walletGram: t.walletGram.toString() };
}
function snapshotDigest(snapshot: Omit<OpenOrderSnapshot, 'snapshotId'>): string { return orderHash(snapshot); }

/** What the child's own state at the head says about the factory's creations of it, oldest first: an open order
 * (with the creation whose terms it holds), ended (closed, or frozen and unable to run), or not initialized, with its
 * last transaction so a caller can tell a delivery still in flight from one already consumed. A child whose immutable
 * identity or terms differ from the factory's creations is refused. */
export function currentOrder(release: OrderRelease, creations: readonly OrderCreation[], account: CurrentOrderAccount):
  { kind: 'open'; item: Omit<OpenOrderItem, 'creations' | 'creationsComplete'> } | { kind: 'ended' } | { kind: 'uninitialized'; lastTxLt: bigint } {
  const first = creations[0];
  requireOrder(first && creations.every(c => c.address === account.address && c.owner === first.owner && c.nonce === first.nonce), 'creation identity mismatch');
  const shard = orderShard(account.shardAccountBoc, account.address).shard, type = shard.account?.storage.state.type;
  if (!shard.account || type === 'uninit') return { kind: 'uninitialized', lastTxLt: shard.lastTransactionLt };
  if (type === 'frozen') return { kind: 'ended' };
  const state = decodeOrderState(activeOrderAccount(shard, release.orderCodeHash).data);
  requireOrder(state.factory.toRawString() === release.factory && state.owner.toRawString() === first.owner && state.nonce.toString() === first.nonce, 'current immutable order mismatch');
  if (state.state === 0) return { kind: 'uninitialized', lastTxLt: shard.lastTransactionLt };
  if (state.state === 3) return { kind: 'ended' };
  const creation = creations.find(c => c.termsHash === state.termsHash);
  requireOrder(creation, 'current terms were not created by the factory');
  requireOrder(shard.lastTransactionLt > BigInt(creation.factoryLt), 'order state predates creation');
  return { kind: 'open', item: { address: account.address, codeHash: release.orderCodeHash, factory: release.factory, owner: creation.owner, nonce: creation.nonce, termsHash: creation.termsHash,
    terms: termJson(creation), creationLt: creation.factoryLt, creationTxHash: creation.factoryHash,
    creation: { factoryLt: creation.factoryLt, factoryHash: creation.factoryHash, messageHash: creation.messageHash },
    observed: { lastTxLt: shard.lastTransactionLt.toString(), lastTxHash: shard.lastTransactionHash.toString(16).padStart(64, '0') },
    stage: state.state === 1 ? 'ACTIVE' : 'EXECUTING', executedSlices: state.executedSlices, execId: state.execId, lastExecutedAt: state.lastExecutedAt, attemptAt: state.attemptAt,
    cancelRequested: state.cancelRequested, refundSeen: state.refundSeen, refundKind: state.refundKind, refusal: state.refusal,
    inputWallet: address(state.inputWallet), keeper: address(state.keeper), prevKeeper: address(state.prevKeeper),
    soldInRaw: state.soldIn.toString(), inFlightRaw: state.inFlight.toString(), unexecutedInRaw: state.unexecutedIn.toString(), cash: { output: 'unverified', inputRefund: 'unverified' } } };
}

/** Builds an immutable release/head publication. Persist its exact JSON as one
 * generation; never append refreshed rows to an already published cursor. */
export function buildOpenOrderSnapshot(release: OrderRelease, head: OrderHead, coverage: FactoryCoverage, orders: readonly OpenOrderItem[], now = Date.now()): OpenOrderSnapshot {
  fresh(head, now);
  requireOrder(coverage.factoryAddress === release.factory && coverage.codeHash === release.factoryCodeHash && orderJson(coverage.asOf) === orderJson(head), 'factory boundary mismatch');
  const seen = new Set<string>();
  for (const order of orders) { requireOrder(!seen.has(order.address) && order.factory === release.factory, 'duplicate or foreign order'); seen.add(order.address); }
  const content: Omit<OpenOrderSnapshot, 'snapshotId'> = { schema: 'tonswap-open-orders-v1', releaseId: release.releaseId, manifestHash: release.manifestHash,
    asOf: { ...head }, coverage: { ...coverage, complete: coverage.gaps.length === 0 && coverage.complete }, orders: [...orders].sort((a, b) => a.address.localeCompare(b.address)) };
  return JSON.parse(JSON.stringify({ ...content, snapshotId: snapshotDigest(content) })) as OpenOrderSnapshot;
}

/** One page of the snapshot, or of one owner's orders in it (`owner`, raw address): the owner's page and cursor come
 * from the same immutable snapshot and its coverage, so a consumer can tell a complete owner list from a partial one. */
export function pageOpenOrders(snapshot: OpenOrderSnapshot, release: OrderRelease, options: { cursor?: string; limit?: number; now?: number; owner?: string } = {}) {
  const { snapshotId, ...content } = snapshot;
  requireOrder(snapshot.schema === 'tonswap-open-orders-v1' && snapshotId === snapshotDigest(content), 'snapshot changed');
  requireOrder(snapshot.manifestHash === release.manifestHash && snapshot.releaseId === release.releaseId, 'cursor release mismatch');
  fresh(snapshot.asOf, options.now ?? Date.now());
  const limit = options.limit ?? 50; requireOrder(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, 'invalid page limit');
  const owner = options.owner;
  requireOrder(owner === undefined || /^0:[0-9a-f]{64}$/.test(owner), 'invalid owner');
  const orders = owner === undefined ? snapshot.orders : snapshot.orders.filter(order => order.owner === owner);
  let offset = 0;
  if (options.cursor) {
    requireOrder(options.cursor.length <= 1024, 'invalid cursor');
    const bytes = Buffer.from(options.cursor, 'base64url'); requireOrder(bytes.toString('base64url') === options.cursor, 'noncanonical cursor');
    const value = JSON.parse(bytes.toString('utf8'));
    requireOrder(orderJson(value) === bytes.toString('utf8') && Object.keys(value).sort().join() === (owner === undefined ? 'limit,offset,snapshotId' : 'limit,offset,owner,snapshotId')
      && value.snapshotId === snapshotId && value.limit === limit && (owner === undefined || value.owner === owner)
      && Number.isSafeInteger(value.offset) && value.offset > 0 && value.offset < orders.length && value.offset % limit === 0, 'cursor snapshot mismatch');
    offset = value.offset;
  }
  const end = Math.min(offset + limit, orders.length);
  const nextCursor = end < orders.length ? Buffer.from(orderJson({ snapshotId, offset: end, limit, ...(owner === undefined ? {} : { owner }) })).toString('base64url') : null;
  return { headers: { 'x-tonswap-release': release.manifestHash, 'cache-control': 'no-store' },
    body: { ...content, snapshotId, ...(owner === undefined ? {} : { owner }), orders: orders.slice(offset, end), nextCursor } };
}

import { Address, beginCell, Cell, Dictionary, loadMessage, type ShardAccount, type Slice } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { AccountStateResponse, ChainSource, RawTransaction } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { createJettonWalletReader } from '../data/jettonWallet';
import { activeOrderAccount, orderShard, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { canonicalLedgerHash } from '../ledger/normalize';
import { ReplayPage, ReplayNodes, readReplayJson, replayJson, replayId, type ReplayMetadata } from './replayPage';
import type { ProjectionInput } from '../ledger/project';
import { createPhysicalEvidenceReader, type PhysicalEvidenceStore, type PhysicalGap } from './physicalEvidence';
import { accountReplays, type AccountReplay } from './accountReplayIndex';
import { launchAddress, readLaunchChild, readLaunchFactory, readLaunchSaleConfig, readLaunchpadProjectToken } from './launchpadEvidenceState';
import { orderHash } from '../orders/discovery';
import { productAddress, productUint, ProductEvidenceError, requireProduct } from './productEvidence';

/** Archive reads one request may make, and the owner's unconsumed credits one response may carry. */
export const OWED_ARCHIVE_LIMITS = Object.freeze({ newTransactions: 64, records: 32, bytes: 8 * 1024 * 1024 });
export type CurrentLaunchpadOwedArchiveRequest = { network: string; releaseId: string; manifestHash: string; owner: string;
  factory: string; sale: string; target: string; creator: string; nonce: string; model: 0 | 1 | 2; slot: 0 | 1 };
export function readLaunchpadOwedArchiveRequest(value: unknown, manifest: RuntimeReleaseManifest): CurrentLaunchpadOwedArchiveRequest {
  try {
    requireProduct(value && typeof value === 'object' && !Array.isArray(value)); const v = value as Record<string, unknown>;
    requireProduct(Object.keys(v).sort().join() === ['network','releaseId','manifestHash','owner','factory','sale','target','creator','nonce','model','slot'].sort().join());
    if (v.network !== manifest.network.slice(4) || v.releaseId !== manifest.releaseId || v.manifestHash !== manifest.manifestHash
      || v.factory !== manifest.contracts.SaleFactory?.address) throw new ProductEvidenceError(409, 'release_mismatch');
    for (const key of ['owner','factory','sale','target','creator']) productAddress(v[key]); productUint(v.nonce, 64);
    requireProduct([0,1,2].includes(v.model as number) && [0,1].includes(v.slot as number) && v.target === v.sale);
    return structuredClone(v) as CurrentLaunchpadOwedArchiveRequest;
  } catch (error) { if (error instanceof ProductEvidenceError) throw error; throw new ProductEvidenceError(400, 'bad_request'); }
}
export type CurrentLaunchpadOwedArchiveEvidence = {
  schema: 'tonswap-launchpad-owed-archive-evidence-v1'; releaseId: string; manifestHash: string;
  asOf: { masterchainSeqno: number; unixTime: number; blockRootHash: string };
  request: Pick<CurrentLaunchpadOwedArchiveRequest, 'owner' | 'factory' | 'sale' | 'target' | 'creator' | 'nonce' | 'model' | 'slot'>;
  coverage: { complete: boolean; gaps: PhysicalGap[] };
  holder: { address: string; shardAccountBoc: string } | null;
  archive: { slot: number; count: string; root: string; total: string; records: Array<{
    id: string; owner: string; amountRaw: string; proofBoc: string; appendTransaction: OrderTransactionEvidence;
  }> } | null;
};
const unavailable = () => new ProductEvidenceError(503, 'upstream_unavailable');
function check(ok: unknown): asserts ok { if (!ok) throw unavailable(); }
const slice = (c: Cell) => { check(!c.isExotic); return c.beginParse(); };
const hex = (value: bigint) => value.toString(16).padStart(64, '0');
const hash = (cell: Cell) => BigInt('0x' + cell.hash().toString('hex'));
const pair = (a: bigint, b: bigint) => hash(beginCell().storeUint(3, 8).storeUint(a, 256).storeUint(b, 256).endCell());
export const owedArchiveLeaf = (holder: string, slot: number, id: bigint, owner: string, amount: bigint) =>
  hash(beginCell().storeUint(1, 8).storeAddress(Address.parse(holder)).storeUint(slot, 8).storeUint(id, 64).storeAddress(Address.parse(owner)).storeUint(amount, 120).endCell());
const consumedLeaf = (holder: string, slot: number, id: bigint) => hash(beginCell().storeUint(2, 8).storeAddress(Address.parse(holder)).storeUint(slot, 8).storeUint(id, 64).endCell());

const emptyArchiveHashes = [hash(beginCell().storeUint(0, 8).endCell())];
for (let level = 0; level < 64; level++) emptyArchiveHashes.push(pair(emptyArchiveHashes[level], emptyArchiveHashes[level]));

/** Owed archives use inline domain1/2 leaves and domain3 pairs. T3 receipt
 * trees have different leaf encoding and cannot supply these witnesses. */
export class CurrentOwedArchiveTree {
  readonly storage: ReplayNodes;
  readonly frontier = new Map<number, bigint>();
  count = 0n; total = 0n;
  constructor(readonly holder: string, readonly slot: number, page = new ReplayPage()) { this.storage = new ReplayNodes(page, 'tree'); }
  private get(level: number, id: bigint) { const value = this.storage.get(level, id); return value ? BigInt('0x' + value.toString('hex')) : emptyArchiveHashes[level]; }
  get root() { return this.get(64, 0n); }
  private set(id: bigint, leaf: bigint) {
    this.storage.set(0, id, Buffer.from(hex(leaf), 'hex'));
    for (let level = 0; level < 64; level++) {
      id >>= 1n;
      this.storage.set(level + 1, id, Buffer.from(hex(pair(this.get(level, id << 1n), this.get(level, (id << 1n) | 1n))), 'hex'));
    }
  }
  append(id: bigint, owner: string, amount: bigint) {
    check(id === this.count && this.count < 1n << 64n && amount > 0n && this.total + amount < 1n << 120n);
    const leaf = owedArchiveLeaf(this.holder, this.slot, id, owner, amount); let cursor = id, node = leaf, stored = false;
    for (let level = 0; level < 64; level++, cursor >>= 1n) {
      if (!(cursor & 1n)) { if (!stored) { if (!cursor) this.frontier.clear(); this.frontier.set(level, node); stored = true; } node = pair(node, emptyArchiveHashes[level]); }
      else { const prefix = this.frontier.get(level); check(prefix !== undefined); node = pair(prefix, node); }
    }
    // A count that becomes a power of two keeps only the merged subtree (owed_archive.tolk append).
    if (!stored) this.frontier.clear();
    this.set(id, leaf); check(node === this.root); this.count++; this.total += amount;
  }
  consume(id: bigint, owner: string, amount: bigint, proof: Cell) {
    check(id < this.count && amount > 0n && amount <= this.total);
    let old = owedArchiveLeaf(this.holder, this.slot, id, owner, amount), next = consumedLeaf(this.holder, this.slot, id), cursor = id, step: Cell | null = proof;
    let difference = id ^ this.count, frontierLevel = -1; while (difference) { frontierLevel++; difference >>= 1n; }
    const frontier = new Map(this.frontier);
    for (let level = 0; level < 64; level++, cursor >>= 1n) {
      check(step); const s = slice(step); check(s.remainingBits === 257); const sibling = s.loadUintBig(256); step = s.loadMaybeRef(); s.endParse();
      check((step === null) === (level === 63)); if (level === frontierLevel) frontier.set(level, next);
      old = cursor & 1n ? pair(sibling, old) : pair(old, sibling); next = cursor & 1n ? pair(sibling, next) : pair(next, sibling);
    }
    check(old === this.root); this.set(id, consumedLeaf(this.holder, this.slot, id)); check(next === this.root);
    this.frontier.clear(); for (const [level, value] of frontier) this.frontier.set(level, value); this.total -= amount;
  }
  proof(id: bigint) {
    check(id >= 0n && id < this.count); const siblings: bigint[] = [];
    for (let level = 0; level < 64; level++, id >>= 1n) siblings.push(this.get(level, id ^ 1n));
    let proof: Cell | null = null; for (let level = 63; level >= 0; level--) proof = beginCell().storeUint(siblings[level], 256).storeMaybeRef(proof).endCell(); return proof!;
  }
}
export type ArchiveState = { count: bigint; root: bigint; total: bigint; frontier: Map<number, bigint> };
function archiveCell(c: Cell): ArchiveState {
  const s = slice(c), count = s.loadUintBig(65), root = s.loadUintBig(256), total = s.loadCoins();
  const frontier = s.loadDict(Dictionary.Keys.Uint(8), Dictionary.Values.BigUint(256)); s.endParse();
  check(count > 0n && count <= 1n << 64n && [...frontier.keys()].every(level => level < 64)); return { count, root, total, frontier: new Map(frontier) };
}
function archivedState(data: Cell, slot: number, empty: ArchiveState): ArchiveState {
  const s = slice(data); s.loadRef(); s.loadMaybeRef(); const managed = slice(s.loadRef()); s.loadRef(); s.endParse();
  managed.loadMaybeRef();
  const books = managed.loadDict(Dictionary.Keys.Uint(8), { serialize() { throw unavailable(); }, parse(q: Slice) {
    const total = q.loadCoins(), count = q.loadUint(16), entries = q.loadMaybeRef();
    const archive = q.loadMaybeRef(); q.endParse(); const current = archive ? archiveCell(archive) : empty;
    // The authenticated native state commits the live dictionary. Archive
    // reconstruction does not project those unrelated live owners or totals.
    // Avoid expanding up to 1024 entries at every historical boundary.
    check(count<=1024&&(entries===null)===(count===0)&&total>=current.total&&(count!==0||total===current.total));return current;
  } });
  managed.loadMaybeRef(); managed.endParse(); return books.get(slot) ?? empty;
}
function sameArchive(actual: ArchiveState, tree: CurrentOwedArchiveTree) {
  check(actual.count === tree.count && actual.root === tree.root && actual.total === tree.total && actual.frontier.size === tree.frontier.size
    && [...actual.frontier].every(([level, value]) => tree.frontier.get(level) === value));
}
type ArchiveIdentity = ReturnType<typeof readLaunchChild>['id'];
/** The archive of the requested slot in one original state of the holder; `empty` before the holder's first
 * transaction (allowed only when `allowUninitialized`) and while the slot has no archive. */
export type ArchiveStateReader = (shard: ShardAccount, empty: ArchiveState, allowUninitialized: boolean) => ArchiveState;
/** A Sale's archive of `slot`: every active state must be the pinned code with the Sale's own identity. */
export function saleArchiveReader(input: { codeHash: string; identity: ArchiveIdentity; slot: number }): ArchiveStateReader {
  return (shard, empty, allowUninitialized) => {
    if (shard.account?.storage.state.type !== 'active') { check(allowUninitialized && shard.lastTransactionLt === 0n && shard.lastTransactionHash === 0n); return empty; }
    const data = activeOrderAccount(shard, input.codeHash).data, child = readLaunchChild(data);
    check(Object.entries(input.identity).every(([key, value]) => child.id[key as keyof typeof child.id] === value));
    return archivedState(data, input.slot, empty);
  };
}
const hexHash = (value: string) => Buffer.from(canonicalLedgerHash(value), 'base64').toString('hex');
async function cooperate(index: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (index % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  signal?.throwIfAborted();
}


/** One holder slot's owed archive replayed forward from the holder's first transaction, kept between requests,
 * so a request replays only the holder's transactions since the previous one. Every step checks the archive in the
 * original state before and after the transaction against the replayed tree, applies the consumption a claim
 * (CLMA) proves and the credits the transaction logs (JARC), and keeps each unconsumed credit with the transaction
 * that appended it. What it holds is the tree and the credits not yet claimed, never the holder's history. */
export class OwedArchiveReplay implements AccountReplay {
  private lastTx: { lt: string; hash: string } | null = null;
  private previousSeqno = 0;
  private steps = 0;
  tree: CurrentOwedArchiveTree;
  private readonly empty: ArchiveState;
  private page = new ReplayPage();
  async open(page: ReplayPage, checkpoint?: Buffer) {
    this.page = page; this.tree = new CurrentOwedArchiveTree(this.holder, this.slot, page);
    await page.load([this.tree.storage.rootKey()]);
    if (checkpoint) {
      const meta = readReplayJson<ReplayMetadata & { count: string; total: string; frontier: [number, string][] }>(checkpoint);
      this.lastTx = meta.lastTx; this.previousSeqno = meta.previousSeqno; this.steps = meta.steps;
      this.tree.count = BigInt(meta.count); this.tree.total = BigInt(meta.total);
      for (const [level, value] of meta.frontier) this.tree.frontier.set(level, BigInt(value));
    }
  }
  checkpoint() { return replayJson({ lastTx: this.lastTx, previousSeqno: this.previousSeqno, steps: this.steps,
    count: String(this.tree.count), total: String(this.tree.total), frontier: [...this.tree.frontier].map(([i, v]) => [i, String(v)]) }); }
  private key(owner: string, id: bigint) { return 'live/' + owner + '/' + replayId(id); }
  constructor(readonly holder: string, readonly slot: number, private readonly readState: ArchiveStateReader) {
    this.tree = new CurrentOwedArchiveTree(holder, slot);
    this.empty = { count: 0n, root: this.tree.root, total: 0n, frontier: new Map() };
  }
  get last() { return this.lastTx; }
  get transactions() { return this.steps; }
  async extend(transactions: readonly RawTransaction[], stateAt: ProjectionInput['stateAt'], headSeqno: number, signal?: AbortSignal) {
    for (const raw of transactions) {
      await cooperate(this.steps, signal);
      if (!raw.rawBoc || !raw.prevTransactionHash) throw Error('transaction_evidence_mismatch');
      const after = await stateAt(this.holder, raw.lt, raw.hash), before = await stateAt(this.holder, raw.prevTransactionLt!, raw.prevTransactionHash, raw);
      if (!after?.state.shardAccountBoc || !before?.state.shardAccountBoc || !Number.isSafeInteger(after.seqno) || after.seqno < this.previousSeqno || after.seqno > headSeqno)
        throw Error('original_state_boundary_unavailable');
      const checked = await this.step({ account: this.holder, transactionBoc: raw.rawBoc, beforeShardAccountBoc: before.state.shardAccountBoc, afterShardAccountBoc: after.state.shardAccountBoc });
      if (checked.tx.lt.toString() !== raw.lt || checked.hash !== hexHash(raw.hash)) throw Error('transaction_evidence_mismatch');
      this.previousSeqno = after.seqno;
    }
  }
  /** Applies one original transaction of the holder; it must follow the last one applied. */
  async step(evidence: OrderTransactionEvidence) {
    const t = verifyOrderTransaction(evidence), previous = this.lastTx;
    check(evidence.account === this.holder && (previous ? t.tx.prevTransactionLt.toString() === previous.lt && hex(t.tx.prevTransactionHash) === previous.hash
      : t.tx.prevTransactionLt === 0n && t.tx.prevTransactionHash === 0n));
    sameArchive(this.readState(t.before, this.empty, t.tx.prevTransactionLt === 0n), this.tree);
    if (t.succeeded) {
      const incoming = t.tx.inMessage;
      if (incoming?.info.type === 'internal' && !incoming.info.bounced && incoming.body.bits.length >= 32 && slice(incoming.body).preloadUint(32) === 0x434c4d41) {
        const body = slice(incoming.body); body.loadUint(32); body.loadUintBig(64); const slot = body.loadUint(8), id = body.loadUintBig(64), owner = body.loadAddress().toRawString(), amount = body.loadCoins(), proof = body.loadRef(); body.endParse();
        if (slot === this.slot) {
          const key = this.key(owner, id); await this.page.load([key, ...this.tree.storage.path(id)]);
          const credit = this.page.get(key); check(credit && readReplayJson<{ amount: string }>(credit).amount === String(amount));
          this.tree.consume(id, owner, amount, proof); this.page.put(key, null);
        }
      }
      for (const raw of t.outgoing.values()) {
        const m = loadMessage(slice(raw)); if (m.info.type !== 'external-out' || m.body.bits.length < 32 || slice(m.body).preloadUint(32) !== 0x4a415243) continue;
        const body = slice(m.body); body.loadUint(32); const slot = body.loadUint(8), id = body.loadUintBig(64), owner = body.loadAddress(), amount = body.loadCoins(); body.endParse();
        if (slot !== this.slot) continue; check(m.info.src.toRawString() === this.holder && owner.workChain === 0);
        await this.page.load(this.tree.storage.path(id)); this.tree.append(id, owner.toRawString(), amount);
        this.page.put(this.key(owner.toRawString(), id), replayJson({ amount: String(amount), lt: String(t.tx.lt), hash: t.hash }));
      }
    }
    sameArchive(this.readState(t.after, this.empty, false), this.tree);
    this.lastTx = { lt: String(t.tx.lt), hash: t.hash }; this.steps++;
    return t;
  }
  /** Requires the replay to end at the holder's current state, whose archive the witnesses then prove against. */
  settle(current: ShardAccount) {
    check(this.lastTx && this.lastTx.lt === String(current.lastTransactionLt) && this.lastTx.hash === hex(current.lastTransactionHash));
    sameArchive(this.readState(current, this.empty, false), this.tree);
  }
  /** The owner's unconsumed credits, oldest first, each with its witness against the replayed root. */
  async owned(owner: string, limit?: number) {
    const rows = await this.page.scan('live/' + owner + '/', limit), result = [];
    for (const row of rows) {
      const id = BigInt('0x' + row.key.split('/').at(-1)), credit = readReplayJson<{ amount: string; lt: string; hash: string }>(row.value);
      await this.page.load(this.tree.storage.path(id));
      result.push({ id, owner, ...credit, amount: BigInt(credit.amount), proof: this.tree.proof(id) });
    }
    return result;
  }
}

/** The archive of `holder`'s slot at its current state from the kept replay under `scope` (a request replays only the
 * holder's transactions since the previous request): its summary and the owner's unconsumed credits, each with its
 * witness and the original transaction that appended it; or the gaps that keep the replay from the current state for
 * now. The witnesses are taken while the replay is settled at that state, before any other request extends it. */
export async function currentOwedArchive(input: { store: PhysicalEvidenceStore; reader: ReturnType<typeof createPhysicalEvidenceReader>; scope: string;
  holder: string; slot: number; owner: string; current: AccountStateResponse; seqno: number; readState: ArchiveStateReader; signal?: AbortSignal }) {
  const shard = orderShard(input.current.shardAccountBoc!, input.holder).shard;
  const indexed = await accountReplays(input.store).at(`owed-archive|${input.scope}`, input.holder, () => new OwedArchiveReplay(input.holder, input.slot, input.readState),
    input.reader, { seqno: input.seqno, state: input.current }, async replay => {
      replay.settle(shard); return { count: replay.tree.count, root: replay.tree.root, total: replay.tree.total, credits: await replay.owned(input.owner, OWED_ARCHIVE_LIMITS.records + 1) };
    }, input.signal);
  if (!indexed.replay) return { gaps: indexed.gaps };
  const { count, root, total, credits } = indexed.replay, records = [];
  if (credits.length <= OWED_ARCHIVE_LIMITS.records) for (const credit of credits) {
    input.signal?.throwIfAborted();
    const appendTransaction = (await input.reader.exact(input.holder, credit.lt, credit.hash)).evidence;
    check(verifyOrderTransaction(appendTransaction).hash === credit.hash);
    records.push({ id: String(credit.id), owner: credit.owner, amountRaw: String(credit.amount), proofBoc: credit.proof.toBoc().toString('base64'), appendTransaction });
  }
  return { count, root, total, candidateCount: credits.length, records };
}
export async function collectLaunchpadOwedArchiveEvidence(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore,
  request: CurrentLaunchpadOwedArchiveRequest, signal?: AbortSignal): Promise<CurrentLaunchpadOwedArchiveEvidence> {
  signal?.throwIfAborted(); check(`ton:${source.network}` === manifest.network); const head = await source.head({ signal }); assertFreshHeadTime(head.utime);
  const { network: _network, releaseId: _releaseId, manifestHash: _hash, ...identity } = request;
  const response: CurrentLaunchpadOwedArchiveEvidence = { schema: 'tonswap-launchpad-owed-archive-evidence-v1', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash,
    asOf: { masterchainSeqno: head.seqno, unixTime: head.utime, blockRootHash: head.rootHashHex }, request: identity, coverage: { complete: false, gaps: [] }, holder: null, archive: null };
  const reader = createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: OWED_ARCHIVE_LIMITS.newTransactions });
  try {
    const factoryState = await reader.current(request.factory), factory = readLaunchFactory(activeOrderAccount(orderShard(factoryState.shardAccountBoc!, request.factory).shard, manifest.contracts.SaleFactory!.codeHash).data, manifest);
    const id = { factory: request.factory, creator: request.creator, nonce: BigInt(request.nonce), model: request.model, role: 0 };
    requireProduct(request.sale === launchAddress(id, factory.codes.get(request.model)!));
    const current = await reader.current(request.sale), shard = orderShard(current.shardAccountBoc!, request.sale).shard;
    const child = readLaunchChild(activeOrderAccount(shard, factory.pins[request.model]).data); check(child.config);
    check(Object.entries(id).every(([key, value]) => child.id[key as keyof typeof child.id] === value));
    const config = readLaunchSaleConfig(child.config), lp = launchAddress({ ...id, role: 1 }, factory.codes.get(3)!), vesting = launchAddress({ ...id, role: 2 }, factory.codes.get(4)!);
    check(config.fee === manifest.contracts.FeeRouter?.address && config.lp === lp && config.vesting === (config.terms.vesting ? vesting : null));
    const project = await readLaunchpadProjectToken(manifest, source, config.terms.project, head, signal), t3 = manifest.tokens.find(t => t.symbol === 'T3');
    check(t3 && t3.root === manifest.contracts.T3Hub?.address && project.decimals === config.terms.decimals && child.slots.size === 2);
    const tokens = [t3, project]; check(tokens.every((token, slot) => child.slots.get(slot)?.master === token.root));
    const token = tokens[request.slot], slot = child.slots.get(request.slot); check(slot?.wallet);
    const wallet = await createJettonWalletReader({ source, tokens: [{ master: token.root, masterCodeHash: token.masterCodeHash, walletCodeHash: token.walletCodeHash }] }).identity(token.root, request.sale, { at: head, signal }); check(wallet.wallet === slot.wallet);
    response.holder = { address: request.sale, shardAccountBoc: current.shardAccountBoc! };
    const scope = orderHash({ schema: 'tonswap-sale-owed-archive-replay-v1', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash,
      holder: request.sale, slot: request.slot, codeHash: factory.pins[request.model], identity: { ...id, nonce: String(id.nonce) } });
    const codeHash = factory.pins[request.model];
    const result = await currentOwedArchive({ store, reader, scope, holder: request.sale, slot: request.slot, owner: request.owner, current, seqno: head.seqno, signal,
      readState: saleArchiveReader({ codeHash, identity: id, slot: request.slot }) });
    if (result.gaps) response.coverage.gaps.push(...result.gaps);
    else {
      const getter = await source.runGetMethod(request.sale, 'get_owed_archive', [{ type: 'int', value: BigInt(request.slot) }], { at: head, signal });
      const expected = [result.count, result.root, result.total]; check([0,1].includes(getter.exitCode) && getter.stack.length === 3 && getter.stack.every((item, i) => item.type === 'int' && item.value === expected[i]));
      if (result.candidateCount > OWED_ARCHIVE_LIMITS.records) response.coverage.gaps.push({ code: 'owed_archive_candidate_limit', account: request.sale });
      else response.archive = { slot: request.slot, count: result.count.toString(), root: hex(result.root), total: result.total.toString(), records: result.records };
    }
  } catch (error) { if (signal?.aborted) throw error; if (error instanceof ProductEvidenceError && error.status === 400) throw error; response.coverage.gaps.push({ code: 'owed_archive_evidence_unavailable', account: request.sale }); }
  if (Buffer.byteLength(JSON.stringify(response)) > OWED_ARCHIVE_LIMITS.bytes) { response.archive = null; response.holder = null; response.coverage.gaps.push({ code: 'response_size_limit', account: request.sale }); }
  response.coverage.complete = response.coverage.gaps.length === 0; signal?.throwIfAborted(); assertFreshHeadTime(head.utime); return response;
}

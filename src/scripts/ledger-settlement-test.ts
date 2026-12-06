import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Address, Cell, Dictionary, beginCell } from '@ton/core';
import { fixtureChainSource } from './support/chainFixture';
import { currentDlmmFixtureBinding, currentDlmmRecoveryOriginals, currentDlmmSpotOriginals } from './support/currentDlmmFixture';
import { currentDlmmMarketGraphFixture } from './support/currentDlmmMarketGraphFixture';
import { currentDlmmProjectionFixture } from './support/currentDlmmProjectionFixture';
import { currentRouteFixture } from './support/currentRouteFixture';
import type { RawMessage, RawTransaction } from '../data/dataSource';
import { createJettonWalletReader } from '../data/jettonWallet';
import { decodeOriginalTransaction } from '../data/transactionEvidence';
import { loadConfig } from '../config';
import { IndexerService } from '../indexerService';
import { findTransactionState } from '../ledger/archive';
import { decodeCurrentDlmmOperations } from '../ledger/currentDlmmEconomics';
import { currentDlmmBindingFromManifest, verifyCurrentT3Transaction, type CurrentDlmmProofBinding, type CurrentT3TransactionEvidence } from '../ledger/currentDlmmPhysical';
import { readDlmmLiquidityState } from '../ledger/dlmmLiquidityState';
import { LedgerGraphBuilder } from '../ledger/graph';
import type { WalletIdentityStore } from '../ledger/identities';
import { projectOwnerLedger, type LedgerChain, type ProjectionInput } from '../ledger/project';
import type { PostgresLedgerStore } from '../ledger/store';
import type { LedgerAsset, LedgerEvent } from '../ledger/types';
import { INTERNAL, NOTIFY, SETTLEMENT_INTERNAL, TRANSFER, tokenWire } from '../ledger/wire';
import { MemoryStore } from '../store/memoryStore';
import { readDlmmPoolTrade, type DlmmPoolTrade } from '../utils/dlmmPoolTrade';
import { loadOpcodes } from '../utils/opcodes';
import { classifyTransaction } from '../utils/txClassifier';

const addr = (n: number) => `0:${n.toString(16).padStart(64, '0')}`;
const A = (s: string) => Address.parse(s);
const owner = addr(1),
  pool = addr(2),
  rootT = addr(3),
  rootX = addr(4),
  ownedT = addr(5),
  ownedX = addr(6),
  poolT = addr(7),
  poolX = addr(8),
  other = addr(9),
  otherT = addr(10);
const hash = (n: number) =>
  createHash('sha256').update(String(n)).digest('base64');
const code = beginCell().storeUint(123, 32).endCell();
const opcodes = loadOpcodes();
const transfer = (
  q: bigint,
  amount: bigint,
  destination: string,
  response: string,
  forward = Cell.EMPTY,
  custom = Cell.EMPTY
) =>
  beginCell()
    .storeUint(TRANSFER, 32)
    .storeUint(q, 64)
    .storeCoins(amount)
    .storeAddress(A(destination))
    .storeAddress(A(response))
    .storeRef(custom)
    .storeCoins(forward === Cell.EMPTY ? 0 : 1)
    .storeRef(forward)
    .endCell();
const internal = (
  q: bigint,
  amount: bigint,
  from: string,
  response: string,
  forward = Cell.EMPTY,
  typed = false
) =>
  beginCell()
    .storeUint(typed ? SETTLEMENT_INTERNAL : INTERNAL, 32)
    .storeUint(q, 64)
    .storeCoins(amount)
    .storeAddress(A(from))
    .storeAddress(A(response))
    .storeCoins(forward === Cell.EMPTY ? 0 : 1)
    .storeRef(forward)
    .endCell();
const notify = (
  q: bigint,
  amount: bigint,
  from: string,
  senderWallet: string,
  forward: Cell
) =>
  beginCell()
    .storeUint(NOTIFY, 32)
    .storeUint(q, 64)
    .storeCoins(amount)
    .storeAddress(A(from))
    .storeAddress(A(senderWallet))
    .storeCoins(1)
    .storeRef(forward)
    .endCell();
const tuple = (op: number, q: bigint, amount: bigint, destination: string) =>
  beginCell()
    .storeUint(op, 32)
    .storeUint(q, 64)
    .storeCoins(amount)
    .storeAddress(A(destination))
    .endCell();
const message = (
  source: string,
  destination: string,
  lt: number,
  body: Cell,
  value = '200'
): RawMessage => ({
  source,
  destination,
  createdLt: String(lt),
  body: body.toBoc().toString('base64'),
  op: body.bits.length >= 32 ? body.beginParse().preloadUint(32) : undefined,
  value,
  forwardFeeRaw: '3',
  extraFlagsRaw: '0',
  bounced: false,
});
function fixture(): ProjectionInput {
  const chains = new Map<string, LedgerChain>();
  for (const [account, role] of [
    [owner, 'owner'],
    [ownedT, 'owned_jetton_wallet'],
    [ownedX, 'owned_jetton_wallet'],
    [pool, 'pool'],
    [poolT, 'counterparty'],
    [poolX, 'counterparty'],
    [otherT, 'counterparty'],
  ] as const)
    chains.set(account, {
      account,
      role,
      generation: hash(parseInt(account.slice(-4), 16)),
      historyComplete: true,
      transactions: [],
    });
  const asset = (master: string, wallet: string, who: string): LedgerAsset => ({
    kind: 'jetton',
    id: `testnet:jetton:${master}`,
    master,
    wallet,
    owner: who,
    decimals: 9,
  });
  const wallets = new Map([
    [ownedT, asset(rootT, ownedT, owner)],
    [ownedX, asset(rootX, ownedX, owner)],
    [poolT, asset(rootT, poolT, pool)],
    [poolX, asset(rootX, poolX, pool)],
    [otherT, asset(rootT, otherT, other)],
  ]);
  return {
    network: 'testnet',
    owner,
    chains,
    wallets,
    pools: new Map([
      [
        pool,
        {
          address: pool,
          tokenT: rootT,
          tokenX: rootX,
          codeHash: code.hash().toString('hex'),
        },
      ],
    ]),
    opcodes,
    stateAt: async () => null,
  };
}
function tx(
  f: ProjectionInput,
  account: string,
  lt: number,
  inMessage?: RawMessage,
  outMessages: RawMessage[] = []
) {
  const chain = f.chains.get(account)!;
  const previous = chain.transactions.at(-1);
  const raw: RawTransaction = {
    lt: String(lt),
    hash: hash(lt),
    prevTransactionLt: previous?.lt ?? '0',
    prevTransactionHash: previous?.hash ?? Buffer.alloc(32).toString('base64'),
    utime: 1700000000 + lt,
    success: true,
    status: 'success',
    totalFeesRaw: '100',
    inMessage,
    outMessages,
  };
  chain.transactions.push(raw);
  return raw;
}
function payerLeg(
  f: ProjectionInput,
  base: number,
  q: bigint,
  amount: bigint,
  root: string,
  forward: Cell,
  target = pool
) {
  const src = root === rootT ? ownedT : ownedX,
    dst = target === other ? otherT : root === rootT ? poolT : poolX;
  const request = message(
    owner,
    src,
    base + 1,
    transfer(q, amount, target, owner, forward)
  );
  const hop = message(
    src,
    dst,
    base + 11,
    internal(q, amount, owner, owner, forward)
  );
  const notification = message(
    dst,
    target,
    base + 21,
    notify(q, amount, owner, src, forward)
  );
  tx(f, owner, base, undefined, [request]);
  tx(f, src, base + 10, request, [hop]);
  tx(f, dst, base + 20, hop, [notification]);
  return { notification, src, dst };
}
function positionData(shares: bigint, binId = -7, withdrawal?: Cell) {
  const key = BigInt(
    '0x' +
      beginCell()
        .storeAddress(A(owner))
        .storeInt(binId, 32)
        .endCell()
        .hash()
        .toString('hex')
  );
  const dict = Dictionary.empty(
    Dictionary.Keys.BigUint(256),
    Dictionary.Values.BigUint(256)
  );
  if (shares) dict.set(key, shares);
  const positions = beginCell().storeDict(dict).endCell();
  const withdrawals = Dictionary.empty(
    Dictionary.Keys.BigUint(64),
    Dictionary.Values.Cell()
  );
  if (withdrawal) withdrawals.set(75n, withdrawal);
  const container = beginCell()
    .storeRef(positions)
    .storeRef(Cell.EMPTY)
    .storeRef(beginCell().storeUint(0, 64).storeDict(withdrawals).endCell())
    .storeRef(Cell.EMPTY)
    .endCell();
  const meta = beginCell().storeRef(Cell.EMPTY).storeRef(container).endCell();
  return beginCell()
    .storeAddress(A(rootT))
    .storeAddress(A(rootX))
    .storeAddress(A(other))
    .storeRef(Cell.EMPTY)
    .storeRef(Cell.EMPTY)
    .storeRef(Cell.EMPTY)
    .storeRef(meta)
    .endCell();
}
/* Settlement on recorded candidate transactions. Every operation below is an
 * original sandbox capture of the candidate contracts (the loaders' corpora):
 * direct swaps both ways with delivery and refund, the deposits that seed each
 * pool, withdrawals whose T3 payout is retried, and the web's two-pool route
 * through the SwapCoordinator (delivered, refunded by the first pool, and
 * refunded by the second pool after the first executed). */
const LEDGER_OPERATIONS = new Set(['swap', 'lp_deposit', 'lp_withdraw']);
const spotCaptures = currentDlmmSpotOriginals();
const withdrawalCaptures = currentDlmmRecoveryOriginals().map((s: any) => s.capture ?? s);
const routeCaptures = [...currentRouteFixture().cases()].map(({ file, capture }) => ({ ...capture, file }));
const originalHash = (e: CurrentT3TransactionEvidence) => verifyCurrentT3Transaction(e).hash;
const originalLt = (e: CurrentT3TransactionEvidence) => verifyCurrentT3Transaction(e).tx.lt;
const rawTransaction = (e: CurrentT3TransactionEvidence): RawTransaction => decodeOriginalTransaction(Cell.fromBase64(e.transactionBoc), Address.parse(e.account));

/** A route binds both pools and the coordinator's T3 wallet, as the ledger graph does. */
function routeBinding(c: any): CurrentDlmmProofBinding {
  const r = c.request, w = c.binding.wallets, release = c.binding.identity.release;
  const pool = (address: string) => currentDlmmBindingFromManifest(release).pools.find(p => p.pool === address)!;
  return { release, routeWallet: w.coordinatorT3, pools: [
    { ...pool(r.pool), wallets: [w.pay, w.refundT3, w.pool1Pay, w.pool1T3] },
    { ...pool(r.pool2), wallets: [w.refundT3, w.receive, w.pool2T3, w.pool2Receive] }] };
}
/** The archive adapter registers the first pool's wallets; a route needs every bound pool's. */
function ledgerInput(binding: CurrentDlmmProofBinding, owner: string, transactions: CurrentT3TransactionEvidence[]) {
  const input = currentDlmmProjectionFixture({ binding, request: { owner }, transactions });
  for (const p of binding.pools) for (const w of p.wallets) {
    const token = w.root === p.t3.root ? p.t3 : p.x;
    input.wallets.set(w.address, { kind: 'jetton', id: `localnet:jetton:${w.root}`, master: w.root, owner: w.owner, wallet: w.address, decimals: token.decimals, symbol: token.symbol });
    if (w.owner === owner && input.chains.has(w.address)) input.chains.get(w.address)!.role = 'owned_jetton_wallet';
  }
  return input;
}
const projections = new Map<string, ReturnType<typeof projectOwnerLedger>>();
const ledgerOf = (key: string, binding: CurrentDlmmProofBinding, owner: string, transactions: CurrentT3TransactionEvidence[]) => {
  if (!projections.has(key)) projections.set(key, projectOwnerLedger(ledgerInput(binding, owner, transactions)));
  return projections.get(key)!;
};
const spotLedger = (c: any) => ledgerOf(c.file, currentDlmmFixtureBinding(c), c.request.owner, c.completeTransactions);
const routeLedger = (c: any) => ledgerOf(c.file, routeBinding(c), c.request.owner, c.completeTransactions);
function operationEvent(events: LedgerEvent[], bodyHash: string, file: string) {
  const found = events.filter(e => e.settlement?.currentDlmm?.requestBodyHash === bodyHash);
  assert.equal(found.length, 1, `${file}: one ledger event for the request`);
  return found[0];
}
/** Ordinary swaps, deposits and withdrawals are decoded: none carries settlement_not_decoded. */
function decoded(events: LedgerEvent[], file: string) {
  let operations = 0;
  for (const e of events) {
    if (!LEDGER_OPERATIONS.has(e.kind) && !e.settlement?.currentDlmm) continue;
    assert(!e.issues.includes('settlement_not_decoded'), `${file}: ${e.kind} ${e.hash} carries settlement_not_decoded`);
    operations++;
  }
  return operations;
}
const moved = (e: LedgerEvent, direction: 'in' | 'out', root: string) => e.movements
  .filter(m => m.direction === direction && m.asset.kind === 'jetton' && m.asset.master === root)
  .reduce((n, m) => n + BigInt(m.amountRaw ?? 0), 0n).toString();
const legs = (e: LedgerEvent) => e.settlement!.currentDlmm!.cash.map(l => `${l.direction}:${l.root}:${l.amountRaw}`).sort();

/** A direct swap settles from its own originals: paid input out, executed output
 * (or the refunded input) in, fees as the pool logged them. */
async function testSwap() {
  let executed = 0, refunded = 0;
  for (const c of spotCaptures) {
    const r = c.request, b = currentDlmmFixtureBinding(c).pools[0], { events } = await spotLedger(c);
    const e = operationEvent(events, r.bodyHash, c.file), d = e.settlement!.currentDlmm!;
    const pay = r.side === 0 ? b.t3.root : b.x.root, receive = r.side === 0 ? b.x.root : b.t3.root;
    assert.equal(e.kind, 'swap');
    assert.equal(e.settlement!.status, 'confirmed', `${c.file}: ${e.issues}`);
    assert.deepEqual(e.issues, []);
    assert.equal(d.outcome, c.refund ? 'refunded' : 'delivered', `${c.file}: a refunded swap never reads as delivered`);
    assert.equal(d.paidInRaw, r.amountRaw);
    assert.equal(moved(e, 'out', pay), r.amountRaw);
    if (c.refund) {
      assert.equal(moved(e, 'in', pay), r.amountRaw, `${c.file}: the refund returns the paid input`);
      assert.equal(moved(e, 'in', receive), '0');
      assert.equal(d.grossFeeT3Raw, '0');
      refunded++;
    } else {
      assert.equal(moved(e, 'in', receive), c.expectedOutput, `${c.file}: the executed output, not the requested minimum`);
      assert.equal(d.grossFeeT3Raw, c.expectedGrossFeeT3);
      assert.equal(d.protocolFeeT3Raw, c.expectedProtocolFeeT3);
      executed++;
    }
    assert(decoded(events, c.file) >= 3, `${c.file}: the seeding deposits and the swap are ledger operations`);
  }
  assert.equal(executed, 4);
  assert.equal(refunded, 4);
}
/** A swap is final the moment the owner's wallet is credited: the history cut at
 * that credit already confirms it; cut one transaction earlier it is pending. */
async function testImmediateSwapFinalization() {
  const cases = [...spotCaptures.filter(c => /default/.test(c.file) && /spot-0-success|spot-1-refund/.test(c.file)).map(c => ({ c, binding: currentDlmmFixtureBinding(c) })),
    ...routeCaptures.filter(c => c.file === 'route-success-default.json').map(c => ({ c, binding: routeBinding(c) }))];
  assert.equal(cases.length, 3);
  for (const { c, binding } of cases) {
    const r = c.request, full = operationEvent((await ledgerOf(c.file, binding, r.owner, c.completeTransactions)).events, r.bodyHash, c.file);
    const credit = full.settlement!.currentDlmm!.cash.filter(l => l.direction === 'in');
    assert.equal(credit.length, 1, `${c.file}: one payout credit`);
    const at = originalLt(c.completeTransactions.find((t: CurrentT3TransactionEvidence) => originalHash(t) === credit[0].creditTransaction)!);
    const cut = async (keep: (lt: bigint) => boolean) => operationEvent((await projectOwnerLedger(ledgerInput(binding, r.owner,
      c.completeTransactions.filter((t: CurrentT3TransactionEvidence) => keep(originalLt(t)))))).events, r.bodyHash, c.file);
    const credited = await cut(lt => lt <= at);
    assert.equal(credited.settlement!.status, 'confirmed', `${c.file}: final at the credit ${credited.issues}`);
    assert.deepEqual(legs(credited), legs(full));
    const before = await cut(lt => lt < at);
    assert.equal(before.settlement!.status, 'incomplete');
    assert.equal(before.settlement!.currentDlmm!.outcome, 'unresolved');
    assert(before.issues.includes('dlmm_physical_payout_pending'), `${c.file}: ${before.issues}`);
    assert(!before.issues.includes('settlement_not_decoded'));
  }
}
/** The pool's own SWE3 log and the ledger's settlement agree on every swap. */
async function testPoolSettlementEvidence() {
  for (const c of spotCaptures) {
    const r = c.request, { events } = await spotLedger(c), d = operationEvent(events, r.bodyHash, c.file).settlement!.currentDlmm!;
    const pool: RawTransaction[] = c.completeTransactions.filter((t: CurrentT3TransactionEvidence) => t.account === r.pool).map(rawTransaction);
    const trades = pool.map(t => readDlmmPoolTrade(r.pool, t)).filter((t): t is DlmmPoolTrade => t !== null && t.queryId === r.queryId && t.origin === r.owner);
    if (c.refund) { assert.equal(trades.length, 0, `${c.file}: a refund is no trade`); continue; }
    assert.equal(trades.length, 1, c.file);
    const [t] = trades, b = currentDlmmFixtureBinding(c).pools[0];
    assert.equal(t.amountInRaw, d.paidInRaw);
    assert.equal(t.amountOutRaw, r.side === 0 ? d.paidOutXRaw : d.paidOutT3Raw);
    assert.equal(t.grossFeeT3Raw, d.grossFeeT3Raw);
    assert.equal(t.protocolFeeT3Raw, d.protocolFeeT3Raw);
    assert.equal(d.cash.find(l => l.direction === 'in')!.root, r.side === 0 ? b.x.root : b.t3.root);
  }
}
/** Settlement is proved only from the exact original pool and wallet states:
 * without the archived boundaries, or against another pool code, nothing settles. */
async function testAuthenticPoolSettlementEvidence() {
  for (const c of spotCaptures.filter(c => /^spot-[01]-success-default/.test(c.file))) {
    const r = c.request, binding = currentDlmmFixtureBinding(c), input = ledgerInput(binding, r.owner, c.completeTransactions);
    const unarchived = await projectOwnerLedger({ ...input, stateAt: async () => null });
    assert(!unarchived.events.some(e => e.settlement?.currentDlmm && e.settlement.status === 'confirmed'), `${c.file}: no archive, no settlement`);
    const otherCode = { ...binding, release: { ...binding.release, templates: { ...binding.release.templates, DlmmPool: '0'.repeat(64) } } };
    const pinned = await projectOwnerLedger(ledgerInput(otherCode, r.owner, c.completeTransactions));
    const e = operationEvent(pinned.events, r.bodyHash, c.file);
    assert.equal(e.settlement!.status, 'incomplete');
    assert.equal(e.settlement!.currentDlmm!.outcome, 'unresolved');
    assert(!e.issues.includes('settlement_not_decoded'));
  }
}
/** Candles print what each pool executed, the same amounts the ledger settled;
 * refunds and requested minimums never enter a candle. */
async function testCandlePoolEvidenceConsumer() {
  const config = { ...loadConfig(), network: 'localnet' as const, responseCacheEnabled: false };
  const unavailable = async (): Promise<never> => { throw Error('Unexpected source request'); };
  const source = fixtureChainSource({ network: 'localnet', head: unavailable, getAccountState: unavailable, getTransactions: unavailable,
    runGetMethod: unavailable, walletBalance: unavailable, jettonMetadata: unavailable, close: async () => {} });
  const candles = async (pool: string, transactions: CurrentT3TransactionEvidence[], decimals: number) => {
    const rows = transactions.filter(t => t.account === pool).map(rawTransaction).sort((a, b) => BigInt(a.lt) < BigInt(b.lt) ? 1 : -1);
    const store = new MemoryStore(config);
    store.addTransactions(pool, rows.map(row => classifyTransaction(pool, row, opcodes)));
    store.setBalance(pool, { address: pool, balance: '0', lastTxLt: rows[0].lt, lastTxHash: rows[0].hash, updatedAt: Date.now() });
    store.markHistoryComplete(pool);
    const result = await new IndexerService(config, store, source, opcodes, []).getMarketCandles('spot:X-T3', pool, { assetDecimals: decimals, quoteDecimals: 9, interval: '1d' });
    return result.candles;
  };
  const decimal = (raw: string, decimals: number) => Number(BigInt(raw)) / 10 ** decimals;
  const close = (a: number, b: number) => assert(Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b)), `${a} != ${b}`);
  // Each capture's pool history: every delivered swap is one trade at its executed amounts.
  for (const c of spotCaptures.filter(c => /default/.test(c.file))) {
    const r = c.request, b = currentDlmmFixtureBinding(c).pools[0], { events } = await spotLedger(c);
    const swaps = events.filter(e => e.kind === 'swap' && e.settlement?.currentDlmm?.pool === r.pool).map(e => e.settlement!.currentDlmm!);
    const delivered = swaps.filter(d => d.outcome === 'delivered');
    if (c.refund) assert(swaps.some(d => d.outcome === 'refunded'), `${c.file}: the refunded swap is settled as a refund`);
    const executed = delivered.map(d => d.side === 0 ? { base: decimal(d.paidOutXRaw, b.x.decimals), quote: decimal(d.paidInRaw, 9) } : { base: decimal(d.paidInRaw, b.x.decimals), quote: decimal(d.paidOutT3Raw, 9) });
    const printed = await candles(r.pool, c.completeTransactions, b.x.decimals);
    assert.equal(printed.reduce((n, k) => n + k.tradeCount, 0), delivered.length, `${c.file}: one trade per delivered swap, none for refunds`);
    close(printed.reduce((n, k) => n + k.volumeBase, 0), executed.reduce((n, t) => n + t.base, 0));
    close(printed.reduce((n, k) => n + k.volumeQuote, 0), executed.reduce((n, t) => n + t.quote, 0));
    assert.equal(printed.at(-1)!.close, executed.at(-1)!.quote / executed.at(-1)!.base, `${c.file}: the close is the executed price`);
    // The direct requests ask for a minimum of one atomic unit; candles never print it.
    assert(executed.every(t => t.quote / t.base !== decimal('1', 9) / decimal('1', b.x.decimals)));
  }
  // A route prints one trade in each pool it executed in, at the hop's amounts.
  for (const c of routeCaptures.filter(c => /default/.test(c.file))) {
    const r = c.request, binding = routeBinding(c), d = operationEvent((await routeLedger(c)).events, r.bodyHash, c.file).settlement!.currentDlmm!;
    for (const [index, pool] of [r.pool, r.pool2].entries()) {
      const hop = d.route!.hops[index], x = binding.pools[index].x;
      const all: DlmmPoolTrade[] = c.completeTransactions.filter((t: CurrentT3TransactionEvidence) => t.account === pool).map(rawTransaction)
        .map((t: RawTransaction) => readDlmmPoolTrade(pool, t)).filter((t: DlmmPoolTrade | null): t is DlmmPoolTrade => t !== null);
      assert.equal((await candles(pool, c.completeTransactions, x.decimals)).reduce((n, k) => n + k.tradeCount, 0), all.length, `${c.file}: candles print every executed trade of pool ${index + 1}`);
      const trades = all.filter(t => t.queryId === d.queryId && t.origin === (index === 0 ? r.owner : r.coordinator));
      if (!hop || hop.status !== 'executed') { assert.equal(trades.length, 0, `${c.file}: no trade where the route did not execute`); continue; }
      assert.equal(trades.length, 1, `${c.file}: hop ${index + 1}`);
      assert.equal(trades[0].amountInRaw, hop.amountInRaw);
      assert.equal(trades[0].amountOutRaw, hop.amountOutRaw);
    }
  }
}
/** The deposits that seed each pool are confirmed with their share movements. */
async function testDeposit() {
  let deposits = 0;
  for (const c of [...spotCaptures, ...withdrawalCaptures]) {
    const binding = currentDlmmFixtureBinding(c), { events } = await ledgerOf(c.file, binding, c.request.owner, c.completeTransactions);
    for (const e of events.filter(e => e.kind === 'lp_deposit')) {
      const d = e.settlement!.currentDlmm!;
      assert.equal(e.settlement!.status, 'confirmed', `${c.file}: ${e.issues}`);
      assert.deepEqual(e.issues, []);
      assert.equal(d.outcome, 'accepted');
      assert.equal(moved(e, 'out', d.side === 0 ? binding.pools[0].t3.root : binding.pools[0].x.root), d.paidInRaw);
      assert(d.shares.length > 0 && d.shares.every(s => BigInt(s.deltaRaw) > 0n), `${c.file}: shares minted`);
      assert(e.movements.some(m => m.asset.kind === 'lp_position' && m.direction === 'in'));
      deposits++;
    }
  }
  assert.equal(deposits, 2 * (spotCaptures.length + withdrawalCaptures.length));
}
/** A withdrawal is confirmed once both payouts are credited (here after the
 * protected T3 wallet retried its delivery) and stays pending, never undecoded,
 * while the T3 payout waits for the owner's retry. */
async function testWithdrawal() {
  const stages: Record<string, number> = {};
  for (const c of withdrawalCaptures) {
    const binding = currentDlmmFixtureBinding(c), { events } = await ledgerOf(c.file, binding, c.request.owner, c.completeTransactions);
    const e = operationEvent(events, c.request.bodyHash, c.file), d = e.settlement!.currentDlmm!, p = binding.pools[0];
    assert.equal(e.kind, 'lp_withdraw');
    assert(d.shares.length > 0 && d.shares.every(s => BigInt(s.deltaRaw) < 0n), `${c.file}: shares burned`);
    assert.equal(moved(e, 'in', p.x.root), d.paidOutXRaw);
    assert.equal(moved(e, 'in', p.t3.root), d.paidOutT3Raw);
    const stage = c.file.replace(/^remove-retry-|-(default|x6)\.json$/g, '');
    if (stage === 'delivered') {
      assert.equal(e.settlement!.status, 'confirmed', `${c.file}: ${e.issues}`);
      assert.deepEqual(e.issues, []);
      assert.equal(d.outcome, 'delivered');
      assert(BigInt(d.paidOutT3Raw) > 0n && BigInt(d.paidOutXRaw) > 0n);
    } else {
      assert.equal(e.settlement!.status, 'incomplete');
      assert.deepEqual(e.issues, ['dlmm_physical_payout_pending']);
      assert(BigInt(d.pendingOutT3Raw) > 0n, `${c.file}: the T3 payout is still owed`);
    }
    decoded(events, c.file);
    stages[stage] = (stages[stage] ?? 0) + 1;
  }
  assert.deepEqual(stages, { 'before-mark': 2, delivered: 2, marked: 2 });
}
/** The web's coordinator route settles hop by hop: delivered (X out, Y in),
 * refunded by the first pool (X back), or partly executed: the first pool
 * executed and the second refunded, so the owner holds the intermediate T3. */
async function testRoutedSwap() {
  const stages: Record<string, number> = {};
  for (const c of routeCaptures) {
    const r = c.request, binding = routeBinding(c), [first, second] = binding.pools, { events } = await routeLedger(c);
    const e = operationEvent(events, r.bodyHash, c.file), d = e.settlement!.currentDlmm!, route = d.route!;
    assert.equal(e.kind, 'swap');
    assert.equal(e.settlement!.status, 'confirmed', `${c.file}: ${e.issues}`);
    assert.deepEqual(e.issues, []);
    assert.equal(route.coordinator, binding.release.contracts.SwapCoordinator!.address);
    assert.equal(route.pool2, r.pool2);
    assert.equal(d.paidInRaw, c.expected.amountIn);
    assert.equal(moved(e, 'out', first.x.root), c.expected.amountIn);
    const hop1 = route.hops[0];
    assert.equal(hop1.pool, r.pool);
    if (c.mode === 'first-refund') {
      assert.equal(route.stage, 'first-refunded');
      assert.equal(d.outcome, 'refunded');
      assert.equal(route.hops.length, 1);
      assert.equal(hop1.status, 'refunded');
      assert.deepEqual(legs(e), [`in:${first.x.root}:${c.expected.refund}`, `out:${first.x.root}:${c.expected.amountIn}`].sort());
    } else {
      assert.equal(hop1.status, 'executed');
      assert.equal(hop1.amountOutRaw, c.expected.intermediate);
      const hop2 = route.hops[1];
      assert.equal(hop2.pool, r.pool2);
      assert.equal(hop2.amountInRaw, c.expected.intermediate);
      if (c.mode === 'second-refund') {
        assert.equal(route.stage, 'second-refunded');
        assert.equal(d.outcome, 'refunded', `${c.file}: a partly executed route never reads as delivered`);
        assert.equal(hop2.status, 'refunded');
        assert.equal(d.paidOutT3Raw, c.expected.refund);
        assert.deepEqual(legs(e), [`in:${second.t3.root}:${c.expected.refund}`, `out:${first.x.root}:${c.expected.amountIn}`].sort());
        assert.equal(d.grossFeeT3Raw, hop1.grossFeeT3Raw);
      } else {
        assert.equal(c.mode, 'success');
        assert.equal(route.stage, 'delivered');
        assert.equal(d.outcome, 'delivered');
        assert.equal(hop2.status, 'executed');
        assert.equal(hop2.amountOutRaw, c.expected.amountOut);
        assert.equal(moved(e, 'in', second.x.root), c.expected.amountOut);
        assert.deepEqual(legs(e), [`in:${second.x.root}:${c.expected.amountOut}`, `out:${first.x.root}:${c.expected.amountIn}`].sort());
        assert.equal(d.grossFeeT3Raw, String(BigInt(hop1.grossFeeT3Raw) + BigInt(hop2.grossFeeT3Raw)));
      }
    }
    // Without the coordinator's T3 wallet the route cannot be proved and never settles.
    const unbound = operationEvent((await projectOwnerLedger(ledgerInput({ ...binding, routeWallet: undefined }, r.owner, c.completeTransactions))).events, r.bodyHash, c.file);
    if (c.mode !== 'first-refund') assert.equal(unbound.settlement!.status, 'incomplete', c.file);
    decoded(events, c.file);
    stages[route.stage] = (stages[route.stage] ?? 0) + 1;
  }
  assert.deepEqual(stages, { delivered: 3, 'first-refunded': 3, 'second-refunded': 3 });
}
/** The ledger graph finds the route's second pool and the coordinator's T3
 * wallet from the owner's own SWP3 request, at the recorded final head. */
async function testRouteDiscovery() {
  for (const c of routeCaptures.filter(c => /default/.test(c.file))) {
    const r = c.request, w = c.binding.wallets, release = c.binding.identity.release, binding = routeBinding(c);
    const f = currentDlmmMarketGraphFixture({ ...c, binding: { ...c.binding, identity: { ...c.binding.identity, pool: r.pool } } });
    const input = ledgerInput(binding, r.owner, f.evidence);
    const identities = { resolve: async (a: string) => input.wallets.get(a) ?? null, known: async () => null,
      reader: createJettonWalletReader({ source: f.source, tokens: release.tokens.map((t: any) => ({ master: t.root, masterCodeHash: t.masterCodeHash, walletCodeHash: t.walletCodeHash })) }) } as unknown as WalletIdentityStore;
    const build = () => new LedgerGraphBuilder('localnet', f.source, f.ledger.store as PostgresLedgerStore, [], undefined, identities, f.ledger.refreshDependency.bind(f.ledger), 256,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, [], [], undefined, undefined, currentDlmmBindingFromManifest(release))
      .build(r.owner, f.dependencies.find((d: any) => d.account === r.owner)!.generation, { boundary: f.adapter.head });
    const found = await build();
    assert.deepEqual(found.issues, [], c.file);
    assert.deepEqual(found.currentDlmmBinding!.pools.map(p => p.pool).sort(), [r.pool, r.pool2].sort());
    assert.deepEqual(found.currentDlmmBinding!.routeWallet, w.coordinatorT3);
    assert(found.chains.has(r.coordinator) && found.chains.has(w.coordinatorT3.address), `${c.file}: coordinator evidence loaded`);
    const route = decodeCurrentDlmmOperations(r.owner, found.currentDlmmBinding!, f.evidence).find(o => o.request.bodyHash === r.bodyHash)!.economics;
    assert.equal(route.route?.stage, { success: 'delivered', 'first-refund': 'first-refunded', 'second-refund': 'second-refunded' }[c.mode as string]);
    f.control.getterOutage = true;
    const outage = await build();
    f.control.getterOutage = false;
    assert(outage.issues.includes('dlmm_current_discovery_unavailable'));
    assert.notEqual(decodeCurrentDlmmOperations(r.owner, outage.currentDlmmBinding!, f.evidence).find(o => o.request.bodyHash === r.bodyHash)?.economics.outcome, 'delivered');
  }
}

async function testTransfersAndDedup() {
  const f = fixture();
  const q = 12n,
    amount = 123456789012345678901234n;
  payerLeg(f, 10, q, amount, rootT, Cell.EMPTY, other);
  const event = (await projectOwnerLedger(f)).events.find((e) =>
    e.movements.some((m) => m.asset.kind === 'jetton')
  )!;
  assert.equal(event.settlement?.status, 'confirmed');
  assert.equal(
    event.movements.find((m) => m.asset.kind === 'jetton')?.amountRaw,
    amount.toString()
  );
  const hop = f.chains.get(ownedT)!.transactions[0].outMessages[0];
  hop.createdLt = undefined;
  f.chains.get(otherT)!.transactions[0].inMessage = { ...hop };
  assert(
    !(await projectOwnerLedger(f)).events
      .flatMap((e) => e.movements)
      .some((m) => m.asset.kind === 'jetton' && m.direction === 'out'),
    'unlinked messages cannot prove a debit'
  );
  const typed = fixture(),
    wire = message(
      poolT,
      ownedT,
      11,
      internal(q, 100n, pool, poolT, Cell.EMPTY, true)
    );
  const typedRequest = (lt: number, value = 100n) =>
    message(
      pool,
      poolT,
      lt,
      transfer(
        q,
        value,
        owner,
        pool,
        Cell.EMPTY,
        beginCell().storeUint(0x4a535454, 32).endCell()
      )
    );
  tx(typed, poolT, 10, typedRequest(1), [wire]);
  tx(typed, ownedT, 20, wire);
  const replay = { ...wire, createdLt: '31' };
  tx(typed, poolT, 30, typedRequest(21), [replay]);
  tx(typed, ownedT, 40, replay);
  const events = (await projectOwnerLedger(typed)).events;
  assert.equal(
    events.flatMap((e) => e.movements).filter((m) => m.asset.kind === 'jetton')
      .length,
    1,
    'typed accepted settlement replay credits only once'
  );
  assert.equal(
    events[0].totalFeesRaw,
    '200',
    'duplicate replay still contributes its real processing fees'
  );
  const bad = {
    ...wire,
    createdLt: '51',
    body: internal(q, 101n, pool, poolT, Cell.EMPTY, true)
      .toBoc()
      .toString('base64'),
  };
  tx(typed, poolT, 50, typedRequest(41, 101n), [bad]);
  tx(typed, ownedT, 60, bad);
  assert(
    (await projectOwnerLedger(typed)).events.some((e) =>
      e.issues.includes('jetton_replay_conflict')
    )
  );
  const unknown = fixture();
  unknown.wallets.clear();
  const n = message(
    otherT,
    owner,
    11,
    notify(q, amount, other, otherT, Cell.EMPTY)
  );
  tx(unknown, owner, 20, n);
  assert.equal(
    (await projectOwnerLedger(unknown)).events[0].movements.find(
      (m) => m.asset.kind === 'unknown'
    )?.amountRaw,
    amount.toString(),
    'unresolved identity retains exact receipt amount'
  );
  const standard = beginCell()
    .storeUint(INTERNAL, 32)
    .storeUint(q, 64)
    .storeCoins(amount)
    .storeAddress(A(other))
    .storeAddress(A(other))
    .storeCoins(0)
    .storeBit(false)
    .endCell();
  assert.equal(
    tokenWire(message(otherT, ownedT, 100, standard))?.amountRaw,
    amount.toString(),
    'standard external TEP74 remains a supported distinct wire format'
  );
}
async function testArchive() {
  const zeroHash = '0'.repeat(64);
  const emptySource = fixtureChainSource({
    head: async () => ({seqno: 100}),
    getAccountStateAtSeqno: async (_account: string, seqno: number) => seqno < 40
      ? {balance: '0', accountState: 'uninitialized', lastTxLt: '0', lastTxHash: zeroHash}
      : {balance: '1', accountState: 'active', lastTxLt: '10', lastTxHash: hash(10)},
  });
  assert.equal((await findTransactionState(emptySource, pool, {lt: '0', hash: zeroHash}))?.seqno, 39,
    'First credit uses the last authenticated transaction-free block');
  assert.equal(await findTransactionState(emptySource, pool, {lt: '0', hash: hash(1)}), null, 'Nonzero first-transaction hash is rejected');
  assert.equal(await findTransactionState(fixtureChainSource({...emptySource, getAccountStateAtSeqno: async () =>
    ({balance: '0', accountState: 'active', lastTxLt: '0', lastTxHash: zeroHash})}), pool, {lt: '0', hash: zeroHash}), null,
    'An active zero-cursor state cannot establish an undeployed wallet');
  assert.equal(await findTransactionState(fixtureChainSource({...emptySource, getAccountStateAtSeqno: async () =>
    ({balance: '0', accountState: 'uninitialized'})}), pool, {lt: '0', hash: zeroHash}), null,
    'Missing history metadata does not establish absence');
  assert.throws(() => readDlmmLiquidityState(positionData(9007199254740993n).toBoc().toString('base64')), 'A partial position cell is not the current DLMM layout');
  const source = fixtureChainSource({
    head: async () => ({ seqno: 100 }),
    getAccountStateAtSeqno: async (_account: string, seqno: number) => ({
      balance: '0',
      lastTxLt: seqno < 40 ? '10' : seqno < 80 ? '20' : '30',
      lastTxHash: hash(seqno < 40 ? 10 : seqno < 80 ? 20 : 30),
    }),
  });
  assert.equal(
    (await findTransactionState(source, pool, { lt: '20', hash: hash(20) }))
      ?.seqno,
    40
  );
  assert.equal(
    await findTransactionState(source, pool, { lt: '21', hash: hash(21) }),
    null,
    'intrablock intermediate transactions have no fabricated state'
  );
  assert.equal(
    await findTransactionState(source, pool, { lt: '20', hash: hash(99) }),
    null,
    'LT without exact account-state transaction hash cannot prove a delta'
  );
}

async function main() {
  await testSwap();
  await testImmediateSwapFinalization();
  await testPoolSettlementEvidence();
  await testAuthenticPoolSettlementEvidence();
  await testCandlePoolEvidenceConsumer();
  await testDeposit();
  await testWithdrawal();
  await testRoutedSwap();
  await testRouteDiscovery();
  await testTransfersAndDedup();
  await testArchive();
  console.log('ledger settlement on recorded candidate swaps, routes, deposits and withdrawals, replay deduplication and archive provenance tests passed');
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

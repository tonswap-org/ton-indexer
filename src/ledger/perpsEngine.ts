/* The one reader of the stage-1 Perps engine: its storage (contracts/perps/engine_types.tolk, engine_state.tolk), its
 * commands, its PXEV events (engine_commit.tolk, controller.tolk), its oracle echoes (engine_echo.tolk) and the oracle
 * evidence it consumes (shared/oracle/evidence.tolk). The ledger, the evidence runtime and the pending-order tracker
 * all read through here; nothing else in the indexer parses these cells.
 *
 * Every reader throws on a cell the contracts could not have written. A caller that must not throw reports the
 * failure (see `readPerpsEvents`); it never treats an unreadable cell as an absent one. */
import { Address, beginCell, Cell, Dictionary, type Slice } from '@ton/core';
import { validJettonWalletProfile } from '../config/runtimeManifest';
import { readDebtJournal } from '../runtime/currentOwedState';

export const PERPS_OP = {
  open: 0x50584f50, increase: 0x50584d44, addMargin: 0x5058414d,
  removeMargin: 0x5058524d, close: 0x5058434c, funding: 0x50584643,
  fill: 0x50584649, fundDeposit: 0x50584644, activity: 0x50584143,
  refresh: 0x50524653, expire: 0x5045584f, liquidate: 0x504c4951,
  resync: 0x50585253, settleRetry: 0x52565253, event: 0x50584556,
  list: 0x50584c53, reclaim: 0x50585243,
  oracleQuery: 0x4f515259, oracleDepthQuery: 0x4f514450, oracleResult: 0x4f524553, riskTargetAnswer: 0x52565441,
} as const;
/** The margin ladder in leverage bps. Positions, pending terms, ceilings and the fee table name a level by its index. */
export const PERPS_LADDER_BPS = [10000, 20000, 30000, 50000, 100000] as const;
export const PERPS_LEVELS = PERPS_LADDER_BPS.length;
/** PXEV kinds. Kind 10 is not emitted by the stage-1 engine. */
export const PERPS_EVENT = { open: 1, increase: 2, addMargin: 3, removeMargin: 4, close: 5, liquidation: 6, funding: 7, refusal: 8,
  settled: 9, settlementNotApplied: 11, fundDeposit: 12, controller: 13, listed: 14, reclaimed: 15 } as const;
export const PERPS_REASON = { ok: 0, badTerms: 1, margin: 2, limit: 3, cap: 4, liquidatable: 5, busy: 6, stale: 7, oracle: 8, funding: 9,
  capacity: 10, level: 11, void: 12 } as const;
/** What a controller event's reason records when it is not a level change (0). */
export const PERPS_FAIL = { unpriced: 1, unliquidated: 2, fill: 3, draw: 4 } as const;
export const PERPS_ECHO = { pending: 1, exit: 2, liquidate: 3, refresh: 4, funding: 5, remove: 6, sweep: 7, fill: 8, list: 9 } as const;
/** Two-step entries (contracts/perps/fill_rule.tolk): an order accepted on evidence served at `servedAt` fills at the
 * short window ending `servedAt + delay`; an uncovered window is retried once `retry` seconds later; a completion that
 * leaves more than `grace` after the fill second is a liveness failure; PEXO completes from `expiry` after the fill
 * second; and a pool cannot serve a second more than `reach` seconds old, so the order is void from then. */
export const PERPS_FILL = { delay: 302, retry: 300, grace: 600, expiry: 600, reach: 16000, replyTtl: 60 } as const;
export const PERPS_GLOBAL_OI_CAP = 22_500_000_000n;
/** Governance registers markets below `listedFirst`; a listing numbers markets from it up and never reuses an id. The
 * engine holds at most `cap` markets at once. */
export const PERPS_MARKETS = { listedFirst: 1000, cap: 1024 } as const;
const COINS_LIMIT = 1n << 120n, OI_LANE = 51n, OI_MASK = (1n << OI_LANE) - 1n;

export const perpsContractError = (message: string) => new Error('Current Perps ledger: ' + message);
const fail = (message: string): never => { throw perpsContractError(message); };
const ordinary = (c: Cell) => c.isExotic ? fail('Exotic Perps cell') : c.beginParse();
const address = (s: Slice) => { const a = s.loadAddress(); return a.workChain === 0 ? a : fail('Perps requires a basechain identity'); };
const finish = <T>(s: Slice, value: T): T => { s.endParse(); return value; };
/** Activity (PXAC) market ids that name no market: they rotate over governance's markets and over the listed ones. */
export const PERPS_ROTATE = { governed: 0, listed: 0xffffffff } as const;
/** A market id is a uint32 other than the two rotation ids: the engine's market dictionary is keyed by it. */
export const perpsMarketId = (n: number) => Number.isInteger(n) && n >= 1 && n < PERPS_ROTATE.listed ? n : fail('Invalid Perps market');
export function perpsLevelOf(leverageBps: number): number {
  const level = PERPS_LADDER_BPS.indexOf(leverageBps as typeof PERPS_LADDER_BPS[number]);
  return level >= 0 ? level : fail('Leverage is not a ladder level');
}
const level = (n: number) => n < PERPS_LEVELS ? n : fail('Invalid Perps level');

export type PerpsTrade = {
  kind: 'open' | 'increase' | 'addMargin' | 'removeMargin' | 'close' | 'funding';
  queryId: bigint; marketId: number; deadline: number; gen?: bigint;
  size?: bigint; limit?: bigint; leverage?: number; amount?: bigint;
};
const TRADE_KINDS = ['open', 'increase', 'addMargin', 'removeMargin', 'close', 'funding'] as const;
export function decodePerpsTrade(body: Cell): PerpsTrade {
  const s = ordinary(body), op = s.loadUint(32), kind = TRADE_KINDS.find(k => PERPS_OP[k] === op);
  if (!kind) return fail('Unknown current Perps command');
  const trade: PerpsTrade = { kind, queryId: s.loadUintBig(64), marketId: perpsMarketId(s.loadUint(32)), deadline: 0 };
  if (kind !== 'open') { trade.gen = s.loadUintBig(64); trade.deadline = s.loadUint(32); }
  if (kind === 'open' || kind === 'increase' || kind === 'close') { trade.size = s.loadIntBig(128); trade.limit = s.loadCoins(); }
  if (kind === 'open') { trade.leverage = s.loadUint(32); trade.deadline = s.loadUint(32); }
  if (kind === 'removeMargin') trade.amount = s.loadCoins();
  return finish(s, trade);
}
/** PXFI: anyone completes the owner's accepted order in a market once its fill second has passed. */
export function decodePerpsFill(body: Cell) {
  const s = ordinary(body); if (s.loadUint(32) !== PERPS_OP.fill) fail('Not a Perps fill');
  return finish(s, { queryId: s.loadUintBig(64), owner: address(s), marketId: perpsMarketId(s.loadUint(32)) });
}

export const perpsPositionKey = (owner: Address, id: number) => BigInt('0x' + beginCell().storeAddress(owner).storeUint(perpsMarketId(id), 32).endCell().hash().toString('hex'));
export function decodePerpsPosition(c: Cell, positionKey?: bigint) {
  const s = ordinary(c), gen = s.loadUintBig(64), lvl = level(s.loadUint(8)), size = s.loadIntBig(128), margin = s.loadCoins(),
    entryNotional = s.loadCoins(), lastFundingIndex = s.loadIntBig(128), p = ordinary(s.loadRef());
  // PxPosition.holder is Cell<PxHolder>?: always stored, and present while the position is live.
  const holder = s.loadMaybeRef();
  if (!holder && size !== 0n) fail('Live Perps position lacks its holder');
  if (holder) {
    const identity = ordinary(holder), key = perpsPositionKey(address(identity), identity.loadUint(32));
    identity.endParse();
    if (positionKey !== undefined && positionKey !== key) fail('Perps holder differs from its position key');
  }
  return finish(s, { gen, level: lvl, size, margin, entryNotional, lastFundingIndex,
    counterparty: finish(p, { reserved: p.loadCoins(), pendingFunding: p.loadCoins(), collectedLoss: p.loadCoins(), remainingEntitlement: p.loadCoins() }) });
}
export type PerpsPosition = ReturnType<typeof decodePerpsPosition>;
/** The owner and market a live position's own cell names. */
export function decodePerpsHolder(c: Cell) {
  const s = ordinary(c); s.skip(64 + 8 + 128); s.loadCoins(); s.loadCoins(); s.skip(128); s.loadRef();
  const holder = s.loadMaybeRef(); if (!holder) return null;
  const h = ordinary(holder); return finish(h, { owner: address(h), marketId: perpsMarketId(h.loadUint(32)) });
}

/** One side's committed entry notional by ladder level: five 51-bit lanes in one uint255, 1x in the lowest. */
export type PerpsLevelOi = [bigint, bigint, bigint, bigint, bigint];
const lanes = (packed: bigint) => [0n, 1n, 2n, 3n, 4n].map(i => (packed >> (OI_LANE * i)) & OI_MASK) as PerpsLevelOi;
export const perpsSideOi = (oi: PerpsLevelOi) => oi.reduce((sum, lane) => sum + lane, 0n);
function params(c: Cell) {
  const p = ordinary(c), v = finish(p, { depthUnit: p.loadCoins(), oiCap: p.loadCoins(), impactAlpha: p.loadIntBig(128), impactBeta: p.loadIntBig(128),
    ceiling: p.loadUint(8), maintenanceBps: p.loadUint(32), fundingCapBps: p.loadUint(32), stressGapBps: p.loadUint(16), horizon: p.loadUint(32),
    sigmaMultiple: p.loadUint(16), costBps: p.loadUint(16) });
  // px_params_valid (contracts/perps/engine_math.tolk).
  if (v.depthUnit <= 0n || v.oiCap > PERPS_GLOBAL_OI_CAP || v.impactAlpha < 0n || v.impactAlpha > 10_000n || v.impactBeta < 0n || v.impactBeta > 10_000n
    || v.ceiling >= PERPS_LEVELS || v.maintenanceBps < 1 || v.maintenanceBps > 20_000 || v.fundingCapBps < 1 || v.fundingCapBps > 1000
    || v.stressGapBps < 1 || v.stressGapBps > 10_000 || v.horizon < 1 || v.horizon > 86_400 || v.sigmaMultiple < 1 || v.sigmaMultiple > 100
    || v.costBps > 10_000) fail('Invalid current Perps market parameters');
  return v;
}
function risk(c: Cell) {
  const r = ordinary(c);
  return finish(r, { allowed: level(r.loadUint(8)), allowedBy: r.loadUint(8), droppedAt: r.loadUint(32), raisedAt: r.loadUint(32), failedAt: r.loadUint(32), failure: r.loadUint(8),
    varianceDay: r.loadUintBig(64), varianceWeek: r.loadUintBig(64), observedAt: r.loadUint(32),
    // When the pool was first seen unpriced while the market was exposed, with no priced reply since; 0 otherwise.
    unpricedSince: r.loadUint(32), observedPrice: r.loadCoins(),
    unsafeSince: r.loadUint(32), unsafeKey: r.loadUintBig(256), draw: r.loadCoins(), liquidations: r.loadUint(32), shortfalls: r.loadUint(32),
    overshootLast: r.loadUint(16), overshootMax: r.loadUint(16), overshootWide: r.loadUint(32) });
}
export function decodePerpsMarket(c: Cell) {
  const s = ordinary(c), pool = address(s), p = s.loadRef(), t = ordinary(s.loadRef()), f = ordinary(s.loadRef()), r = s.loadRef();
  return finish(s, { pool, params: params(p),
    // `orders` counts the market's orders from request to commit or refusal; `activeAt` is the last time it had open
    // interest or accepted notional (its listing time until then).
    totals: finish(t, { pending: t.loadCoins(), long: lanes(t.loadUintBig(255)), short: lanes(t.loadUintBig(255)), orders: t.loadUint(16), activeAt: t.loadUint(32),
      // The parts of `pending` at 5x and 10x by side, which the fund's target covers too.
      pendingHighLong: t.loadCoins(), pendingHighShort: t.loadCoins() }),
    funding: finish(f, { index: f.loadIntBig(128), remainder: f.loadIntBig(64), rate: f.loadIntBig(64), accruedAt: f.loadUintBig(64), observedAt: f.loadUintBig(64), validUntil: f.loadUintBig(64), sweepFrom: f.loadUintBig(256) }),
    risk: risk(r) });
}
export type PerpsMarket = ReturnType<typeof decodePerpsMarket>;
const marketCells = new WeakMap<Cell, PerpsMarket>();
/** `decodePerpsMarket`, once per market cell: an engine transaction rewrites one market and shares every other. */
const readMarket = (c: Cell) => { let m = marketCells.get(c); if (!m) { m = decodePerpsMarket(c); marketCells.set(c, m); } return m; };
const sideTarget = (oi: PerpsLevelOi, accepted: bigint, p: PerpsMarket['params']) => { const n = (oi[3] + oi[4] + accepted) * BigInt(Math.max(p.stressGapBps - p.maintenanceBps, 0)); return (n + 9_999n) / 10_000n; };
/** The insurance fund's target for one market: its worse side's 5x and 10x notional, open and accepted, times the
 * stress gap beyond maintenance (px_market_target). */
export const perpsMarketTarget = (totals: PerpsMarket['totals'], p: PerpsMarket['params']) => { const long = sideTarget(totals.long, totals.pendingHighLong, p), short = sideTarget(totals.short, totals.pendingHighShort, p); return long > short ? long : short; };
/** What the market may draw from the fund for losses beyond margins: the target of its open interest alone (px_draw_limit). */
export const perpsDrawLimit = (totals: PerpsMarket['totals'], p: PerpsMarket['params']) => perpsMarketTarget({ ...totals, pendingHighLong: 0n, pendingHighShort: 0n }, p);

export function decodePerpsPending(c: Cell) {
  const s = ordinary(c), entry = { owner: address(s), marketId: perpsMarketId(s.loadUint(32)), queryId: s.loadUintBig(64), nonce: s.loadUintBig(64),
    requestedAt: s.loadUint(32), kind: s.loadUint(8), deposit: s.loadCoins(), kept: s.loadCoins() }, t = ordinary(s.loadRef());
  const terms = finish(t, { gen: t.loadUintBig(64), deadline: t.loadUint(32), size: t.loadIntBig(128), limit: t.loadCoins(), level: level(t.loadUint(8)) });
  const fill = { fillAt: s.loadUint(32), sentAt: s.loadUint(32), retried: s.loadBit(), notional: s.loadCoins() }, saved = s.loadMaybeRef(), r = saved ? ordinary(saved) : null;
  const reservation = r ? finish(r, { servedAt: r.loadUintBig(64), price: r.loadCoins(), index: r.loadIntBig(128), basisNotional: r.loadCoins(), basisReserved: r.loadCoins(), targetNotional: r.loadCoins(), targetReserved: r.loadCoins() }) : null;
  // Kind 1 opens a position, kind 2 increases one.
  if (entry.kind !== 1 && entry.kind !== 2) fail('Invalid Perps pending kind');
  return finish(s, { ...entry, terms, ...fill, reservation });
}
export type PerpsPending = ReturnType<typeof decodePerpsPending>;
/** What PEXO or the sweep does with an order at `now` (px_due, contracts/perps/engine_flow.tolk). This is the time rule
 * only: a due order whose escrow no longer pays its completion expires with a full refund instead, which depends on
 * the network's prices at that moment and is left to the engine. */
export function perpsPendingDue(p: PerpsPending, now: number): 'nothing' | 'expire' | 'fill' | 'void' {
  if (p.reservation) return BigInt(now) > p.reservation.servedAt + BigInt(PERPS_FILL.replyTtl) ? 'expire' : 'nothing';
  if (p.fillAt === 0) return now >= p.requestedAt + PERPS_FILL.replyTtl ? 'expire' : 'nothing';
  if (p.sentAt !== 0) return now > p.sentAt + PERPS_FILL.replyTtl ? 'expire' : 'nothing';
  if (now > p.fillAt + PERPS_FILL.reach) return 'void';
  return now >= p.fillAt ? 'fill' : 'nothing';
}

type JettonSlot = { master: Address; wallet: Address | null; walletGas: number; walletGram: bigint; optional: boolean; budget: Record<string, number | boolean> };
function walletBudget(cell: Cell) {
  const s = ordinary(cell), p: Record<string, number | boolean> = {};
  for (const [key, width] of [['senderGas', 32], ['walletBounceGas', 32], ['burnWalletGas', 32], ['smallPayloadCells', 16], ['largeWalletGas', 32], ['largeSenderGas', 32], ['rentSeconds', 32], ['rentBits', 32], ['rentCells', 16], ['initBits', 32], ['initCells', 16], ['initCopies', 8], ['transferBits', 16], ['transferCells', 8], ['transferCopies', 8]] as const)
    p[key] = s.loadUint(width);
  p.creditProtection = s.loadBit();
  return finish(s, p);
}
/** A managed-ledger jetton slot, as PerpsEngine and RiskVault both store it. */
export const perpsSlotCodec = { serialize() { fail('Read-only Perps slot'); }, parse(s: Slice): JettonSlot {
  const master = address(s), wallet = s.loadMaybeAddress();
  const slot = finish(s, { master, wallet, walletGas: s.loadUint(32), walletGram: s.loadCoins(), optional: s.loadBit(), budget: walletBudget(s.loadRef()) });
  if (wallet && wallet.workChain !== 0) fail('Perps wallet outside the basechain');
  if (!validJettonWalletProfile(slot.walletGas, slot.walletGram.toString(), slot.budget)) fail('Invalid Perps wallet profile');
  return slot;
} };
/** PxPeers.launchPools: the release spot pools whose markets are pinned to 1x. Each member stores `true`. */
const launchPoolFlag = { serialize: () => fail('Read-only Perps launch pools'), parse: (s: Slice) => finish(s, s.loadBit()) || fail('Invalid Perps launch pools') };
/** Trading fee in bps by ladder level, engine-wide, each at most 1,000 bps. */
export type PerpsFeeTable = [number, number, number, number, number];
/* The markets cell and its settings (PxMarkets, PxSettings in contracts/perps/engine_state.tolk). Their layout is read
 * in these two functions only. */
/** PxSettings: the fee table and, while listing is open, its terms: the release's pool factory and the parameters
 * every listed market starts with. */
function settings(c: Cell) {
  const s = ordinary(c), fees = [s.loadUint(16), s.loadUint(16), s.loadUint(16), s.loadUint(16), s.loadUint(16)] as PerpsFeeTable, terms = s.loadMaybeRef();
  s.endParse();
  if (fees.some(fee => fee > 1000)) fail('Invalid Perps fee table');
  if (!terms) return { fees, listing: null };
  const l = ordinary(terms);
  // `oiCap`: the most open and accepted notional all listed markets may hold together.
  const listing = finish(l, { factory: address(l), oiCap: l.loadCoins(), params: params(l.loadRef()) });
  if (listing.oiCap > PERPS_GLOBAL_OI_CAP) fail('Invalid Perps listing terms');
  return { fees, listing };
}
/** PxMarkets: every market the engine holds, whatever its id; the admission prefixes; each market's pool; the
 * settings; and the sums the engine keeps over its markets, which must be the markets' own. Governance may register
 * a pool someone listed: two markets then share it, and its index entry names governance's market. The sums can pass
 * the engine's open-interest cap, which is asked when an order is accepted, by what the price moved until its fill.
 * This is the one place the market list is read. */
function venues(c: Cell) {
  const v = ordinary(c), cells = v.loadDict(Dictionary.Keys.Uint(32), Dictionary.Values.Cell()), prefixes = v.loadDict(Dictionary.Keys.Uint(8), Dictionary.Values.Uint(32)),
    pools = v.loadDict(Dictionary.Keys.Address(), Dictionary.Values.Uint(32)), held = settings(v.loadRef());
  const sums = finish(v, { count: v.loadUint(16), listed: v.loadUint(32), sampled: v.loadUint(32), sampledListed: v.loadUint(32), open: v.loadCoins(), pending: v.loadCoins(), listedOi: v.loadCoins(), fundTarget: v.loadCoins(),
    // Accepted orders that open a position, whose slots they hold; and what RiskVault lost on listed markets since the terms were set.
    acceptedOpens: v.loadUint(8), listedNetLoss: v.loadCoins() });
  const markets = new Map([...cells].map(([id, cell]) => [perpsMarketId(id), readMarket(cell)]));
  let open = 0n, pending = 0n, listedOi = 0n, fundTarget = 0n;
  for (const [id, market] of markets) {
    const indexed = pools.get(market.pool);
    if (indexed !== id && !(id >= PERPS_MARKETS.listedFirst && indexed !== undefined && indexed < PERPS_MARKETS.listedFirst)) fail('Perps market differs from the pool index');
    const held = perpsSideOi(market.totals.long) + perpsSideOi(market.totals.short);
    open += held; pending += market.totals.pending; fundTarget += perpsMarketTarget(market.totals, market.params);
    if (id >= PERPS_MARKETS.listedFirst) listedOi += held + market.totals.pending;
  }
  for (const [pool, id] of pools) if (!markets.get(id)?.pool.equals(pool)) fail('Perps market differs from the pool index');
  if (sums.count !== markets.size || markets.size > PERPS_MARKETS.cap || sums.open !== open || sums.pending !== pending || sums.listedOi !== listedOi || sums.fundTarget !== fundTarget) fail('Invalid Perps market sums');
  return { markets, prefixes, ...held, marketCount: sums.count, listedCount: sums.listed, sampled: sums.sampled, sampledListed: sums.sampledListed, openNotional: open, pendingNotional: pending, listedOi, fundTarget, acceptedOpens: sums.acceptedOpens, listedNetLoss: sums.listedNetLoss };
}
export function decodePerpsEngineState(c: Cell) {
  const s = ordinary(c), governance = address(s), withdrawalsOnly = s.loadBit(), p = ordinary(s.loadRef()), j = ordinary(s.loadRef()), sweeps = s.loadRef(), b = ordinary(s.loadRef());
  const peers = finish(p, { feeSink: address(p), riskVault: address(p), treasury: address(p), riskBucketId: p.loadUint(16),
    launchPools: p.loadDict(Dictionary.Keys.Address(), launchPoolFlag) });
  const slots = j.loadDict(Dictionary.Keys.Uint(8), perpsSlotCodec), owedRoot = j.loadMaybeRef();
  const debtJournal = readDebtJournal(j, owedRoot, slots);
  const ledger = finish(j, { slots, debtJournal, recovery: j.loadDict(Dictionary.Keys.Uint(8), Dictionary.Values.Cell()) });
  const counters = { nextNonce: b.loadUintBig(64), pendingCount: b.loadUint(16), settleCount: b.loadUint(16), positionCount: b.loadUint(8),
    marginLiability: b.loadCoins(), pendingDeposits: b.loadCoins(), feesAccrued: b.loadCoins(), lossPending: b.loadCoins(), collectedLossHeld: b.loadCoins(),
    fund: b.loadCoins(), nativeKept: b.loadCoins() };
  const book = finish(b, { ...counters, ...venues(b.loadRef()),
    positions: b.loadDict(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell()), pendings: b.loadDict(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell()), settlements: b.loadDict(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell()) });
  if (book.positionCount + book.acceptedOpens > 30 || book.acceptedOpens > book.pendingCount || book.pendingCount > 512 || book.settleCount > 542
    || book.positions.size !== book.positionCount || book.pendings.size !== book.pendingCount || book.settlements.size !== book.settleCount) fail('Invalid Perps book bounds');
  const owedCursor = s.loadUintBig(64);
  return finish(s, { governance, withdrawalsOnly, peers, ledger, sweeps, book, owedCursor });
}
export type PerpsEngineState = ReturnType<typeof decodePerpsEngineState>;
const engineStates = new WeakMap<Cell, PerpsEngineState>();
/** `decodePerpsEngineState`, once per storage cell. */
export function readPerpsEngineState(data: Cell): PerpsEngineState {
  let state = engineStates.get(data); if (!state) { state = decodePerpsEngineState(data); engineStates.set(data, state); } return state;
}
/** Every pending order in an engine state, by position key. */
export function perpsPendingOrders(state: PerpsEngineState): Map<bigint, PerpsPending> {
  return new Map([...state.book.pendings].map(([key, cell]) => {
    const pending = decodePerpsPending(cell);
    if (perpsPositionKey(pending.owner, pending.marketId) !== key) fail('Perps pending order differs from its key');
    return [key, pending];
  }));
}

export type PerpsBinding = {
  activityRelay: Address;
  engine: Address; engineHash: string; governance: Address; feeSink: Address; treasury: Address; riskVault: Address;
  t3Root: Address; t3MasterHash: string; t3WalletHash: string; walletRecordHash: string; debtAccountHash: string; poolHash: string; markets: Map<number, Address>;
  /** The release spot pools (manifest spotMarkets), which the engine's PxPeers.launchPools must equal. */
  launchPools: readonly Address[];
};
/** The release's market list against the engine's. Governance registers the markets below PERPS_MARKETS.listedFirst,
 * and each one the engine holds must be the release's, at its pool. A listed market is the engine's own record: the
 * engine admitted its pool through the release's factory, and no release names it. */
export function perpsMarketsMatch(state: PerpsEngineState, markets: ReadonlyMap<number, Address>) {
  return [...state.book.markets].every(([id, market]) => id >= PERPS_MARKETS.listedFirst || markets.get(id)?.equals(market.pool) === true);
}
export const perpsLaunchPoolsMatch = (state: PerpsEngineState, launchPools: readonly Address[]) => {
  const pools = new Set(state.peers.launchPools.keys().map(pool => pool.toRawString()));
  return pools.size === launchPools.length && launchPools.every(pool => pools.has(pool.toRawString()));
};
/** The engine's immutable identity against a release binding. */
export function perpsEngineBound(state: PerpsEngineState, b: Pick<PerpsBinding, 'governance' | 'feeSink' | 'treasury' | 'riskVault' | 't3Root' | 'markets' | 'launchPools'>) {
  const slot = state.ledger.slots.get(0);
  return state.governance.equals(b.governance) && state.peers.feeSink.equals(b.feeSink) && state.peers.treasury.equals(b.treasury)
    && state.peers.riskVault.equals(b.riskVault) && state.peers.riskBucketId === 1 && perpsLaunchPoolsMatch(state, b.launchPools)
    && state.ledger.slots.size === 1 && !!slot && slot.master.equals(b.t3Root) && !slot.optional && perpsMarketsMatch(state, b.markets);
}

type EventHead = { kind: number; reason: number; owner: Address; marketId: number; queryId: bigint };
/** Kinds 1-5, 7-9 and 11: size after, fill price, margin change, fee (the charge kept, on a refusal), the vault's
 * payout and the unpaid loss. */
export type PerpsTradeEvent = EventHead & { type: 'trade'; size: bigint; fill: bigint; marginDelta: bigint; fee: bigint; lpPayout: bigint; unpaidLoss: bigint };
/** Kind 6. The fund received the penalty less the reward and less what it paid toward the unpaid loss. */
export type PerpsLiquidationEvent = EventHead & { type: 'liquidation'; size: bigint; fill: bigint; marginDelta: bigint; penalty: bigint; lpPayout: bigint; unpaidLoss: bigint;
  reward: bigint; fundPaid: bigint; overshootBps: number };
/** Kind 12: `owner` deposited `amount` into the insurance fund. It names no market. */
export type PerpsFundDepositEvent = EventHead & { type: 'fundDeposit'; amount: bigint };
/** Kind 13, about one market: reason 0 is a change of the allowed level, any other the liveness failure recorded
 * (PERPS_FAIL). `owner` is the engine itself. */
export type PerpsControllerEvent = EventHead & { type: 'controller'; allowed: number; allowedBy: number; failedAt: number; varianceDay: bigint; varianceWeek: bigint };
/** Kind 14: `owner` listed market `marketId` on `pool`, the factory's public pool for `xMaster`, and paid `fee`. */
export type PerpsListedEvent = EventHead & { type: 'listed'; pool: Address; xMaster: Address; xDecimals: number; fee: bigint };
/** Kind 15: `owner` reclaimed the idle listed market `marketId`; its pool may be listed again under a new id. */
export type PerpsReclaimedEvent = EventHead & { type: 'reclaimed'; pool: Address; activeAt: number };
export type PerpsEvent = PerpsTradeEvent | PerpsLiquidationEvent | PerpsFundDepositEvent | PerpsControllerEvent | PerpsListedEvent | PerpsReclaimedEvent;
export function decodePerpsEvent(c: Cell): PerpsEvent {
  const s = ordinary(c); if (s.loadUint(32) !== PERPS_OP.event) fail('Not a Perps event');
  const head: EventHead = { kind: s.loadUint(8), reason: s.loadUint(16), owner: address(s), marketId: s.loadUint(32), queryId: s.loadUintBig(64) }, d = ordinary(s.loadRef());
  s.endParse();
  if (head.kind === PERPS_EVENT.controller) {
    if (head.reason > PERPS_FAIL.draw || head.queryId !== 0n) fail('Invalid Perps controller event');
    perpsMarketId(head.marketId);
    return finish(d, { ...head, type: 'controller' as const, allowed: level(d.loadUint(8)), allowedBy: d.loadUint(8), failedAt: d.loadUint(32), varianceDay: d.loadUintBig(64), varianceWeek: d.loadUintBig(64) });
  }
  if (head.kind === PERPS_EVENT.listed || head.kind === PERPS_EVENT.reclaimed) {
    if (head.reason !== 0 || perpsMarketId(head.marketId) < PERPS_MARKETS.listedFirst) fail('Invalid Perps listing event');
    return head.kind === PERPS_EVENT.listed
      ? finish(d, { ...head, type: 'listed' as const, pool: address(d), xMaster: address(d), xDecimals: d.loadUint(8), fee: d.loadCoins() })
      : finish(d, { ...head, type: 'reclaimed' as const, pool: address(d), activeAt: d.loadUint(32) });
  }
  const common = { size: d.loadIntBig(128), fill: d.loadCoins(), marginDelta: d.loadIntBig(128) }, fee = d.loadCoins(), lpPayout = d.loadCoins(), unpaidLoss = d.loadCoins();
  if (head.kind === PERPS_EVENT.liquidation) {
    if (head.reason !== 0) fail('Invalid Perps liquidation event');
    perpsMarketId(head.marketId);
    return finish(d, { ...head, type: 'liquidation' as const, ...common, penalty: fee, lpPayout, unpaidLoss, reward: d.loadCoins(), fundPaid: d.loadCoins(), overshootBps: d.loadUint(16) });
  }
  d.endParse();
  if (head.kind === PERPS_EVENT.fundDeposit) {
    if (head.reason !== 0 || head.marketId !== 0 || common.size !== 0n || common.fill !== 0n || common.marginDelta !== 0n || lpPayout !== 0n || unpaidLoss !== 0n || fee <= 0n) fail('Invalid Perps fund deposit event');
    return { ...head, type: 'fundDeposit', amount: fee };
  }
  if (head.kind < 1 || head.kind === 10 || head.kind > PERPS_EVENT.settlementNotApplied || head.reason > PERPS_REASON.void
    || (head.kind === PERPS_EVENT.refusal) !== (head.reason !== 0)) fail('Perps event bounds');
  perpsMarketId(head.marketId);
  return { ...head, type: 'trade', ...common, fee, lpPayout, unpaidLoss };
}
/** Every PXEV message a transaction emitted, each decoded or reported. `source` is the engine: an external-out message
 * from any other account is not an engine event and is not looked at. An engine message that starts with the PXEV tag
 * and does not decode is returned in `undecoded` with the reason; the caller must report it, never skip it. */
export function readPerpsEvents(messages: Iterable<{ info: { type: string; src?: unknown }; body: Cell }>, source: Address) {
  const events: PerpsEvent[] = [], undecoded: { bodyHash: string; error: string }[] = [];
  for (const m of messages) {
    if (m.info.type !== 'external-out' || !Address.isAddress(m.info.src) || !source.equals(m.info.src)) continue;
    if (m.body.isExotic || m.body.bits.length < 32 || m.body.beginParse().preloadUint(32) !== PERPS_OP.event) continue;
    try { events.push(decodePerpsEvent(m.body)); }
    catch (error) { undecoded.push({ bodyHash: m.body.hash().toString('hex'), error: error instanceof Error ? error.message : String(error) }); }
  }
  return { events, undecoded };
}

/** The engine's own continuation, returned untouched by the pool (px_echo_decode). */
export type PerpsEcho = { marketId: number; sentAt: bigint } & (
  | { kind: 'refresh'; payer: Address }
  | { kind: 'pending'; owner: Address; nonce: bigint }
  | { kind: 'fill'; owner: Address; payer: Address; nonce: bigint }
  | { kind: 'liquidate' | 'sweep'; owner: Address; payer: Address; gen: bigint }
  | { kind: 'funding'; owner: Address; gen: bigint; deadline: number }
  | { kind: 'exit'; owner: Address; gen: bigint; deadline: number; size: bigint; limit: bigint }
  | { kind: 'remove'; owner: Address; gen: bigint; deadline: number; amount: bigint });
/** A listing's pool query (PXLS) has its own layout and names no market yet. */
export type PerpsListEcho = { kind: 'list'; sentAt: bigint; lister: Address; xMaster: Address; xDecimals: number };
export function decodePerpsEcho(c: Cell): PerpsEcho | PerpsListEcho {
  const s = ordinary(c); if (c.refs.length) fail('Perps echo with references');
  const tag = s.loadUint(8);
  if (tag === PERPS_ECHO.list) return finish(s, { kind: 'list' as const, sentAt: s.loadUintBig(64), lister: address(s), xMaster: address(s), xDecimals: s.loadUint(8) });
  const head = { marketId: s.loadUint(32), sentAt: s.loadUintBig(64) };
  // A native payer is any canonical internal address; an owner is a basechain one.
  if (tag === PERPS_ECHO.refresh) return finish(s, { ...head, kind: 'refresh' as const, payer: s.loadAddress() });
  const owner = address(s);
  if (tag === PERPS_ECHO.pending) return finish(s, { ...head, kind: 'pending' as const, owner, nonce: s.loadUintBig(64) });
  if (tag === PERPS_ECHO.fill) return finish(s, { ...head, kind: 'fill' as const, owner, payer: s.loadAddress(), nonce: s.loadUintBig(64) });
  if (tag === PERPS_ECHO.liquidate || tag === PERPS_ECHO.sweep) return finish(s, { ...head, kind: tag === PERPS_ECHO.sweep ? 'sweep' as const : 'liquidate' as const, owner, payer: s.loadAddress(), gen: s.loadUintBig(64) });
  const exit = { gen: s.loadUintBig(64), deadline: s.loadUint(32) };
  if (tag === PERPS_ECHO.funding) return finish(s, { ...head, kind: 'funding' as const, owner, ...exit });
  if (tag === PERPS_ECHO.exit) return finish(s, { ...head, kind: 'exit' as const, owner, ...exit, size: s.loadIntBig(128), limit: s.loadCoins() });
  if (tag === PERPS_ECHO.remove) return finish(s, { ...head, kind: 'remove' as const, owner, ...exit, amount: s.loadCoins() });
  return fail('Unknown Perps echo');
}

export const ORACLE_FLAG = { healthyNow: 1, short: 2, medium: 4, long: 8, historical: 16 } as const;
const ORACLE_WINDOWS = ORACLE_FLAG.short | ORACLE_FLAG.medium | ORACLE_FLAG.long;
export const ORACLE_EVIDENCE_BITS = 904;
/** A pool's evidence (evidence_decode, contracts/shared/oracle/evidence.tolk): 904 bits, no references. Current
 * evidence has `at === servedAt`; historical evidence has the windows ending at `at`, no spot and no depth. */
export function decodeOracleEvidence(c: Cell) {
  if (c.isExotic || c.bits.length !== ORACLE_EVIDENCE_BITS || c.refs.length !== 0) fail('Oracle evidence layout');
  const s = c.beginParse(), e = finish(s, { servedAt: s.loadUintBig(64), at: s.loadUintBig(64), flags: s.loadUint(8), spot: s.loadUintBig(128), short: s.loadUintBig(128),
    medium: s.loadUintBig(128), long: s.loadUintBig(128), depthDown: s.loadUintBig(128), depthUp: s.loadUintBig(128) });
  const set = (flag: number) => (e.flags & flag) !== 0, reported = (price: bigint, flag: number) => set(flag) ? price >= 1_000_000n && price < COINS_LIMIT : price === 0n;
  const historical = set(ORACLE_FLAG.historical), healthyNow = set(ORACLE_FLAG.healthyNow);
  if ((e.flags & ~31) !== 0 || !reported(e.spot, ORACLE_FLAG.healthyNow) || !reported(e.short, ORACLE_FLAG.short) || !reported(e.medium, ORACLE_FLAG.medium)
    || !reported(e.long, ORACLE_FLAG.long) || (!healthyNow && (e.depthDown | e.depthUp) !== 0n) || (historical ? healthyNow : e.at !== e.servedAt)) fail('Oracle evidence a pool cannot have built');
  return { ...e, historical, healthyNow };
}
export type OracleEvidence = ReturnType<typeof decodeOracleEvidence>;
const abs = (n: bigint) => n < 0n ? -n : n, least = (a: bigint, b: bigint) => a < b ? a : b, most = (a: bigint, b: bigint) => a > b ? a : b;
/** The consumer's rules (contracts/shared/oracle/verdict.tolk). */
export const oracleVerdict = {
  /** Current evidence at most 30 s old with a healthy pool and three covered windows. */
  priced: (e: OracleEvidence, now: bigint) => !e.historical && now - e.servedAt <= 30n && (e.flags & (ORACLE_FLAG.healthyNow | ORACLE_WINDOWS)) === (ORACLE_FLAG.healthyNow | ORACLE_WINDOWS),
  median: (e: OracleEvidence) => most(least(e.short, e.medium), least(most(e.short, e.medium), e.long)),
  /** Priced, and spot and every window within 150 bps of the median. */
  aligned(e: OracleEvidence) { const m = this.median(e); return [e.spot, e.short, e.medium, e.long].every(price => 10_000n * abs(price - m) <= 150n * m); },
  /** The trader-adverse extreme of spot and the three windows. */
  fill: (e: OracleEvidence, isBuy: boolean) => [e.spot, e.short, e.medium, e.long].reduce((a, v) => isBuy ? most(a, v) : least(a, v)),
  /** Rule H (px_fill_evidence, contracts/perps/fill_rule.tolk): a reply answers an order only as historical evidence
   * for exactly `fillAt`, served at or after it; it covers the order when its short window was healthy, and then
   * `e.short` is the fill's reference price. */
  fillEvidence(e: OracleEvidence, fillAt: bigint) {
    const answers = e.historical && e.at === fillAt && e.servedAt >= fillAt;
    return { answers, covered: answers && (e.flags & ORACLE_FLAG.short) !== 0 };
  },
};
/** A query the engine sent a pool: `at` 0 asks for current evidence. Only a depth query's healthy current answer
 * carries the pool's two depths, and only an admission (echo kind pending) sends one; every other current answer has
 * zero depths, which says nothing about the pool's health. */
export function decodeOracleQuery(body: Cell) {
  const s = ordinary(body), op = s.loadUint(32); if (op !== PERPS_OP.oracleQuery && op !== PERPS_OP.oracleDepthQuery) fail('Not an oracle query');
  return finish(s, { depth: op === PERPS_OP.oracleDepthQuery, queryId: s.loadUintBig(64), at: s.loadUintBig(64), echo: s.loadRef() });
}
export function decodeOracleResult(body: Cell) {
  const s = ordinary(body); if (s.loadUint(32) !== PERPS_OP.oracleResult) fail('Not an oracle result');
  return finish(s, { queryId: s.loadUintBig(64), evidence: s.loadRef(), echo: s.loadRef() });
}

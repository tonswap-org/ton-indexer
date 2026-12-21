tolk 1.5.0

import "engine_types"
import "engine_math"
import "../shared/risk/exposure_cap"
import "../shared/governance/module_gate"
import "../shared/jetton/jetton_slots"
import "../shared/jetton/holder_recovery"
import "../shared/jetton/jetton_sweep"
import "../shared/risk/settle"

const PX_PENDING_CAP = 512;
const PX_SETTLE_ADMISSION_CAP = 512;
const PX_PREFIX_PENDING_CAP = 16;
const PX_PREFIX_SETTLE_ADMISSION_CAP = 32;
// Partial exits leave at least 0.75 T3 of entry notional; all markets share the 22.5 T3 ceiling.
const PX_POSITION_CAP = 30;
// Markets the engine holds at once, registered and listed. No handler visits every market: each keeps its own totals
// and the engine their sums, so a market costs a reply only the depth of the markets dictionary. The refresh reply's
// budget (PX_SWEEP_GAS) binds first: it fits 1,024 markets with the 22% margin and not 4,096 (native_budget.tolk).
// 1,024 markets take about 9,000 of the account's 65,536 cells.
const PX_MARKET_CAP = 1024;
// Governance registers markets 1 to 999 (PXMK); listing (PXLS) numbers markets from this id up and never reuses one.
const PX_LISTED_FIRST = 1000;
// PXAC for one of these ids, which no market ever has, samples the next market of a group instead of a named one: the
// governance markets, or the listed ones. Each group has its own cursor, so listings never delay a governance market.
const PX_ROTATE_GOVERNED = 0;
const PX_ROTATE_LISTED = (1 << 32) - 1;

struct PxPeers { feeSink: address; riskVault: address; treasury: address; riskBucketId: uint16; readonly launchPools: map<address, bool> }
// Committed entry notional of one side by ladder level: five 51-bit lanes, 1x in the lowest. A lane holds up to
// 2.25 million T3; the 22.5 T3 first-release budget bounds each far below that. One integer per side keeps the
// commit paths, whose deepest callback has little gas to spare, at the cost of the two totals they replaced.
type PxLevelOi = uint255;
const PX_OI_LANE = 51;
const PX_OI_MASK = (1 << 51) - 1;
// Open interest by level and side, kept on every commit, close and liquidation, and the notional of orders accepted
// and not yet committed or voided. The admission budget and the insurance fund's target read it. `orders` counts the
// market's orders from request to commit or refusal, and `activeAt` is the last time the market had open interest
// or accepted notional (its listing time until then): a listed market idle since then may be reclaimed.
// `pendingHighLong` and `pendingHighShort` are the parts of `pending` at 5x and 10x by side: the fund holds the target of
// accepted orders too, so that orders accepted together cannot exceed what each was checked against.
struct PxMarketTotals { pending: coins; long: PxLevelOi; short: PxLevelOi; orders: uint16; activeAt: uint32; pendingHighLong: coins; pendingHighShort: coins }
// The leverage controller's, the liveness gate's and the fund's state of one market; all zero at registration.
struct PxMarketRisk {
    // The highest ladder index new positions and increases may take, the limit that holds it there (PX_LIMIT_*),
    // when it last fell and when it last climbed (or, for a new market, was first observed).
    allowed: uint8;
    allowedBy: uint8;
    droppedAt: uint32;
    raisedAt: uint32;
    // The last liveness failure and its kind (PX_FAIL_*).
    failedAt: uint32;
    failure: uint8;
    // Variance per second of the short-window price, squared bps per second times 10^6, with 24 h and 7 d memories,
    // and the observation they last took. Only a priced reply is an observation, so once a pool stops pricing this is
    // the last price taken while it was healthy, at which its positions are wound down (px_oracle_result).
    varianceDay: uint64;
    varianceWeek: uint64;
    observedAt: uint32;
    // When the pool was first seen unpriced with open interest or accepted notional in the market, and no priced reply
    // since; zero otherwise. It is timed apart from an unsafe position: both can stand at once, and each ends alone.
    unpricedSince: uint32;
    observedPrice: coins;
    // Liveness scan: when a liquidatable position was first seen, and its key.
    unsafeSince: uint32;
    unsafeKey: uint256;
    // The market's cumulative draw on the insurance fund since its last reset.
    draw: coins;
    // Liquidations, those whose loss exceeded the margin, and the overshoot record: how far below maintenance the
    // equity was at execution, in bps of the whole position's notional at the forced price, the unit of maintenance
    // (the last, the largest, and how many reached half of maintenance).
    liquidations: uint32;
    shortfalls: uint32;
    overshootLast: uint16;
    overshootMax: uint16;
    overshootWide: uint32;
}
struct PxMarket { pool: address; params: Cell<PxParams>; totals: Cell<PxMarketTotals>; funding: Cell<PxFunding>; risk: Cell<PxMarketRisk> }
struct PxTerms { gen: uint64; deadline: uint32; size: int128; limit: coins; level: uint8 }
// A filled order's reservation: the fill evidence's serving time, the short-window price it fills at (both the plan's
// price and its forced price), the funding index as of the second the fill was processed, from which the new or increased
// position pays funding, the position's notional and reserve it was planned on, and the target sent to RiskVault.
struct PxReservation {
    servedAt: uint64;
    price: coins;
    index: int128;
    basisNotional: coins;
    basisReserved: coins;
    targetNotional: coins;
    targetReserved: coins;
}
// An open or increase from its request to its commit (stage-1 specification, section 4). The current-price reply
// accepts it and sets `fillAt`; its completion asks the pool for the short window ending at `fillAt`, which fills it.
struct PxPending {
    owner: address;
    marketId: uint32;
    queryId: uint64;
    nonce: uint64;
    requestedAt: uint32;
    kind: uint8;
    deposit: coins;
    // Native escrow the engine holds for this order. Zero while its completion query carries it.
    kept: coins;
    terms: Cell<PxTerms>;
    // Zero until accepted, then the second whose short window fills the order.
    fillAt: uint32;
    // When the completion query for `fillAt` left; zero while none is in flight. Its reply must echo this second.
    sentAt: uint32;
    // `fillAt` already follows one uncovered window.
    retried: bool;
    // Notional the order holds in its market's admission budget from accept to commit or void: at the accepted price,
    // then at the fill.
    notional: coins;
    reservation: Cell<PxReservation>?;
}
struct PxSettlement { marketId: uint32; queryId: uint64; gen: uint64; body: Cell<RvSettle> }
// Trading fee by ladder level, engine-wide, each at most 1,000 bps (PXCF).
struct PxFeeTable { x1: uint16; x2: uint16; x3: uint16; x5: uint16; x10: uint16 }
// What a listing (PXLS) takes: the release's DLMM pool factory, which authenticates a public-tier pool, the most open
// interest and accepted notional all listed markets may hold together, and the parameters every listed market starts
// with (governance's defaults, never the lister's).
struct PxListing { factory: address; oiCap: coins; params: Cell<PxParams> }
// Engine-wide settings (PXCF): the fee table and, while listing is open, its terms. A cell of its own under the
// markets cell: the book's cell has no room left beside the insurance fund.
struct PxSettings { fees: PxFeeTable; listing: Cell<PxListing>? }
// The markets, the admission prefixes, each market's pool (`pools`, pool to market id), the settings, and the sums
// over markets that handlers read instead of visiting every market: how many there are, how many listings there
// have been (the next listed id is PX_LISTED_FIRST plus that), the governance and the listed market the last rotating
// notices sampled, open and accepted notional (the 22.5 T3 budget), the listed markets' part of both together, the
// insurance fund's target, how many accepted orders open a position (they hold its slot under PX_POSITION_CAP) and the
// listed markets' net loss.
struct PxMarkets {
    markets: map<uint32, Cell<PxMarket>>;
    prefixes: map<uint8, uint32>;
    pools: map<address, uint32>;
    settings: Cell<PxSettings>;
    count: uint16;
    listed: uint32;
    sampled: uint32;
    sampledListed: uint32;
    open: coins;
    pending: coins;
    listedOi: coins;
    fundTarget: coins;
    acceptedOpens: uint8;
    // What RiskVault paid on listed markets' positions, less the losses it collected from them, never below zero, since
    // the listing terms were last set (PxBook.budget_admits).
    listedNetLoss: coins;
}
struct PxBook {
    nextNonce: uint64;
    pendingCount: uint16;
    settleCount: uint16;
    positionCount: uint8;
    marginLiability: coins;
    pendingDeposits: coins;
    feesAccrued: coins;
    lossPending: coins;
    collectedLossHeld: coins;
    // The insurance fund: a segregated liability that no sweep, flush or governance message can take.
    fund: coins;
    nativeKept: coins;
    venues: Cell<PxMarkets>;
    positions: map<uint256, Cell<PxPosition>>;
    pendings: map<uint256, Cell<PxPending>>;
    settlements: map<uint256, Cell<PxSettlement>>;
}
struct PxStorage {
    gate: ModuleGate;
    readonly peers: Cell<PxPeers>;
    jetton: Cell<JettonManagedLedger>;
    sweeps: Cell<JettonSweeps>;
    book: Cell<PxBook>;
    // Exclusive upper bound for the next debt id. Zero starts a new pass at the current debt count.
    owedCursor: uint64;
}
fun PxStorage.load(): PxStorage { return PxStorage.fromCell(contract.getData()); }
fun PxStorage.save(self) { contract.setData(self.toCell()); }
fun px_position_key(owner: address, marketId: uint32): uint256 {
    return beginCell().storeAddress(owner).storeUint(marketId, 32).hash();
}
fun px_oi_at(oi: PxLevelOi, level: int): int { return (oi >> (PX_OI_LANE * level)) & PX_OI_MASK; }
fun px_oi_sum(oi: PxLevelOi): int {
    return px_oi_at(oi, 0) + px_oi_at(oi, 1) + px_oi_at(oi, 2) + px_oi_at(oi, 3) + px_oi_at(oi, 4);
}
// A lane never borrows from or carries into its neighbour: an accounting error throws instead.
fun px_oi_add(oi: PxLevelOi, level: int, delta: int): PxLevelOi {
    val lane = px_oi_at(oi, level) + delta;
    assert (lane >= 0 && lane <= PX_OI_MASK) throw 9040;
    return (oi + (delta << (PX_OI_LANE * level))) as PxLevelOi;
}
fun PxMarketTotals.open(self): int { return px_oi_sum(self.long) + px_oi_sum(self.short); }
fun px_empty_totals(nowTs: int): PxMarketTotals { return {pending: 0, long: 0, short: 0, orders: 0, activeAt: nowTs as uint32, pendingHighLong: 0, pendingHighShort: 0}; }
// The insurance fund's target: what a move of each market's stress gap would leave uncollected beyond maintenance
// on its 5x and 10x open interest and accepted notional. Levels 3x and below count nothing: their margin covers the gap.
fun px_side_target(oi: PxLevelOi, accepted: int, params: PxParams): int {
    return px_ceil((px_oi_at(oi, 3) + px_oi_at(oi, 4) + accepted) * max(params.stressGapBps - params.maintenanceBps, 0), PX_BPS);
}
// A market's target is its worse side; the fund's target is the sum over markets (PxMarkets.fundTarget).
fun px_market_target(totals: PxMarketTotals, params: PxParams): int {
    return max(px_side_target(totals.long, totals.pendingHighLong, params), px_side_target(totals.short, totals.pendingHighShort, params));
}
// What the market may draw from the fund for losses beyond margins: the target of its open interest alone.
fun px_draw_limit(totals: PxMarketTotals, params: PxParams): int {
    return max(px_side_target(totals.long, 0, params), px_side_target(totals.short, 0, params));
}
fun PxMarketTotals.add(mutate self, level: int, long: bool, delta: int) {
    if (long) { self.long = px_oi_add(self.long, level, delta); } else { self.short = px_oi_add(self.short, level, delta); }
}
fun PxFeeTable.at(self, level: int): uint16 {
    return level == 0 ? self.x1 : level == 1 ? self.x2 : level == 2 ? self.x3 : level == 3 ? self.x5 : self.x10;
}
fun PxFeeTable.valid(self): bool {
    return self.x1 <= 1000 && self.x2 <= 1000 && self.x3 <= 1000 && self.x5 <= 1000 && self.x10 <= 1000;
}
// A market as registration or listing creates it: no open interest, funding or controller state, active from now.
fun px_new_market(pool: address, params: Cell<PxParams>): PxMarket {
    return {pool, params, totals: px_empty_totals(blockchain.now()).toCell(),
        funding: PxFunding {index: 0, remainder: 0, rate: 0, accruedAt: 0, observedAt: 0, validUntil: 0, sweepFrom: 0}.toCell(), risk: px_empty_risk().toCell()};
}
fun px_listing_valid(l: PxListing): bool {
    return l.factory.getWorkchain() == BASECHAIN && l.oiCap <= FIRST_RELEASE_PERPS_GLOBAL_OI_CAP && px_params_valid(l.params.load());
}
// The next market of a rotation after the one its last notice sampled, by id and wrapping; 0 when the group is empty.
fun PxMarkets.rotate(mutate self, listed: bool): uint32 {
    val first = listed ? PX_LISTED_FIRST : 1; val end = listed ? PX_ROTATE_LISTED : PX_LISTED_FIRST;
    var next = self.markets.findKeyGreaterOrEqual(max(first, (listed ? self.sampledListed : self.sampled) + 1) as uint32);
    if (!next.isFound || next.getKey() >= end) { next = self.markets.findKeyGreaterOrEqual(first as uint32); }
    if (!next.isFound || next.getKey() >= end) { return 0; }
    val id = next.getKey(); if (listed) { self.sampledListed = id; } else { self.sampled = id; }
    return id;
}
fun px_empty_risk(): PxMarketRisk {
    return { allowed: 0, allowedBy: 0, droppedAt: 0, raisedAt: 0, failedAt: 0, failure: 0, varianceDay: 0, varianceWeek: 0,
        observedAt: 0, unpricedSince: 0, observedPrice: 0, unsafeSince: 0, unsafeKey: 0, draw: 0, liquidations: 0, shortfalls: 0,
        overshootLast: 0, overshootMax: 0, overshootWide: 0 };
}
fun PxBook.position(self, key: uint256): PxPosition {
    val item = self.positions.get(key);
    return item.isFound ? item.loadValue().load() : px_empty_position();
}
fun PxBook.market(self, id: uint32): PxMarket { val v = lazy self.venues.load(); return v.markets.mustGet(id, 9021).load(); }
fun PxBook.put_market(mutate self, id: uint32, market: PxMarket) {
    var venues = lazy self.venues.load(); venues.markets.set(id, market.toCell()); self.venues = venues.toCell();
}
// Stores `market` with its totals moved by `opened` open and `accepted` accepted notional at `level` on one side (long or
// short) and by `orders` orders, and in the same write the sums over markets: open and accepted notional, the listed
// markets' part of them and, by `lost`, what RiskVault lost on them, the accepted `opens` and the fund's target when
// notional at 5x or 10x moved. A move of either notional marks the market active now, so a market is idle from the
// moment its last exposure ended. Every totals change goes through here, so no handler sums markets.
fun PxBook.put_totals(mutate self, id: uint32, market0: PxMarket, level: int, long: bool, opened: int, accepted: int, orders: int, opens: int = 0, lost: int = 0) {
    var market = market0; val before = market.totals.load(); var after = before;
    if (opened != 0) { after.add(level, long, opened); }
    if (accepted != 0 && level >= PX_FUND_LEVEL) {
        if (long) { after.pendingHighLong += accepted; } else { after.pendingHighShort += accepted; }
    }
    after.pending += accepted; after.orders += orders;
    if (opened != 0 || accepted != 0) { after.activeAt = blockchain.now() as uint32; }
    var venues = lazy self.venues.load();
    if (opens != 0) { venues.acceptedOpens += opens; }
    venues.open += opened; venues.pending += accepted;
    if (id >= PX_LISTED_FIRST) {
        venues.listedOi += opened + accepted;
        if (lost != 0) { venues.listedNetLoss = max(0, venues.listedNetLoss + lost) as coins; }
    }
    if ((opened != 0 || accepted != 0) && level >= PX_FUND_LEVEL) {
        val params = market.params.load();
        venues.fundTarget += px_market_target(after, params) - px_market_target(before, params);
    }
    market.totals = after.toCell(); venues.markets.set(id, market.toCell()); self.venues = venues.toCell();
}
fun PxBook.fees(self): PxFeeTable { val v = lazy self.venues.load(); val settings = lazy v.settings.load(); return settings.fees; }
// The most the listed markets may hold together: the listing terms' cap. While listing is closed there are no terms and
// the cap is zero, so the listed markets take no new risk and only wind down.
fun PxMarkets.listed_cap(self): coins {
    val listing = self.settings.load().listing;
    return listing == null ? 0 : listing!.load().oiCap;
}
// The listed markets' cap bounds their open interest, their accepted notional and their net loss together. A position wins
// at most its notional, so between two settings of the listing terms all listed markets together cost RiskVault at most
// the cap (or their open interest when the terms were set, if that was more), however often a lister moves his price.
fun PxMarkets.listed_admits(self, added: int): bool { return self.listedOi + self.listedNetLoss + added <= self.listed_cap(); }
// The admission budget: the market's cap, the first release's engine-wide 22.5 T3 and, for a listed market, the listed
// markets' cap, on open interest and accepted notional with `added` more. Only an accept asks for it.
fun PxBook.budget_admits(self, id: uint32, totals: PxMarketTotals, params: PxParams, added: int): bool {
    val v = lazy self.venues.load();
    return totals.open() + totals.pending + added <= params.oiCap && v.open + v.pending + added <= FIRST_RELEASE_PERPS_GLOBAL_OI_CAP
        && (id < PX_LISTED_FIRST || v.listed_admits(added));
}
fun PxBook.prefix_counts(self, key: uint256): (int, int) {
    val v = lazy self.venues.load(); val e = v.prefixes.get((key >> 248) as uint8);
    val packed: int = e.isFound ? e.loadValue() as int : 0;
    return (packed >> 16, packed & 65535);
}
fun PxBook.prefix_delta(mutate self, key: uint256, pending: int, settled: int) {
    var venues = lazy self.venues.load(); val prefix = (key >> 248) as uint8;
    val old = venues.prefixes.get(prefix); val packed: int = old.isFound ? old.loadValue() as int : 0;
    val next = (((packed >> 16) + pending) << 16) | ((packed & 65535) + settled);
    if (next == 0) { venues.prefixes.delete(prefix); } else { venues.prefixes.set(prefix, next as uint32); }
    self.venues = venues.toCell();
}
fun PxBook.has_admission_space(self, key: uint256): bool {
    val (pending, settled) = self.prefix_counts(key);
    return self.pendingCount < PX_PENDING_CAP && self.settleCount < PX_SETTLE_ADMISSION_CAP
        && pending < PX_PREFIX_PENDING_CAP && settled < PX_PREFIX_SETTLE_ADMISSION_CAP;
}
fun PxBook.has_commit_space(self, key: uint256): bool {
    val (_, settled) = self.prefix_counts(key);
    return self.settleCount < PX_SETTLE_ADMISSION_CAP && settled < PX_PREFIX_SETTLE_ADMISSION_CAP;
}
fun PxBook.add_pending(mutate self, key: uint256, p: PxPending) {
    self.pendings.set(key, p.toCell()); self.pendingCount += 1; self.pendingDeposits += p.deposit; self.nativeKept += p.kept;
    self.prefix_delta(key, 1, 0);
    self.put_totals(p.marketId, self.market(p.marketId), 0, true, 0, 0, 1);
}
fun PxBook.add_settlement(mutate self, key: uint256, value: PxSettlement) {
    self.settlements.set(key, value.toCell()); self.settleCount += 1; self.prefix_delta(key, 0, 1);
}
fun PxBook.drop_settlement(mutate self, key: uint256) {
    self.settlements.delete(key); self.settleCount -= 1; self.prefix_delta(key, 0, -1);
}
fun PxBook.fresh_nonce(mutate self): uint64 {
    assert (self.nextNonce != (1 << 64) - 1) throw 9020;
    self.nextNonce += 1; return self.nextNonce;
}
// Deletes a pending record and its counters; the order's count and its admission notional (`p.notional`) stay in its
// market's totals for the caller to release in its own market update (px_liquidation_commit).
fun PxBook.drop_pending_record(mutate self, key: uint256, p: PxPending) {
    self.pendings.delete(key); self.pendingCount -= 1; self.pendingDeposits -= p.deposit; self.nativeKept -= p.kept;
    self.prefix_delta(key, -1, 0);
}
fun PxBook.drop_pending(mutate self, key: uint256, p: PxPending) {
    self.drop_pending_record(key, p);
    val terms = lazy p.terms.load();
    self.put_totals(p.marketId, self.market(p.marketId), terms.level, terms.size > 0, 0, -p.notional, -1, p.kind == 1 && p.fillAt != 0 ? -1 : 0);
}
// `booked`: the caller already moved the market's totals and the listed markets' net loss (px_liquidation_commit).
fun PxBook.apply_plan(mutate self, key: uint256, old: PxPosition, plan: PxPlan, marketId: uint32, booked: bool = false) {
    // A position keeps its level and side for life, so its notional moves at the level it was opened at. RiskVault owes
    // the payout and is owed the collected loss from here on; delivering them can only be repeated. Fees and penalties
    // never reach the vault, and what the insurance fund pays toward a loss does not count.
    val lost = plan.lpPayout - plan.loss;
    if (!booked && (plan.notionalDelta != 0 || (lost != 0 && marketId >= PX_LISTED_FIRST))) {
        val opened = old.size == 0 ? plan.position : old;
        self.put_totals(marketId, self.market(marketId), opened.level, opened.size > 0, plan.notionalDelta, 0, 0, 0, lost);
    }
    self.marginLiability += plan.position.margin - old.margin;
    val share = plan.fee * PX_FUND_FEE_SHARE_BPS / PX_BPS;
    self.fund += share as coins;
    self.feesAccrued += (plan.fee - share) as coins;
    self.lossPending += plan.loss;
    self.collectedLossHeld += plan.position.counterparty.load().collectedLoss - old.counterparty.load().collectedLoss;
    if (plan.position.size == 0) {
        if (old.size != 0) { self.positionCount -= 1; }
        self.positions.delete(key);
    } else {
        if (old.size == 0) { self.positionCount += 1; }
        self.positions.set(key, plan.position.toCell());
    }
}
fun PxStorage.liabilities(self): coins {
    val b = self.book.load();
    return b.marginLiability + b.pendingDeposits + b.feesAccrued + b.lossPending + b.collectedLossHeld + b.fund + self.ledger().owedTotal(0) + self.jetton.load().recovery.pending(0);
}

fun PxStorage.ledger(self): JettonLedger { return self.jetton.load().ledger; }
fun PxStorage.setLedger(mutate self, ledger: JettonLedger) {
    var managed = self.jetton.load(); managed.ledger = ledger; self.jetton = managed.toCell();
}
fun PxStorage.dispatch(mutate self, amount: coins) {
    var managed = self.jetton.load(); managed.recovery.dispatch(0, amount); self.jetton = managed.toCell();
}
fun PxStorage.handled(mutate self, amount: coins) {
    var managed = self.jetton.load(); managed.recovery.handled(0, amount); self.jetton = managed.toCell();
}
fun PxStorage.restored(mutate self, amount: coins) {
    var managed = self.jetton.load(); managed.recovery.restored(0, amount); self.jetton = managed.toCell();
}

tolk 1.5.0
import "@gen/op/perps"

// The leverage controller and liveness gate of one market (stage-1 specification, section 6). Pure functions over
// PxMarketRisk, apart from the reply prologue's px_risk_on_reply and px_risk_event, which log. Every other part of the
// engine calls only the five interface functions: px_risk_observe, px_risk_allowed, px_risk_fail, px_risk_liquidated
// and px_risk_scan.
//
// Units. Prices are the oracle's (whole T3 per whole X, scaled 10^9). A move is in thousandths of a bps of the lower
// of its two prices, capped at PX_RISK_MOVE_CAP. Variances are squared bps per second times 10^6: a capped move
// squared is at most 10^14, over at least 200 counted seconds 5 x 10^11; the calm threshold is at most
// 20,000^2 x 10^6 = 4 x 10^14; a decaying memory never exceeds the larger of its old value and its sample; so every
// stored variance fits uint64. Times are chain seconds; stored times are uint32.

import "engine_types"
import "engine_state"
import "insurance_fund"
import "../shared/oracle/evidence"
import "../shared/oracle/verdict"

const PX_RISK_VARIANCE_SCALE = 1000000;
// A move in thousandths of a bps, capped at 100%: anything larger already reads as far beyond any threshold.
const PX_RISK_MOVE_SCALE = 10000000;
const PX_RISK_MOVE_CAP = 10000000;
// The two memories of the price speed, in seconds.
const PX_RISK_DAY = 86400;
const PX_RISK_WEEK = 604800;
// One sample per short window: an average sampled more often than its own window reads its smoothness as calm.
const PX_RISK_SAMPLE = ORACLE_WINDOW_SHORT;
// The difference of two short averages PX_RISK_SAMPLE or more apart varies by sigma^2 x (gap - window / 3): the
// sample divides by that, so a per-second variance read through the average is not understated.
const PX_RISK_SMOOTHING = ORACLE_WINDOW_SHORT / 3;
// A gap between samples counts as at most an hour, both as the time a move took and as evidence in the memories:
// a jump across a long silence is not spread thin, and silence is not evidence of calm.
const PX_RISK_GAP = 3600;
// The price-speed level is 10x or 5x; it never goes below 5x.
const PX_RISK_TOP = 4;
const PX_RISK_FLOOR = 3;
// Liveness: the gate stays closed this long after the last failure; a position seen unsafe must be liquidated
// within PX_RISK_UNSAFE_WAIT.
const PX_RISK_CLOSED = 3600;
const PX_RISK_UNSAFE_WAIT = 30;
// The level climbs one step at a time, each after this long with no drop, no climb and no failure.
const PX_RISK_CLIMB = 86400;
// A liquidation counts as wide when its overshoot reached half of the stage-1 base maintenance of 500 bps (the
// design's stage-1 exit test: overshoot below half of maintenance in 99 of 100 liquidations).
const PX_RISK_WIDE_BPS = 250;
const PX_RISK_COUNT_MAX = 4294967295;
// The controller's event: PXEV kind 13, reason 0 for a level change or the PX_FAIL_* kind of a failure.
const PX_EVENT_RISK = 13;

// The largest variance at which the price-speed limit still allows 10x: maintenance >= K x sigma x sqrt(H) + cost,
// squared. -1 when not even a still price passes (maintenance at or below cost).
@inline
fun px_risk_calm(params: PxParams): int {
    val room = params.maintenanceBps - params.costBps;
    if (room <= 0) { return -1; }
    return room * room * PX_RISK_VARIANCE_SCALE / (params.sigmaMultiple * params.sigmaMultiple * params.horizon);
}
// The price-speed level from the larger of the two memories.
@inline
fun px_risk_speed_of(varianceDay: int, varianceWeek: int, calm: int): int {
    return max(varianceDay, varianceWeek) <= calm ? PX_RISK_TOP : PX_RISK_FLOOR;
}
fun px_risk_speed(risk: PxMarketRisk, params: PxParams): int { return px_risk_speed_of(risk.varianceDay, risk.varianceWeek, px_risk_calm(params)); }
fun px_risk_closed(risk: PxMarketRisk, nowTs: int): bool {
    return risk.failure != 0 && nowTs - risk.failedAt < PX_RISK_CLOSED;
}
// The level a new position or increase may take at nowTs and the limit that sets it: -1 and PX_LIMIT_LIVENESS while
// the gate is closed, else the lowest of the ceiling, the price-speed level and the stored level, which climbs.
fun px_risk_level(risk: PxMarketRisk, params: PxParams, nowTs: int): (int, int) {
    if (px_risk_closed(risk, nowTs)) { return (-1, PX_LIMIT_LIVENESS); }
    val speed = px_risk_speed(risk, params);
    if (risk.allowed < min(params.ceiling, speed)) { return (risk.allowed, PX_LIMIT_CLIMB); }
    return speed < params.ceiling ? (speed, PX_LIMIT_SPEED) : (params.ceiling, PX_LIMIT_CEILING);
}
// Moves the stored level after a sample: down at once to the lower of the ceiling and the price-speed level, or up
// one step once PX_RISK_CLIMB has passed since the last drop, the last climb and the last failure.
@inline
fun PxMarketRisk.move(mutate self, ceiling: int, speed: int, nowTs: int) {
    val target = min(ceiling, speed);
    if (self.allowed > target) {
        self.allowed = target as uint8; self.droppedAt = nowTs as uint32;
    } else if (self.allowed < target && nowTs - self.droppedAt >= PX_RISK_CLIMB && nowTs - self.raisedAt >= PX_RISK_CLIMB
        && (self.failure == 0 || nowTs - self.failedAt >= PX_RISK_CLIMB)) {
        self.allowed += 1; self.raisedAt = nowTs as uint32;
    }
    self.allowedBy = (self.allowed < target ? PX_LIMIT_CLIMB : speed < ceiling ? PX_LIMIT_SPEED : PX_LIMIT_CEILING) as uint8;
}
// One step of a decaying memory over `counted` seconds of evidence.
@inline
fun px_risk_decay(memory: int, sample: int, counted: int, span: int): uint64 {
    return ((memory * (span - counted) + sample * counted) / span) as uint64;
}
// Whether `e` is a sample: a priced reply, a short window or more after the last. An unhealthy or half-covered pool
// samples nothing: nothing is admitted on it either, the first priced reply measures the whole move since the last
// sample, and the last sample stays a price taken while the pool was healthy.
@inline
fun px_risk_sample_due(observedAt: int, observedPrice: int, e: Evidence, nowTs: int): bool {
    return oracle_priced(e, nowTs) && (observedPrice == 0 || e.servedAt - observedAt >= PX_RISK_SAMPLE);
}
// Takes the sample in place when it is due; returns whether it did.
fun PxMarketRisk.observe(mutate self, params: PxParams, e: Evidence, nowTs: int): bool {
    if (!px_risk_sample_due(self.observedAt, self.observedPrice, e, nowTs)) { return false; }
    val calm = px_risk_calm(params);
    if (self.observedPrice == 0) {
        self.varianceDay = (calm + 1) as uint64; self.varianceWeek = (calm + 1) as uint64; self.raisedAt = nowTs as uint32;
    } else {
        val counted = min(e.servedAt - self.observedAt, PX_RISK_GAP);
        val move = min(abs(e.short - self.observedPrice) * PX_RISK_MOVE_SCALE / min(e.short, self.observedPrice), PX_RISK_MOVE_CAP);
        val sample = move * move / (counted - PX_RISK_SMOOTHING);
        self.varianceDay = px_risk_decay(self.varianceDay, sample, counted, PX_RISK_DAY);
        self.varianceWeek = px_risk_decay(self.varianceWeek, sample, counted, PX_RISK_WEEK);
    }
    self.observedAt = e.servedAt as uint32; self.observedPrice = e.short as coins;
    self.move(params.ceiling, px_risk_speed_of(self.varianceDay, self.varianceWeek, calm), nowTs);
    return true;
}

// Takes in one fresh observation of the market: called right after px_observe whenever the evidence is fresh.
// Only a priced reply counts, and only once a short window after the last sample.
// The first observation records the price and starts both memories just above the calm threshold, so a market
// with no history reads as fast and any evidence moves it to the side its data is on. A registered market starts
// at 1x and climbs one level a day from its first observation: 2x after 24 h, 3x after 48 h, 5x after 72 h and,
// if the price is calm by then, 10x after 96 h.
fun px_risk_observe(risk: PxMarketRisk, params: PxParams, e: Evidence, nowTs: int): PxMarketRisk {
    var next = risk; next.observe(params, e, nowTs); return next;
}

// The highest ladder index a new position or an increase may take at nowTs, or -1 while the liveness gate is
// closed. Exits, margin changes and liquidations never consult it.
fun px_risk_allowed(risk: PxMarketRisk, params: PxParams, nowTs: int): int {
    val (level, _) = px_risk_level(risk, params, nowTs);
    return level;
}

// Records a liveness failure of kind PX_FAIL_*: the gate closes until PX_RISK_CLOSED after the last one.
fun px_risk_fail(risk: PxMarketRisk, kind: int, nowTs: int): PxMarketRisk {
    var next = risk;
    next.failedAt = nowTs as uint32;
    next.failure = kind as uint8;
    return next;
}

// Records one executed liquidation of the position `key`: its overshoot, how far below maintenance the position's
// equity was at execution in bps of the whole position's notional at the forced price (0 when it was not below), the
// unit maintenance itself is in; and whether its loss exceeded its margin. Counters saturate. A liquidation ends the
// liveness scan's sighting of its position: what is left of it was restored to a lower level's initial margin.
fun px_risk_liquidated(risk: PxMarketRisk, key: uint256, overshootBps: int, shortfall: bool, nowTs: int): PxMarketRisk {
    var next = px_risk_gone(risk, key);
    val overshoot = min(max(overshootBps, 0), 65535);
    next.liquidations = min(risk.liquidations + 1, PX_RISK_COUNT_MAX) as uint32;
    if (shortfall) { next.shortfalls = min(risk.shortfalls + 1, PX_RISK_COUNT_MAX) as uint32; }
    next.overshootLast = overshoot as uint16;
    next.overshootMax = max(risk.overshootMax, overshoot) as uint16;
    if (overshoot >= PX_RISK_WIDE_BPS) { next.overshootWide = min(risk.overshootWide + 1, PX_RISK_COUNT_MAX) as uint32; }
    return next;
}

// Liveness scan: the position `key` was evaluated at nowTs and found liquidatable (`unsafe`) or not. One sighting is
// timed at a time; every scan evaluates the sighted position first (px_unsafe), so a sighting ends as soon as its
// position is seen safe, liquidated (px_risk_liquidated) or gone (px_risk_gone), and the next unsafe key is taken in
// the same scan. The same key still unsafe PX_RISK_UNSAFE_WAIT or more after it was first seen is a failure, and so
// is every later scan that finds it unsafe: the gate stays closed until an hour after it is liquidated or recovers.
fun px_risk_scan(risk: PxMarketRisk, key: uint256, unsafe: bool, nowTs: int): PxMarketRisk {
    var next = risk;
    if (risk.unsafeSince != 0 && key == risk.unsafeKey) {
        if (!unsafe) { return px_risk_gone(risk, key); }
        return nowTs - risk.unsafeSince >= PX_RISK_UNSAFE_WAIT ? px_risk_fail(risk, PX_FAIL_UNLIQUIDATED, nowTs) : risk;
    }
    if (unsafe && risk.unsafeSince == 0) { next.unsafeSince = nowTs as uint32; next.unsafeKey = key; }
    return next;
}
// Ends the sighting of `key`, if it is the one being timed.
fun px_risk_gone(risk: PxMarketRisk, key: uint256): PxMarketRisk {
    if (risk.unsafeSince == 0 || risk.unsafeKey != key) { return risk; }
    var next = risk; next.unsafeSince = 0; next.unsafeKey = 0;
    return next;
}

// Whether a reply is unpriced: current evidence that is not priced (oracle_priced). Evidence that does not
// decode is evidence_decode's `none`, with no flags, so it is one too; historical evidence answers a past second and
// is judged by its own rule. Without branches: every reply asks.
@inline
fun px_risk_unpriced(e: Evidence, nowTs: int): bool {
    val need = ORACLE_FLAG_HEALTHY_NOW | ORACLE_FLAG_SHORT_OK | ORACLE_FLAG_MEDIUM_OK | ORACLE_FLAG_LONG_OK;
    return ((e.flags & ORACLE_FLAG_HISTORICAL) == 0) & (((e.flags & need) != need) | (nowTs - e.servedAt > ORACLE_MAX_AGE));
}
// The controller's step on one reply. `sample` (every reply but a liquidation's) lets a priced one be observed. An
// unpriced reply while the market is `exposed` (it has open interest or accepted orders; with nothing at risk an
// unpriced pool fails no one) is timed as an unsafe position is: the first starts the pool's sighting, a priced reply
// ends it, and every one PX_RISK_UNSAFE_WAIT or more after the first is a failure. One bad reply is therefore none:
// nothing is admitted while the pool is unpriced, whatever the gate says. Returns the state, whether it changed, and
// what to log: -1 nothing, 0 a level change, else the kind of the failure recorded.
fun px_risk_reply(risk: PxMarketRisk, params: PxParams, e: Evidence, nowTs: int, exposed: bool, sample: bool = true): (PxMarketRisk, bool, int) {
    var next = risk;
    if (exposed & px_risk_unpriced(e, nowTs)) {
        if (risk.unpricedSince == 0) { next.unpricedSince = nowTs as uint32; return (next, true, -1); }
        if (nowTs - risk.unpricedSince < PX_RISK_UNSAFE_WAIT) { return (next, false, -1); }
        return (px_risk_fail(next, PX_FAIL_UNPRICED, nowTs), true, PX_FAIL_UNPRICED);
    }
    next.unpricedSince = 0;
    val observed = sample && next.observe(params, e, nowTs);
    return (next, observed | (risk.unpricedSince != 0), next.allowed != risk.allowed ? 0 : -1);
}
// The reply prologue on the stored state: the new state when px_risk_reply changes it (its event logged), else null.
// Most replies change nothing, so a priced reply first reads only the last sample and the pool's sighting. A liquidation's
// reply takes no sample (the deepest callbacks): the market's next reply measures the same move over the longer gap, and
// every admission samples before it checks the level. Kept out of line with cells for arguments, so that the deepest
// callbacks pay for the tests alone. At each sample the market's draw on the insurance fund returns to zero while the
// fund (`fund`, the book's balance) covers the target of every market in `venues` (px_draw_reset). `totals` decides
// whether an unpriced reply finds the market exposed, and is read only for an unpriced one.
@noinline
fun px_risk_on_reply(stored: Cell<PxMarketRisk>, params: Cell<PxParams>, evidence: cell, nowTs: int, sample: bool,
    marketId: uint32, fund: coins, venues: Cell<PxMarkets>, totals: Cell<PxMarketTotals>): Cell<PxMarketRisk>? {
    val (_, e) = evidence_decode(evidence);
    val exposed = px_risk_unpriced(e, nowTs) && px_exposed(totals.load());
    if (!exposed) {
        val last = lazy stored.load();
        if (last.unpricedSince == 0 && !(sample && px_risk_sample_due(last.observedAt, last.observedPrice, e, nowTs))) { return null; }
    }
    val before = stored.load();
    var (risk, changed, logged) = px_risk_reply(before, params.load(), e, nowTs, exposed, sample);
    if (!changed) { return null; }
    if (logged >= 0) { px_risk_event(marketId, risk, logged); }
    if ((risk.observedAt != before.observedAt) & (risk.draw != 0)) {
        val v = lazy venues.load(); risk = px_draw_reset(risk, fund, v.fundTarget);
    }
    return risk.toCell();
}
// Whether the market's pool has been seen unpriced for `span` seconds with no priced reply in between.
fun px_unpriced_for(risk: Cell<PxMarketRisk>, span: int): bool {
    val r = lazy risk.load(); return r.unpricedSince != 0 && blockchain.now() - r.unpricedSince >= span;
}
// Whether a market has anything at risk: open interest or accepted orders' notional.
fun px_exposed(t: PxMarketTotals): bool { return t.open() + t.pending > 0; }
// Records a liveness failure of kind PX_FAIL_* and logs it (px_risk_event).
fun px_risk_fail_logged(marketId: uint32, risk: PxMarketRisk, kind: int, nowTs: int): PxMarketRisk {
    val next = px_risk_fail(risk, kind, nowTs);
    px_risk_event(marketId, next, kind);
    return next;
}

// Logs a level change (reason 0) or a recorded failure (its PX_FAIL_* kind): PXEV kind 13 from the engine itself,
// then ^[allowed allowedBy failedAt varianceDay varianceWeek].
fun px_risk_event(marketId: uint32, risk: PxMarketRisk, reason: int) {
    val detail = beginCell().storeUint(risk.allowed, 8).storeUint(risk.allowedBy, 8).storeUint(risk.failedAt, 32)
        .storeUint(risk.varianceDay, 64).storeUint(risk.varianceWeek, 64).endCell();
    createExternalLogMessage({dest: createAddressNone(), body: beginCell().storeUint(OP_PX_EVENT, 32)
        .storeUint(PX_EVENT_RISK, 8).storeUint(reason, 16).storeAddress(contract.getAddress())
        .storeUint(marketId, 32).storeUint(0, 64).storeRef(detail).endCell()}).send(SEND_MODE_IGNORE_ERRORS);
}

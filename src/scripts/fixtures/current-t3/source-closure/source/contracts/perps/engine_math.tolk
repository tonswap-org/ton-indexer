tolk 1.5.0

import "engine_types"
import "../shared/risk/counterparty"
import "../shared/risk/exposure_cap"
import "../shared/oracle/evidence"
import "../shared/oracle/verdict"

const PX_RESERVE_FLOOR_BPS = 1500;

fun px_ceil(n: int, d: int): int { return n / d + (n % d != 0 ? 1 : 0); }
fun px_clamp128(n: int): int128 { return max(-PX_SIZE_LIMIT, min(PX_SIZE_LIMIT - 1, n)) as int128; }
fun px_notional(size: int, price: int): int { return abs(size) * price / PX_PRICE_SCALE; }
// The ceiling is a ladder index, so leverage reaches at most 100,000 bps (10x).
fun px_params_valid(p: PxParams): bool {
    return p.depthUnit > 0 && p.oiCap <= FIRST_RELEASE_PERPS_GLOBAL_OI_CAP
        && p.impactAlpha >= 0 && p.impactAlpha <= PX_BPS && p.impactBeta >= 0 && p.impactBeta <= PX_BPS
        && p.ceiling < PX_LEVELS
        && p.maintenanceBps > 0 && p.maintenanceBps <= 20000
        && p.fundingCapBps > 0 && p.fundingCapBps <= 1000
        && p.stressGapBps > 0 && p.stressGapBps <= PX_BPS
        && p.horizon > 0 && p.horizon <= 86400
        && p.sigmaMultiple > 0 && p.sigmaMultiple <= 100
        && p.costBps <= PX_BPS;
}
// The price a trade of `size` pays or receives. Its impact grows with its notional at `price` in units of `depthUnit`, a
// T3 amount, so one set of parameters charges the same for the same value whatever one token is worth. Saturation
// precedes squaring: any nonzero integer coefficient reaches the 350 bps cap at ratio 351.
fun px_fill(params: PxParams, size: int, price: coins): int {
    val ratio = min(abs(size) * price / params.depthUnit, (PX_IMPACT_CAP + 1) * PX_PRICE_SCALE);
    val linear = params.impactAlpha * ratio / PX_PRICE_SCALE;
    val square = ratio * ratio / PX_PRICE_SCALE;
    val impact = min(PX_IMPACT_CAP, linear + params.impactBeta * square / PX_PRICE_SCALE);
    return price + (size > 0 ? price * impact : -price * impact) / PX_BPS;
}
fun px_limit(size: int, price: coins, limit: coins): bool {
    return limit > 0 && (size > 0 ? price <= limit : price >= limit);
}
// Base maintenance at every level, raised by the size tiers: +100 bps above 5 depth units, +200 above 10. The size is the
// position's entry notional, not its value at the price in hand, so a move of the price alone never changes a
// position's tier, and its margin over maintenance moves with the price in one direction (px_liquidation_price).
fun px_maintenance_bps(params: PxParams, entryNotional: int): int {
    val units = entryNotional / params.depthUnit;
    return params.maintenanceBps + (units <= 5 ? 0 : units <= 10 ? 100 : 200);
}
fun px_maintenance(params: PxParams, entryNotional: int, notional: int): int {
    return px_ceil(notional * px_maintenance_bps(params, entryNotional), PX_BPS);
}
// A level suits a position only while its initial margin (1 / leverage) is at least twice the position's
// maintenance; with the size tiers this caps large positions at 5x.
fun px_level_fits(params: PxParams, entryNotional: int, level: int): bool {
    return PX_BPS * PX_BPS >= 2 * px_maintenance_bps(params, entryNotional) * px_level_bps(level);
}
fun px_pnl(p: PxPosition, price: coins): int128 {
    val value = abs(p.size) * price - p.entryNotional * PX_PRICE_SCALE;
    return px_clamp128((p.size > 0 ? value : -value) / PX_PRICE_SCALE);
}
// Returns unpaid funding separately so a full close remains possible after collateral exhaustion.
fun px_fund(p: PxPosition, index: int128): (PxPosition, coins, coins) {
    var next = p;
    next.lastFundingIndex = index;
    if (p.size == 0) { return (next, 0, 0); }
    val amount = p.entryNotional * (index - p.lastFundingIndex) * (p.size > 0 ? -1 : 1) / PX_BPS;
    var cp = p.counterparty.load();
    var collected: coins = 0;
    var unpaid: coins = 0;
    if (amount > 0) {
        cp.pendingFunding = min(cp.pendingFunding + amount, min(cp.reserved, cp.remainingEntitlement)) as coins;
    } else if (amount < 0) {
        val canceled = min(cp.pendingFunding, -amount) as coins;
        cp.pendingFunding -= canceled;
        cp.remainingEntitlement -= canceled;
        val debt = -amount - canceled;
        collected = min(debt, p.margin) as coins;
        unpaid = min(debt - collected, PX_COINS_LIMIT - 1) as coins;
        next.margin -= collected;
        cp.collectedLoss += collected;
    }
    next.counterparty = cp.toCell();
    return (next, collected, unpaid);
}
fun px_liquidatable(params: PxParams, p: PxPosition, price: coins, debt: coins): bool {
    val pnl = px_pnl(p, price);
    return debt > 0 || p.margin + pnl < px_maintenance(params, p.entryNotional, px_notional(p.size, price))
        || counterparty_should_liquidate(p.counterparty.load(), pnl, px_ceil(p.entryNotional * PX_RESERVE_FLOOR_BPS, PX_BPS) as coins);
}
// Whether the position's equity is below its maintenance (with the size add-on) at `price`: px_liquidatable's margin rule.
fun px_below_maintenance(params: PxParams, p: PxPosition, price: int): bool {
    return p.margin + px_pnl(p, price as coins) < px_maintenance(params, p.entryNotional, px_notional(p.size, price));
}
// The margin rule's liquidation price of a funded position: for a long the highest price at which its equity is below
// maintenance, for a short the lowest; 0 when there is none below PX_COINS_LIMIT. Equity less maintenance moves with
// the price in one direction (pnl and notional share floor(size x price / scale)), so a bisection finds the edge.
fun px_liquidation_price(params: PxParams, p: PxPosition): int {
    val long = p.size > 0;
    var lo = 0; var hi = PX_COINS_LIMIT - 1;
    if (long ? !px_below_maintenance(params, p, lo) : !px_below_maintenance(params, p, hi)) { return 0; }
    if (long ? px_below_maintenance(params, p, hi) : px_below_maintenance(params, p, lo)) { return long ? hi : lo; }
    // A long is below maintenance at lo and not at hi; a short is not at lo and is at hi.
    while (hi - lo > 1) {
        val mid = (lo + hi) / 2;
        if (px_below_maintenance(params, p, mid) == long) { lo = mid; } else { hi = mid; }
    }
    return long ? lo : hi;
}
// A launch pool can force a close only for funding left unpaid after applying available collateral.
fun px_force_eligible(launchPool: bool, params: PxParams, funded: PxPosition, price: coins, debt: coins): bool {
    return launchPool ? debt > 0 : px_liquidatable(params, funded, price, debt);
}
// Every voluntary change (open, increase, margin removal, partial close, funding claim) must leave a position that
// no forced path closes on the same evidence and whose margin covers its loss at the forced price.
fun px_survives(launchPool: bool, params: PxParams, next: PxPosition, forcedPrice: coins, debt: coins): bool {
    return next.size == 0 || (!px_force_eligible(launchPool, params, next, forcedPrice, debt) && next.margin + px_pnl(next, forcedPrice) >= 0);
}
// An increase keeps the position's level; `feeBps` is the fee of that level. `admit` plans the acceptance; without it the
// plan is an accepted order's, which governance's ceiling and the market's cap, checked at the acceptance, no longer bind.
fun px_plan_open(params: PxParams, original: PxPosition, index: int128, delta: int128, deposit: coins,
    price: coins, forcedPrice: coins, limit: coins, level: int, feeBps: uint16, freshGen: uint64, launchPool: bool, admit: bool = true): PxPlan {
    if (!px_params_valid(params) || feeBps > PX_BPS || price <= 0 || delta == 0 || delta == -PX_SIZE_LIMIT || level < 0 || level >= PX_LEVELS
        || (admit && level > params.ceiling) || (original.size != 0 && ((original.size > 0) != (delta > 0) || original.level != level))) { return px_refuse(original, PX_BAD_TERMS); }
    val sumSize = original.size + delta;
    if (abs(sumSize) >= PX_SIZE_LIMIT) { return px_refuse(original, PX_BAD_TERMS); }
    val (funded, collected, debt) = px_fund(original, index);
    if (debt != 0) { return px_refuse(original, PX_FUNDING); }
    // New entitlement cannot fund a claim that already reached the old position's limit.
    if (original.size != 0 && counterparty_should_liquidate(funded.counterparty.load(), px_pnl(funded, forcedPrice),
        px_ceil(funded.entryNotional * PX_RESERVE_FLOOR_BPS, PX_BPS) as coins)) { return px_refuse(original, PX_LIQUIDATABLE); }
    val rawFill = px_fill(params, delta, price);
    if (rawFill <= 0 || rawFill >= PX_COINS_LIMIT) { return px_refuse(original, PX_BAD_TERMS); }
    val fill = rawFill as coins;
    if (!px_limit(delta, fill, limit)) { return px_refuse(original, PX_LIMIT); }
    val added = px_notional(delta, fill);
    val notional = original.entryNotional + added;
    if (added <= 0 || notional < MIN_PERPS_ENTRY_NOTIONAL || (admit && notional > params.oiCap) || notional >= PX_COINS_LIMIT) { return px_refuse(original, PX_CAP); }
    val fee = added * feeBps / PX_BPS;
    val margin = funded.margin + deposit - fee;
    val required = px_ceil(max(notional, px_notional(sumSize, price)) * PX_BPS, px_level_bps(level));
    if (margin < required || margin >= PX_COINS_LIMIT || !px_level_fits(params, notional, level)) { return px_refuse(original, PX_MARGIN); }
    var next = funded;
    next.gen = original.size == 0 ? freshGen : original.gen;
    next.level = level as uint8;
    next.size = sumSize as int128;
    next.entryNotional = notional as coins;
    next.margin = margin as coins;
    // The profit cap is fixed here and at each increase; the vault reserves it above the 15% floor, and the added
    // notional's share of it extends the entitlement. Adding margin later never re-reserves.
    val cap = min(PX_PROFIT_CAP_MARGINS * margin, notional);
    var cp = next.counterparty.load();
    cp.reserved = max(cp.reserved, cap + px_ceil(notional * PX_RESERVE_FLOOR_BPS, PX_BPS)) as coins;
    cp.remainingEntitlement += (cap * added / notional) as coins;
    next.counterparty = cp.toCell();
    if (!px_survives(launchPool, params, next, forcedPrice, debt)) { return px_refuse(original, PX_LIQUIDATABLE); }
    var result = px_refuse(next, PX_OK);
    result.fee = fee as coins; result.notionalDelta = added; result.fillPrice = fill; result.fundingCollected = collected;
    return result;
}
fun px_plan_remove(params: PxParams, original: PxPosition, index: int128, amount: coins, price: coins, forcedPrice: coins, launchPool: bool): PxPlan {
    if (!px_params_valid(params) || original.size == 0 || amount == 0 || amount > original.margin || price <= 0) { return px_refuse(original, PX_BAD_TERMS); }
    val (funded, collected, debt) = px_fund(original, index);
    if (debt != 0 || amount > funded.margin) { return px_refuse(original, PX_FUNDING); }
    var next = funded;
    next.margin -= amount;
    val required = px_ceil(max(next.entryNotional, px_notional(next.size, price)) * PX_BPS, px_level_bps(original.level));
    if (next.margin < required) { return px_refuse(original, PX_MARGIN); }
    if (!px_survives(launchPool, params, next, forcedPrice, debt)) { return px_refuse(original, PX_LIQUIDATABLE); }
    var result = px_refuse(next, PX_OK);
    result.payout = amount; result.fillPrice = price; result.fundingCollected = collected;
    return result;
}
// kind 1 voluntary close, 3 funding-only claim; forced liquidation is px_plan_liquidate.
fun px_plan_close(params: PxParams, original: PxPosition, index: int128, requested: int128,
    price: coins, forcedPrice: coins, limit: coins, kind: int, feeBps: uint16, launchPool: bool): PxPlan {
    if (!px_params_valid(params) || feeBps > PX_BPS || original.size == 0 || price <= 0 || forcedPrice <= 0 || (kind != 1 && kind != 3)) { return px_refuse(original, PX_BAD_TERMS); }
    val (funded, collected, debt) = px_fund(original, index);
    if (kind == 3) {
        var next = funded;
        var cp = next.counterparty.load();
        val paid = cp.pendingFunding;
        cp.reserved -= paid; cp.remainingEntitlement -= paid; cp.pendingFunding = 0;
        val loss = cp.collectedLoss; cp.collectedLoss = 0;
        next.counterparty = cp.toCell();
        if (!px_survives(launchPool, params, next, forcedPrice, debt)) { return px_refuse(original, PX_LIQUIDATABLE); }
        var result = px_refuse(next, PX_OK);
        result.lpPayout = paid; result.loss = loss; result.fundingCollected = collected; result.fillPrice = price;
        return result;
    }
    if (requested != 0 && ((requested > 0) != (original.size > 0) || abs(requested) > abs(original.size))) {
        return px_refuse(original, PX_BAD_TERMS);
    }
    val total = abs(original.size);
    var size = requested == 0 ? total : abs(requested);
    // A dust remainder is a complete exit and receives the complete-exit limit check.
    if (original.entryNotional - original.entryNotional * size / total < MIN_PERPS_ENTRY_NOTIONAL) { size = total; }
    val direction = original.size > 0 ? -size : size;
    val rawFill = px_fill(params, direction, price);
    if (rawFill <= 0 || rawFill >= PX_COINS_LIMIT) { return px_refuse(original, PX_BAD_TERMS); }
    val fill = rawFill as coins;
    if (!px_limit(direction, fill, limit)) { return px_refuse(original, PX_LIMIT); }
    val cp = counterparty_plan_close(funded.counterparty.load(), px_pnl(funded, fill), size as uint128,
        total as uint128, funded.margin, px_ceil(original.entryNotional * PX_RESERVE_FLOOR_BPS, PX_BPS) as coins, debt);
    // A voluntary partial order cannot silently turn into a forced liquidation at another price.
    if (cp.closedSize != size) { return px_refuse(original, PX_LIQUIDATABLE); }
    val marginShare = funded.margin * size / total;
    val proceeds = max(marginShare - cp.userDebit, 0);
    val retained = funded.margin - marginShare - max(cp.userDebit - marginShare, 0);
    // The closed part pays its fee from its own proceeds, capped by them; the retained margin stays whole.
    val fee = min(px_notional(direction, fill) * feeBps / PX_BPS, proceeds);
    val released = original.entryNotional * size / total;
    var next = funded;
    next.size = (original.size > 0 ? total - size : size - total) as int128;
    next.entryNotional -= released as coins; next.margin = retained as coins;
    var nextCp = cp.state;
    val loss = nextCp.collectedLoss; nextCp.collectedLoss = 0;
    next.counterparty = nextCp.toCell();
    if (!px_survives(launchPool, params, next, forcedPrice, debt)) { return px_refuse(original, PX_LIQUIDATABLE); }
    var result = px_refuse(next, PX_OK);
    result.fee = fee as coins; result.payout = (proceeds - fee) as coins; result.lpPayout = cp.userProfit;
    result.loss = loss; result.fundingCollected = collected; result.notionalDelta = -released;
    // Unpaid loss is a diagnostic, never a claim; an extreme price can exceed Coins.
    result.fillPrice = fill; result.unpaidLoss = min(cp.unpaidLoss, PX_COINS_LIMIT - 1) as coins;
    return result;
}
// The slice a partial liquidation closes: the smallest that leaves the rest with equity at or above the initial margin
// of the next lower level at the forced price once the slice has paid its penalty. With equity Q, notional N at the
// forced price, that level's leverage L (bps) and the penalty rate p (bps), closing c of `total` must leave
// Q - p*N*c/total >= N*(total - c)/total/L, so c >= total*(N*BPS^2 - Q*BPS*L) / (N*(BPS^2 - p*L)). At 1x, or when no
// slice reaches the target, it is the whole position.
fun px_liquidation_size(level: int, total: int, equity: int, notional: int, penaltyBps: int): int {
    if (level == 0) { return total; }
    val leverage = px_level_bps(level - 1);
    val need = notional * PX_BPS * PX_BPS - (equity - PX_LIQ_SLACK) * PX_BPS * leverage;
    val span = notional * (PX_BPS * PX_BPS - penaltyBps * leverage);
    if (span <= 0 || need >= span) { return total; }
    return max(mulDivCeil(total, need, span), 1);
}
// Liquidates `size` of the position at the forced price, or all of it when the counterparty forces a full close on its
// own limits or on unpaid funding. The slice's realized loss is collected from the margin and the penalty taken from
// what is left. A partial close keeps the rest as margin and pays its owner nothing; a full close pays the owner the
// rest. A partial slice is refused unless the rest survives (px_survives), stays strictly above maintenance and holds
// the initial margin of the next lower level, all at the forced price; the caller then closes in full. `cpState` and
// `pnl` are the funded position's counterparty state and profit at `price`.
fun px_liquidation_slice(params: PxParams, original: PxPosition, funded: PxPosition, cpState: CounterpartyPosition, pnl: int,
    collected: coins, debt: coins, size: int, total: int, price: coins, penaltyBps: int): PxPlan {
    val cp = counterparty_plan_close(cpState, pnl, size as uint128, total as uint128, funded.margin,
        px_ceil(original.entryNotional * PX_RESERVE_FLOOR_BPS, PX_BPS) as coins, debt);
    val closed = cp.closedSize as int;
    val full = closed == total;
    val released = original.entryNotional * closed / total;
    val closedNotional = px_notional(closed, price);
    val due = px_ceil(closedNotional * penaltyBps, PX_BPS);
    val cash = funded.margin - cp.userDebit;
    val penalty = min(due, cash);
    var next = funded;
    next.size = (original.size > 0 ? total - closed : closed - total) as int128;
    next.entryNotional -= released as coins;
    next.margin = (full ? 0 : cash - penalty) as coins;
    var nextCp = cp.state;
    val loss = nextCp.collectedLoss; nextCp.collectedLoss = 0;
    next.counterparty = nextCp.toCell();
    if (!full) {
        // A partial close leaves no funding debt (the counterparty forces a full close on any) and never happens on a
        // launch pool, so the rest survives exactly when the counterparty keeps it and its equity is at or above
        // maintenance, which the strict check below implies.
        val restPnl = px_pnl(next, price); val rest = px_notional(next.size, price); val equity = next.margin + restPnl;
        if (equity <= px_maintenance(params, next.entryNotional, rest) || equity < px_ceil(rest * PX_BPS, px_level_bps(original.level - 1))
            || counterparty_should_liquidate(nextCp, restPnl, px_ceil(next.entryNotional * PX_RESERVE_FLOOR_BPS, PX_BPS) as coins)) {
            return px_refuse(original, PX_LIQUIDATABLE);
        }
    }
    var result = px_refuse(next, PX_OK);
    result.payout = (full ? cash - penalty : 0) as coins;
    result.penalty = penalty as coins;
    result.reward = min(closedNotional * PX_LIQ_REWARD_BPS / PX_BPS, due) as coins;
    result.lpPayout = cp.userProfit; result.loss = loss; result.fundingCollected = collected; result.notionalDelta = -released;
    result.fillPrice = price; result.unpaidLoss = min(cp.unpaidLoss, PX_COINS_LIMIT - 1) as coins;
    return result;
}
// A forced liquidation at the forced price (the short window), taken only while the position is liquidatable there
// (px_force_eligible). At 1x it closes the position; above, the smallest slice that restores the next lower level's
// initial margin, or the whole position when the counterparty forces it or no slice can. The penalty
// (PX_LIQ_PENALTY_BPS of the position's maintenance rate on the closed notional) replaces the trading fee; `overshoot`
// is how far below maintenance the equity was, in bps of the position's notional.
fun px_plan_liquidate(params: PxParams, original: PxPosition, index: int128, price: coins, launchPool: bool): PxPlan {
    if (!px_params_valid(params) || original.size == 0 || price <= 0) { return px_refuse(original, PX_BAD_TERMS); }
    val (funded, collected, debt) = px_fund(original, index);
    val cpState = funded.counterparty.load();
    val total = abs(original.size);
    val notional = px_notional(total, price);
    val pnl = px_pnl(funded, price);
    val equity = funded.margin + pnl;
    val maintenance = px_maintenance(params, original.entryNotional, notional);
    // px_force_eligible, with the values in hand.
    if (!(launchPool ? debt > 0 : debt > 0 || equity < maintenance
        || counterparty_should_liquidate(cpState, pnl, px_ceil(original.entryNotional * PX_RESERVE_FLOOR_BPS, PX_BPS) as coins))) {
        return px_refuse(original, PX_LIQUIDATABLE);
    }
    val penaltyBps = px_ceil(px_maintenance_bps(params, original.entryNotional) * PX_LIQ_PENALTY_BPS, PX_BPS);
    var size = px_liquidation_size(original.level, total, equity, notional, penaltyBps);
    // A dust rest is a complete exit, as for a voluntary close.
    if (original.entryNotional - original.entryNotional * size / total < MIN_PERPS_ENTRY_NOTIONAL) { size = total; }
    var plan = px_liquidation_slice(params, original, funded, cpState, pnl, collected, debt, size, total, price, penaltyBps);
    if (plan.status != PX_OK) { plan = px_liquidation_slice(params, original, funded, cpState, pnl, collected, debt, total, total, price, penaltyBps); }
    val below = maintenance - equity;
    plan.overshoot = below <= 0 || notional == 0 ? 0 : min(below * PX_BPS / notional, 0xFFFF);
    return plan;
}
// Accrues the index to `at` at the stored rate, which holds until `validUntil`; a second already accrued changes nothing.
fun px_accrue(old: PxFunding, at: int): PxFunding {
    if (at <= old.accruedAt) { return old; }
    var next = old;
    val until = min(at, old.validUntil);
    if (until > old.accruedAt) {
        val numerator = old.rate * (until - old.accruedAt) + old.remainder;
        val change = numerator / PX_FUNDING_INTERVAL;
        next.index += change as int128;
        next.remainder = (numerator - change * PX_FUNDING_INTERVAL) as int64;
    }
    next.accruedAt = at as uint64;
    return next;
}
// Takes in an observation of the premium. One served before a fill accrued the index (px_fill_reply) sets the rate from
// that second on, so no second is ever accrued twice.
fun px_observe(old: PxFunding, params: PxParams, e: Evidence, nowTs: int): PxFunding {
    if (!oracle_fresh(e, nowTs) || e.servedAt <= old.observedAt) { return old; }
    var next = px_accrue(old, e.servedAt);
    next.observedAt = e.servedAt as uint64;
    if (verdict_admission(e, nowTs)) {
        val median = verdict_median(e);
        val raw = (e.short - median) * PX_BPS / median;
        next.rate = max(-params.fundingCapBps, min(params.fundingCapBps, raw)) as int64;
        next.validUntil = (e.servedAt + 600) as uint64;
    }
    return next;
}

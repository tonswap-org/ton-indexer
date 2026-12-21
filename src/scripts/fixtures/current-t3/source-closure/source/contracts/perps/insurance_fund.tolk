tolk 1.5.0

import "engine_types"
import "engine_state"
import "engine_math"

// The fund's target, summed over markets (PxMarkets.fundTarget, kept by PxBook.put_totals).
fun PxBook.fund_target(self): int { val v = lazy self.venues.load(); return v.fundTarget; }
// Capacity rule, at accept only: a position or increase at 5x or 10x is admitted only if the fund covers the target
// after it: the sum, which holds every accepted order's part, with this market's target taken again with `added`
// notional at `level` on one side of `totals`.
// A trader refused here can retry at 3x or below, which this rule never refuses.
fun PxBook.fund_admits(self, totals: PxMarketTotals, params: PxParams, level: int, long: bool, added: int): bool {
    if (level < PX_FUND_LEVEL) { return true; }
    var after = totals; after.add(level, long, added);
    return self.fund_target() - px_market_target(totals, params) + px_market_target(after, params) <= self.fund;
}
// A market may draw on the fund for unpaid losses up to its px_draw_limit since its last reset (px_liquidation_commit).
// Its draw returns to zero whenever, at an observation, the fund's balance is at or above the fund's target: the
// observe site calls this with the book's fund and fund_target().
fun px_draw_reset(risk: PxMarketRisk, fund: coins, target: int): PxMarketRisk {
    if (risk.draw == 0 || fund < target) { return risk; }
    var next = risk; next.draw = 0;
    return next;
}

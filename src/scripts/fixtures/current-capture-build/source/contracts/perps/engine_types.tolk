tolk 1.5.0

import "../shared/risk/counterparty"
import "../shared/risk/exposure_cap"

const PX_OK = 0;
const PX_BAD_TERMS = 1;
const PX_MARGIN = 2;
const PX_LIMIT = 3;
const PX_CAP = 4;
const PX_LIQUIDATABLE = 5;
const PX_BUSY = 6;
const PX_STALE = 7;
const PX_ORACLE = 8;
const PX_FUNDING = 9;
const PX_CAPACITY = 10;
// The market's leverage controller allows no new position or increase at the order's level now (contracts/perps/controller.tolk).
const PX_LEVEL = 11;
// The order's fill window could not be read: its deposit returns less the fee it would have paid, which the fund keeps.
const PX_VOID = 12;
const PX_COINS_LIMIT = 1 << 120;
const PX_SIZE_LIMIT = 1 << 127;
const PX_PRICE_SCALE = 1000000000;
const PX_BPS = 10000;
const PX_IMPACT_CAP = 350;
const PX_FUNDING_INTERVAL = 3600;
// The margin ladder: 1x, 2x, 3x, 5x and 10x, by index. A request names one of these exactly.
const PX_LEVELS = 5;
// Levels from this index (5x and 10x) count toward the insurance fund's target and its capacity rule.
const PX_FUND_LEVEL = 3;
// A position can win at most this many times its margin at open, and never more than its notional.
const PX_PROFIT_CAP_MARGINS = 10;
// Share of every trading fee that goes to the insurance fund (testnet default).
const PX_FUND_FEE_SHARE_BPS = 2500;
// Which limit set a market's allowed level, and the kinds of liveness failure (contracts/perps/controller.tolk).
const PX_LIMIT_CEILING = 0;
const PX_LIMIT_SPEED = 1;
const PX_LIMIT_LIVENESS = 2;
// The stored level is still climbing one level a day toward the lower of the ceiling and the price-speed level.
const PX_LIMIT_CLIMB = 3;
const PX_FAIL_UNPRICED = 1;
const PX_FAIL_UNLIQUIDATED = 2;
const PX_FAIL_FILL = 3;
const PX_FAIL_DRAW = 4;
// Liquidation (testnet defaults). The penalty is this share of the position's maintenance rate, charged on the closed
// notional (125 bps at base maintenance) in place of the trading fee.
const PX_LIQ_PENALTY_BPS = 2500;
// The liquidator's reward: this much of the closed notional, capped at the penalty.
const PX_LIQ_REWARD_BPS = 10;
// A partial liquidation sizes its slice as if the equity were this many nanotokens lower, which covers the rounding
// of the close itself, so the rest reaches its target without a second pass.
const PX_LIQ_SLACK = 16;

fun px_level_bps(level: int): int {
    return level == 0 ? 10000 : level == 1 ? 20000 : level == 2 ? 30000 : level == 3 ? 50000 : 100000;
}
// The ladder index of a leverage in bps, or -1 when it is not exactly a ladder level.
fun px_level_of(leverageBps: int): int {
    return leverageBps == 10000 ? 0 : leverageBps == 20000 ? 1 : leverageBps == 30000 ? 2
        : leverageBps == 50000 ? 3 : leverageBps == 100000 ? 4 : -1;
}

struct PxParams {
    depthUnit: coins;
    oiCap: coins;
    impactAlpha: int128;
    impactBeta: int128;
    // The highest ladder index a request may name. PXUM lowers it at once; a raise passes the governance timelock.
    ceiling: uint8;
    maintenanceBps: uint32;
    fundingCapBps: uint32;
    // The market's stress move in bps of notional: the insurance fund covers it beyond maintenance at 5x and 10x.
    stressGapBps: uint16;
    // Leverage controller: 10x needs maintenance >= sigmaMultiple x sigma x sqrt(horizon) + costBps.
    horizon: uint32;
    sigmaMultiple: uint16;
    costBps: uint16;
}
struct PxFunding {
    index: int128;
    remainder: int64;
    rate: int64;
    accruedAt: uint64;
    observedAt: uint64;
    validUntil: uint64;
    // Next position key the activity sweep evaluates for this market; it wraps.
    sweepFrom: uint256;
}
// The key is a hash; activity-driven liquidation needs the owner and market back.
struct PxHolder { owner: address; marketId: uint32 }
struct PxPosition {
    gen: uint64;
    // Ladder index fixed at open: increases keep it, margin removal and the fund's target count it.
    level: uint8;
    size: int128;
    margin: coins;
    entryNotional: coins;
    lastFundingIndex: int128;
    counterparty: Cell<CounterpartyPosition>;
    holder: Cell<PxHolder>?;
}
struct PxPlan {
    status: int;
    position: PxPosition;
    fee: coins;
    payout: coins;
    lpPayout: coins;
    loss: coins;
    fundingCollected: coins;
    notionalDelta: int;
    fillPrice: coins;
    // The loss beyond the margin. A liquidation's insurance fund pays what it can of it into lossPending.
    unpaidLoss: coins;
    // Liquidations only: the penalty taken from the equity, the liquidator's reward (paid from the penalty first, the
    // fund paying what the equity could not), and how far below maintenance the equity was, bps of notional.
    penalty: coins;
    reward: coins;
    overshoot: int;
}
fun px_empty_position(): PxPosition {
    return { gen: 0, level: 0, size: 0, margin: 0, entryNotional: 0, lastFundingIndex: 0,
        counterparty: CounterpartyPosition { reserved: 0, pendingFunding: 0, collectedLoss: 0, remainingEntitlement: 0 }.toCell(), holder: null };
}
fun px_refuse(p: PxPosition, status: int): PxPlan {
    return { status, position: p, fee: 0, payout: 0, lpPayout: 0, loss: 0,
        fundingCollected: 0, notionalDelta: 0, fillPrice: 0, unpaidLoss: 0, penalty: 0, reward: 0, overshoot: 0 };
}

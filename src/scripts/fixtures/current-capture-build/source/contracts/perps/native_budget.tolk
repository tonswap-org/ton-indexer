tolk 1.5.0

import "../shared/jetton/jetton_slots"
import "@stdlib/gas-payments"
import "../shared/risk/change_box"

// At least 1.22 times the costliest measured handler, rounded up to the next 1,000: a full-state targeted partial
// liquidation of a 10x position that overtakes a filled pending increase, returns its deposit with nothing owed to the
// trader and pays the liquidator's reward in a second transfer, on a book holding PX_MARKET_CAP (1,024) markets:
// 243,405 gas (tests/perps/PerpsStateGas.spec.ts), and 463 more on a listed market, whose payout or loss also moves the
// listed markets' net loss (tests/perps/PerpsListedCap.spec.ts). No handler visits every market, so each doubling of the
// markets adds only the depth of their dictionary, about 600 gas.
const PX_HANDLER_GAS = 298000;
const PX_BOUNCE_GAS = 250000;
// Refresh reply that evaluates at most PX_SWEEP_SPAN positions from the market's persisted cursor, after the one the
// liveness scan is timing (px_unsafe), by the same rule: 162,521 gas with PX_MARKET_CAP (1,024) markets, the costliest
// of eight block seeds (which order the activity before it expires), on a full-state book whose reply also takes a
// sample that drops the level (an event) and resets the market's draw against the fund's kept target, re-evaluates the
// timed position and records it unliquidated (an event), and queries the pool to liquidate the worst position. It grows
// about 1,200 gas per doubling of the markets, so this budget is what bounds PX_MARKET_CAP.
const PX_SWEEP_GAS = 199000;
const PX_SWEEP_SPAN = 6;
// Positions an admission reply passes to the liveness scan, after the one it is timing (px_unsafe).
const PX_ADMIT_SPAN = 2;
const PX_EXPIRY_SCAN = 4;

fun px_leg(ledger: JettonLedger): coins { return ledger.legValue(0, 0, 0, 0, PX_BOUNCE_GAS); }
fun px_rv_target_value(): coins {
    return calculateGasFee(BASECHAIN, 60000) + calculateGasFee(BASECHAIN, PX_HANDLER_GAS)
        + calculateStorageFee(BASECHAIN, 157680000, 1000, 2)
        + calculateForwardFee(BASECHAIN, 900, 1) + calculateForwardFee(BASECHAIN, 1300, 2);
}
// RiskVault's quote for collecting the record of an idle key.
fun px_rv_collect_value(): coins { return calculateGasFee(BASECHAIN, 40000) + calculateForwardFee(BASECHAIN, 1300, 2); }
// RiskVault's settlement quote plus px_rv_collect_value(): the collection that follows the acknowledgement that
// leaves the key idle is paid from the same attachment.
fun px_rv_settle_value(ledger: JettonLedger): coins {
    return calculateGasFee(BASECHAIN, 80000) + calculateGasFee(BASECHAIN, 100000)
        + ledger.legValue(0, 0, 32, 1, 250000) + calculateForwardFee(BASECHAIN, 900, 1)
        + 3 * calculateForwardFee(BASECHAIN, 1300, 2) + rv_change_box_value() + calculateGasFee(BASECHAIN, 40000);
}

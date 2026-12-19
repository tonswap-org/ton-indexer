tolk 1.5.0

import "../shared/jetton/jetton_slots"
import "@stdlib/gas-payments"
import "../shared/risk/change_box"

// At least 1.22 times the costliest measured handler, rounded up to the next 1,000: a full-state targeted liquidation
// that refunds a pending deposit and pays a trader remainder in two transfers (tests/perps/PerpsStateGas.spec.ts).
const PX_HANDLER_GAS = 265000;
const PX_BOUNCE_GAS = 250000;
// Refresh reply that evaluates at most PX_SWEEP_SPAN positions from the market's persisted cursor.
const PX_SWEEP_GAS = 150000;
const PX_SWEEP_SPAN = 6;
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

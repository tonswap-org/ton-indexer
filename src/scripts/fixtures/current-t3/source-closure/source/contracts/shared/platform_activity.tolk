tolk 1.5.0

import "@stdlib/gas-payments";
import "@gen/op/automation";
import "./utils/error_codes";

// A notice only supplies excess routing. The vault chooses all work from its own table.
struct (0x47564143) PlatformActivity { refundTo: address }

// A full-table dispatch measured 42,312 gas. The 51,000 execution allowance is separate from the work contribution.
const ACTIVITY_SCAN_GAS = 61000;
const ACTIVITY_WORK_GAS = 10000;
fun activity_work_cap(): coins { return calculateGasFeeWithoutFlatPrice(BASECHAIN, ACTIVITY_WORK_GAS); }
// The pinned relay only decodes the notice, reserves its balance and forwards it (4,612 gas).
const ACTIVITY_RELAY_GAS = 5800;

fun activity_forward_fee(): coins { return calculateForwardFee(BASECHAIN, 1000, 1); }
fun activity_vault_value(): coins {
    return calculateGasFee(BASECHAIN, ACTIVITY_SCAN_GAS) + activity_forward_fee();
}
fun activity_relay_value(): coins {
    return calculateGasFee(BASECHAIN, ACTIVITY_RELAY_GAS) + activity_forward_fee() + activity_vault_value();
}
// Release-bound peers are appended as a basechain address. An empty tail is a historical unbound deployment.
fun platform_activity_peer(tail: slice): address? {
    if (tail.isEmpty()) { return null; }
    val peer = tail.loadAddress();
    tail.assertEnd();
    assert (peer.getWorkchain() == BASECHAIN) throw ERR_JETTON_DEST;
    return peer;
}
fun activity_pool_cost(): coins { return activity_relay_value() + activity_forward_fee(); }
// The relay and vault refuse other workchains; that caller's unused budget stays with the relay.
fun activity_refund(to: address, relay: address): address { return to.getWorkchain() == BASECHAIN ? to : relay; }
fun pool_send_activity(relay: address, refundTo: address) {
    createMessage({bounce: BounceMode.NoBounce, dest: relay, value: activity_relay_value(),
        body: PlatformActivity { refundTo }})
        .send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}

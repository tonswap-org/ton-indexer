tolk 1.5.0

import "@stdlib/exotic-cells";
import "@gen/op/jetton";
import "@gen/op/restricted_owed_claim_receipt";

struct (0x4a535053) JettonSnapshotRequest {}
struct (0x4a535043) JettonSnapshotCredit { protectedCredits: uint256; acceptedTransfers: uint256 }
struct JettonReconciliation { handled: uint256; restored: uint256 }

fun jetton_exact_tag(c: cell, tag: int): bool {
    val (s,exotic) = c.beginParseSpecial();
    return !exotic && s.remainingBitsCount() == 32 && s.remainingRefsCount() == 0 && s.preloadUint(32) == tag;
}
// The claim receipt is the marker and one reference: the forward payload the failed payout carried (an
// empty cell when the payout had none, or when the receipt marks a payout that was never a debt).
fun jetton_receipt_shape(s: slice): bool {
    return s.remainingBitsCount() == 32 && s.remainingRefsCount() == 1 && s.preloadUint(32) == OP_OWED_CLAIM_RECEIPT;
}
fun jetton_is_claim_receipt(payload: cell): bool {
    val (s,exotic) = payload.beginParseSpecial();
    return !exotic && jetton_receipt_shape(s);
}
// A forward payload (TEP-74 Either) is protected unless it is a claim receipt, inline or in its one reference.
// One shape check serves both forms, which keeps the T3 wallet's code, whose rent the wallet itself prices, at 66 cells.
fun jetton_protected_payload(either: cell): bool {
    var (s,exotic) = either.beginParseSpecial();
    if (!exotic && s.remainingBitsCount() != 0 && s.loadBool()) {
        exotic = s.remainingBitsCount() != 0 || s.remainingRefsCount() != 1;
        if (!exotic) { (s,exotic) = s.loadRef().beginParseSpecial(); }
    }
    return exotic || !jetton_receipt_shape(s);
}

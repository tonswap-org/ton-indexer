tolk 1.5.0
import "../jetton/tep74_codec";

// Shared RiskVault wire layouts. Peer authentication belongs to the receiving contract.
// Ordinary deposits end after bucketId. A loss collection appends its authenticated payer.
struct (0x52564344) RvDeposit { bucketId: uint16; payer: RemainingBitsAndRefs }
struct (0x50435245) PxCollection { bucketId: uint16; payer: address }

// A target names who paid for it; the answer echoes that address so the controller can return
// the value of an answer it no longer expects.
struct (0x52565447) RvTarget {
    actionId: uint64
    bucketId: uint16
    positionId: uint256
    notional: coins
    reserved: coins
    excessTo: address
}

struct (0x52565441) RvTargetAnswer {
    actionId: uint64
    bucketId: uint16
    positionId: uint256
    status: uint8
    reason: uint16
    notional: coins
    reserved: coins
    excessTo: address
}

struct (0x52565354) RvSettle {
    actionId: uint64
    bucketId: uint16
    positionId: uint256
    payout: coins
    notional: coins
    reserved: coins
    recipient: address
}

// Only the tagged economic terms are journaled. Each delivery names its own native payer.
struct RvSettleDelivery {
    terms: RvSettle
    excessTo: Cell<address>
}
fun rv_settle_delivery(terms: Cell<RvSettle>, payer: address): cell {
    return beginCell().storeSlice(terms.beginParse()).storeRef(payer.toCell()).endCell();
}

struct (0x52565348) RvSettled {
    actionId: uint64
    bucketId: uint16
    positionId: uint256
    paid: coins
    applied: bool
    excessTo: address
}

struct (0x46535750) HolderFeeSweep { queryId: uint64 }
struct (0x52565253) SettleRetry { queryId: uint64; positionId: uint256 }
// Only a bucket's controller or payout hook collects one of its liability records; excessTo receives the
// record's deposit and the rest of the value.
struct (0x52564743) RvCollect { queryId: uint64; bucketId: uint16; positionId: uint256; excessTo: address }

const RV_TARGET_APPLIED = 1
const RV_TARGET_REJECTED = 2
const RV_REASON_STALE = 1
const RV_REASON_PAUSED = 3
const RV_REASON_INSUFFICIENT = 4
const RV_REASON_UNDER_RESERVED = 5
const RV_REASON_CAPACITY = 6
const RV_REASON_OVER_BUCKET_CAP = 7

// Used after an authenticated notification; malformed payloads must not throw.
fun rv_deposit_bucket(body: slice): int {
    if (body.remainingBitsCount() != 48 || body.remainingRefsCount() != 0) { return -1; }
    if (body.loadUint(32) != 0x52564344) { return -1; }
    return body.loadUint(16);
}

// Only the bound bucket controller may nominate the originating payer of a loss deposit.
fun rv_marked_deposit(body: slice, tag: uint32): (int, address?) {
    if (body.remainingBitsCount() != 315 || body.remainingRefsCount() != 0 || body.loadUint(32) != tag) {
        return (-1, null);
    }
    val bucket = body.loadUint(16);
    val payer = body.tryLoadStdAddress();
    if (payer == null || payer!.getWorkchain() != 0 || !body.isEmpty()) { return (-1, null); }
    return (bucket, payer);
}

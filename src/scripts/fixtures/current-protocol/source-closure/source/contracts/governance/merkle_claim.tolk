tolk 1.5.0

import "@gen/op/tep";
import "@stdlib/gas-payments"
import "@stdlib/tvm-dicts"
import "genesis_types"
import "../shared/jetton/jetton_slots"
import "../shared/jetton/jetton_sweep"
import "../shared/jetton/jetton_quotes"
import "../shared/jetton/tep74_codec"
import "../shared/jetton/tep89_codec"
import "../shared/utils/error_codes"
import "@gen/op/governance"
import "@gen/op/jetton"

// Qualification checks these bounds with full bitmap and vesting dictionaries.
const MC_CLAIM_GAS = 60000
const MC_TAIL_GAS = 20000
const MC_BOUNCE_GAS = 60000
const MC_OWED_CAP = 512
const MC_ALLOW_GAS = 30000
const MCRP_GAS = 8000
const MC_RENT_SECONDS = 315360000

struct (0x4d434556) MerkleClaimEvent { kind: uint8; index: uint32; recipient: address; amount: uint120 }

fun MerkleClaimStorage.load(): MerkleClaimStorage { return MerkleClaimStorage.fromCell(contract.getData()); }
fun MerkleClaimStorage.save(self) { contract.setData(self.toCell()); }

// Read only the ledger reference used by the wallet and recovery getters.
@inline_ref
fun merkle_claim_ledger(): JettonLedger {
    val st = lazy MerkleClaimStorage.load();
    val assets = lazy st.assets.load();
    return assets.ledger.load();
}

fun vest_bit_length(value: int): int asm "UBITSIZE"
fun builder.vestZeros(self, length: int): builder asm "STZEROES"
fun slice.vestLeadingZeros(self): int asm "SDCNTLEAD0"

const VEST_WIDE_MIN = 1 << 119;
const VEST_FULL_MASK = 255;
const VEST_SPARSE_TAG = 256;

// One set bit every nine or ten positions, respectively, for eight copies.
const VEST_HEADER_COPIES = ((1 << 72) - 1) / 511;
const VEST_PREFIX_DIGITS = ((1 << 80) - 1) / 1023;

@inline
fun builder.storeSparseHeader(mutate self, mask: int): self {
    return self.storeUint(1, 1).storeUint(mask, 8);
}

@inline
fun vest_group_first(total: uint120, slot: int, amount: uint120): builder {
    if (total >= VEST_WIDE_MIN) {
        return beginCell().storeSparseHeader(1 << slot).storeUint(amount, 120);
    }
    val width = vest_bit_length(total);
    return beginCell().vestZeros(slot * width).storeUint(amount, width).vestZeros((7 - slot) * width);
}

// IFRET advances the repeat on a positive amount. A dense hole breaks it with null.
fun vest_has_zero_lane(lanes: slice, count: int): bool asm """
    REPEATBRK:<{ 120 LDU SWAP IFRET DROP PUSHNULL RETALT }> ISNULL
"""

// The bounded call puts only the error below the payload. Unpack the lanes, then
// consume every nonzero integer, including the error itself. On a zero the
// original error is still at the bottom, regardless of the caller's stack.
fun vest_require_sparse_lanes(lanes: slice, count: int, shapeOk: bool, error: int): void asm(error lanes count shapeOk) """
    IFNOT:<{ 2DROP THROWANY }>
    <{
        REPEAT:<{ 120 LDU }> DROP
        DEPTH REPEAT:<{ IFRET DEPTH DEC DROPX THROWANY }>
    }> PUSHCONT 3 0 CALLXARGS
"""

@inline_ref
fun vest_sparse_offset(header: int, slot: int, lanes: slice): int {
    // Bit i in copy i lands at 10*i. Keep those eight bits and the tag at bit eight.
    val spread = (header * VEST_HEADER_COPIES) & (VEST_PREFIX_DIGITS | VEST_SPARSE_TAG);
    // Shifting and adding copies gives digit i the number of occupied slots below i.
    // Digits 1 through 8 carry the tag in bit eight, above the prefix count.
    val prefixes = spread * (VEST_PREFIX_DIGITS << 10);
    // A missing tag sets bit eight of count. Eight occupied slots fold to zero.
    // Neither can match the length of a nonempty payload in one cell.
    val count = ((prefixes >> 80) & (VEST_SPARSE_TAG | 7)) ^ VEST_SPARSE_TAG;
    val offset = 120 * ((prefixes >> (10 * slot)) & 7);
    val shapeOk = lanes.remainingBitsCount() == count * 120;
    vest_require_sparse_lanes(lanes, count, shapeOk, ERR_GOVERNANCE_CONFIG);
    return offset;
}

struct VestLane { prefix: slice; width: int; accepted: uint120; suffix: slice; header: int }

@inline
fun VestGroup.split(self, slot: int, total: uint120): VestLane {
    var tail = self.lanes;
    val (bits, refs) = tail.remainingBitsAndRefsCount();
    if ((bits & 7) != 0) {
        // The top bit of a uint120 exceeds the ref count only for a wide, reference-free group.
        // In this branch 128 bits is impossible. The shortest sparse group has 129 bits.
        assert (((total >> 119) > refs) & (bits > 127)) throw ERR_GOVERNANCE_CONFIG;
        val header = tail.loadUint(9);
        val bit = 1 << slot;
        val offset = vest_sparse_offset(header, slot, tail);
        val prefix = tail.loadBits(offset);
        val accepted = (header & bit) != 0 ? tail.loadUint(120) : 0;
        return { prefix, width: 120, accepted, suffix: tail, header };
    }
    val width = bits >> 3;
    val minWidth = total >= VEST_WIDE_MIN ? 120 : 1;
    assert ((width >= minWidth) & (width <= 120) & (refs == 0)) throw ERR_GOVERNANCE_CONFIG;
    val prefix = tail.loadBits(slot * width);
    val accepted = tail.loadUint(width);
    return { prefix, width, accepted, suffix: tail, header: 0 };
}

// Unmarked 960-bit groups may already have holes. Omit the updated slot
// immediately on removal, then check the other lanes before reusing the payload.
@inline_ref
fun vest_pack_wide(data: builder, slots: int): builder? {
    var rest = data.toSlice();
    if (!vest_has_zero_lane(rest, slots == VEST_FULL_MASK ? 8 : 7)) {
        return slots == VEST_FULL_MASK ? data : beginCell().storeSparseHeader(slots).storeBuilder(data);
    }
    var payload = beginCell();
    var mask = 0;
    while (slots != 0) {
        val bit = slots & -slots;
        val amount = rest.loadUint(120);
        if (amount != 0) { mask |= bit; payload.storeUint(amount, 120); }
        slots ^= bit;
    }
    if (mask == 0) { return null; }
    return beginCell().storeSparseHeader(mask).storeBuilder(payload);
}

// A claim strictly increases the accepted amount. Only a refusal can remove a slot.
@inline
fun VestLane.replace(self, slot: int, amount: uint120, total: uint120, isClaim: bool): builder? {
    if (self.header != 0) {
        val bit = 1 << slot;
        val header = !isClaim && amount == 0 ? self.header & ~bit : self.header | bit;
        if (!isClaim && header == VEST_SPARSE_TAG) { return null; }
        var group = beginCell();
        if (header != (VEST_SPARSE_TAG | VEST_FULL_MASK)) { group.storeUint(header, 9); }
        group.storeSlice(self.prefix);
        if (isClaim || amount != 0) { group.storeUint(amount, 120); }
        return group.storeSlice(self.suffix);
    }
    // split already requires every dense lane in a wide campaign to be 120 bits.
    if (total >= VEST_WIDE_MIN) {
        var group = beginCell().storeSlice(self.prefix);
        if (isClaim || amount != 0) { group.storeUint(amount, 120); }
        return vest_pack_wide(group.storeSlice(self.suffix),
            isClaim || amount != 0 ? VEST_FULL_MASK : VEST_FULL_MASK ^ (1 << slot));
    }
    val group = beginCell().storeSlice(self.prefix).storeUint(amount, self.width).storeSlice(self.suffix);
    if (!isClaim && amount == 0 && self.prefix.vestLeadingZeros() == self.prefix.remainingBitsCount()
        && self.suffix.vestLeadingZeros() == self.suffix.remainingBitsCount()) { return null; }
    return group;
}
fun map<uint32, VestGroup>.setPacked(mutate self, key: uint32, group: builder) {
    var root = self.toLowLevelDict();
    root.uDictSetBuilder(32, key, group);
    self = createMapFromLowLevelDict<uint32, VestGroup>(root);
}
fun MerkleClaimStorage.bitmapValue(self, index: uint32): uint256 {
    val entry = self.bitmap.get((index >> 8) as uint16);
    return entry.isFound ? entry.loadValue() : 0;
}
fun merkle_claim_keep(exists: bool): coins {
    val entry = calculateStorageFee(BASECHAIN, MC_RENT_SECONDS, 1300, 2);
    return exists ? entry / 10 : entry;
}
@inline
fun merkle_claim_value(ts: JettonSlot, keep: coins, reports: bool, flags: uint8, gas: int): coins {
    val forwardFee = calculateForwardFee(BASECHAIN, 1000, 1);
    return calculateGasFee(BASECHAIN, gas) + keep + forwardFee
        + (reports ? calculateGasFee(BASECHAIN, MCRP_GAS) + forwardFee : 0 as coins)
        + jetton_leg_value(ts.walletGas, ts.walletGram, ts.budget.load(),
            flags == MC_PROTOCOL ? jetton_notify_value() : 0, 0, 0, MC_BOUNCE_GAS);
}
fun merkle_claim_log(kind: uint8, index: uint32, recipient: address, amount: uint120) {
    createExternalLogMessage({ dest: createAddressNone(), body: MerkleClaimEvent { kind, index, recipient, amount } })
        .send(SEND_MODE_IGNORE_ERRORS);
}

fun onBouncedMessage(in: InMessageBounced) {
    var st = MerkleClaimStorage.load();
    var assets = st.assets.load();
    var ledger = assets.ledger.load();
    var sweeps = JettonSweeps.fromCell(assets.sweeps);
    val r = JettonSweeps.onBounce(mutate sweeps, ledger, in.senderAddress, in.bouncedBody, true);
    if (r.dirty) { assets.sweeps = sweeps.toCell(); st.assets = assets.toCell(); }
    val b = r.b;
    // Save window credits together with the leaf rollback. A sweep or owed
    // receipt must be handled before its query can be interpreted as an index.
    val transfer = (b.kind == 1) & (b.slot == 0) & !r.probe;
    if (!transfer | b.claimReceipt | (b.payload != null) | (b.payloadTag != 0) | (b.queryId >> 35 != 0)) {
        var dirty = r.dirty;
        if (r.probe) {
            jetton_bounce_excess(b.excessTo, b.queryId, in.valueCoins, 0);
        } else if (transfer && b.claimReceipt && b.destination != null && b.destination! == assets.treasury) {
            ledger.bounceToOwed(b, assets.treasury, in.valueCoins, MC_OWED_CAP);
            assets.ledger = ledger.toCell(); st.assets = assets.toCell(); dirty = true;
        }
        if (dirty) { st.save(); }
        return;
    }
    val index = (b.queryId & 0xffffffff) as uint32;
    val campaign = st.campaign.load();
    if (index >= campaign.count) {
        if (r.dirty) { st.save(); }
        return;
    }
    val kind = b.queryId >> 32;
    if ((kind & 1) != 0) {
        val key = index >> 3;
        val entry = st.vesting.get(key);
        if (entry.isFound) {
            val slot = index & 7;
            val lane = entry.loadValue().split(slot, campaign.total);
            val group = lane.replace(slot, max(0, lane.accepted - b.amount) as uint120, campaign.total, false);
            if (group == null) { st.vesting.delete(key); }
            else { st.vesting.setPacked(key, group); }
        }
    } else {
        val key = (index >> 8) as uint16;
        val remaining = st.bitmapValue(index) & ~(1 << (index & 255));
        if (remaining == 0) { st.bitmap.delete(key); }
        else { st.bitmap.set(key, remaining); }
    }
    st.acceptedTotal = max(0, st.acceptedTotal - b.amount) as uint120;
    if ((kind & 6) == 4) { st.acceptedDeferred = max(0, st.acceptedDeferred - b.amount) as uint120; }
    st.save();
    merkle_claim_log(2, index, b.destination!, b.amount as uint120);
    jetton_bounce_excess(b.excessTo, b.queryId, in.valueCoins, 0);
}

fun on_take(sender: address, body: slice) {
    var st = MerkleClaimStorage.load();
    var assets = st.assets.load();
    var ledger = assets.ledger.load();
    val take = ledger.checkTake(sender, body);
    if (take == null || take.wallet == st.governance || take.wallet == assets.treasury) { return; }
    ledger.commitTake(take);
    assets.ledger = ledger.toCell();
    st.assets = assets.toCell();
    st.save();
}

fun on_claim(sender: address, value: coins, body: slice) {
    val msg = MerkleClaim.fromSlice(body);
    var st = MerkleClaimStorage.load();
    val assets = lazy st.assets.load();
    val ledger = assets.ledger.load();
    val campaign = st.campaign.load();
    val ts = ledger.slots.mustGet(0, ERR_JETTON_SLOT);
    val now = blockchain.now();
    assert ((ts.wallet != null) & (now >= campaign.start)) throw ERR_GOVERNANCE_CONFIG;
    val leaf = merkle_claim_leaf(campaign, msg.proof, msg.index);
    assert ((leaf.flags == 0) | (sender == leaf.recipient)) throw ERR_GOVERNANCE_UNAUTHORIZED;
    val vested = merkle_vested(leaf.amount, leaf.cliffSeconds, leaf.vestingSeconds, campaign.start, now);
    var exists = false;
    var release = leaf.amount;
    if (leaf.vestingSeconds == 0) {
        val bit = 1 << (msg.index & 255);
        val entry = st.bitmap.get((msg.index >> 8) as uint16);
        exists = entry.isFound;
        val bitmap: uint256 = exists ? entry.loadValue() : 0;
        assert ((bitmap & bit) == 0 && vested == leaf.amount) throw ERR_GOVERNANCE_CONFIG;
        st.bitmap.set((msg.index >> 8) as uint16, bitmap | bit);
    } else {
        val key = msg.index >> 3;
        val slot = msg.index & 7;
        val entry = st.vesting.get(key);
        exists = entry.isFound;
        var group: builder;
        if (exists) {
            val lane = entry.loadValue().split(slot, campaign.total);
            release = vested - lane.accepted;
            assert (release > 0) throw ERR_GOVERNANCE_CONFIG;
            group = lane.replace(slot, vested, campaign.total, true)!;
        } else {
            release = vested;
            assert (release > 0) throw ERR_GOVERNANCE_CONFIG;
            group = vest_group_first(campaign.total, slot, vested);
        }
        st.vesting.setPacked(key, group);
    }
    val deferred = (leaf.cliffSeconds | leaf.vestingSeconds) != 0;
    val reports = (leaf.flags == 0) & deferred;
    val keep = merkle_claim_keep(exists);
    // Price before saving; an underfunded bounceable claim cannot consume its leaf.
    val gas = getGasConsumedAtTheMoment() + MC_TAIL_GAS;
    val minimum = merkle_claim_value(ts, keep, reports, leaf.flags, gas);
    assert (value >= minimum) throw ERR_JETTON_VALUE;
    st.acceptedTotal += release;
    if (reports) { st.acceptedDeferred += release; }
    st.save();
    merkle_claim_log(1, msg.index, leaf.recipient, release);
    if (reports) {
        createMessage({ bounce: BounceMode.NoBounce, dest: st.governance, value: calculateGasFee(BASECHAIN, MCRP_GAS),
            body: ClaimedReport { deferred: st.acceptedDeferred } })
            .send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_IGNORE_ERRORS);
    }
    reserveGramsOnBalance(contract.getOriginalBalance() - value + keep,
        RESERVE_MODE_EXACT_AMOUNT | RESERVE_MODE_BOUNCE_ON_ACTION_FAIL);
    val kind = (leaf.vestingSeconds > 0 ? 1 : 0) | (leaf.flags << 1) | (deferred ? 4 : 0);
    // sendTransfer validates the proven destination and caller before the transaction commits.
    ledger.sendTransfer(0, { queryId: (kind << 32) | msg.index, amount: release as coins, destination: leaf.recipient,
        excessTo: sender, forwardGram: leaf.flags == MC_PROTOCOL ? jetton_notify_value() : 0, forwardPayload: null },
        0, SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}

fun on_notification(sender: address, value: coins, body: slice) {
    var st = MerkleClaimStorage.load();
    var assets = st.assets.load();
    var ledger = assets.ledger.load();
    var sweeps = JettonSweeps.fromCell(assets.sweeps);
    val r = JettonSweeps.onNotification(mutate sweeps, ledger, sender, body);
    if (r.dirty) { assets.sweeps = sweeps.toCell(); }
    if (r.kind == 2) {
        jetton_sweep_pay(mutate ledger, r, assets.treasury, value, 0, null);
        assets.ledger = ledger.toCell();
    }
    if (r.dirty || r.kind == 2) { st.assets = assets.toCell(); st.save(); }
}

fun MerkleClaimStorage.liabilities(self, ledger: JettonLedger, slot: uint8): coins {
    return slot == 0 ? self.campaign.load().total - self.acceptedTotal + ledger.owedTotal(slot) : 0;
}

fun on_sweep_plain(sender: address, value: coins, body: slice) {
    var st = MerkleClaimStorage.load();
    var assets = st.assets.load();
    var ledger = assets.ledger.load();
    var sweeps = JettonSweeps.fromCell(assets.sweeps);
    val op = body.preloadUint(32);
    if (op == OP_SWEEP_ALLOW) {
        val msg = SweepAllow.fromSlice(body);
        assert (sender == st.governance) throw ERR_GOVERNANCE_UNAUTHORIZED;
        assert (value >= get_min_allow()) throw ERR_JETTON_VALUE;
        sweeps.allow(ledger, msg.slot, msg.amount);
    } else if (op == OP_SWEEP_PROBE) {
        val msg = SweepProbe.fromSlice(body);
        sweeps.probe(ledger, msg.slot, st.liabilities(ledger, msg.slot), sender, value, MC_BOUNCE_GAS);
    } else if (op == OP_CLAIM_ARCHIVED) {
        val msg = ClaimArchived.fromSlice(body);
        assert (msg.owner == assets.treasury) throw ERR_JETTON_DEST;
        ledger.claimArchived(msg, sender, value, false, MC_BOUNCE_GAS, 0);
    } else {
        val msg = ClaimOwed.fromSlice(body);
        assert (msg.owner == assets.treasury) throw ERR_JETTON_DEST;
        ledger.claim(msg.slot, msg.owner, msg.queryId, sender, value, false, MC_BOUNCE_GAS, 0);
    }
    assets.ledger = ledger.toCell(); assets.sweeps = sweeps.toCell(); st.assets = assets.toCell(); st.save();
}

fun onInternalMessage(in: InMessage) {
    if (in.body.isEmpty()) { return; }
    assert (in.body.remainingBitsCount() >= 32) throw ERR_GOVERNANCE_CONFIG;
    val op = in.body.preloadUint(32);
    if (op == OP_TEP74_EXCESSES) { return; }
    if (op == OP_TEP74_TRANSFER_NOTIFICATION) { on_notification(in.senderAddress, in.valueCoins, in.body); return; }
    if (op == OP_SWEEP_ALLOW || op == OP_SWEEP_PROBE || op == OP_CLAIM_OWED || op == OP_CLAIM_ARCHIVED) {
        on_sweep_plain(in.senderAddress, in.valueCoins, in.body); return;
    }
    if (op == OP_TEP89_TAKE_WALLET_ADDRESS) { on_take(in.senderAddress, in.body); return; }
    if (op == OP_MERKLE_CLAIM) { on_claim(in.senderAddress, in.valueCoins, in.body); return; }
    if (op == OP_DISCOVER_WALLETS) {
        val msg = DiscoverWallets.fromSlice(in.body);
        val ledger = merkle_claim_ledger();
        assert (in.valueCoins >= ledger.minDiscover()) throw ERR_JETTON_VALUE;
        ledger.discover();
        return;
    }
    throw ERR_GOVERNANCE_CONFIG;
}

get fun get_campaign(): Campaign {
    val st = lazy MerkleClaimStorage.load();
    return st.campaign.load();
}
get fun get_leaf(proof: cell, index: uint32): MerkleLeaf { return merkle_claim_leaf(get_campaign(), proof, index); }
get fun get_vested(amount: uint120, cliff: uint32, vesting: uint32, at: uint32): uint120 {
    return merkle_vested(amount, cliff, vesting, get_campaign().start, at);
}
get fun get_claimed(index: uint32): (bool, uint120) {
    val st = lazy MerkleClaimStorage.load();
    val entry = st.vesting.get(index >> 3);
    var accepted: uint120 = 0;
    if (entry.isFound) { accepted = entry.loadValue().split(index & 7, st.campaign.load().total).accepted; }
    return ((st.bitmapValue(index) & (1 << (index & 255))) != 0, accepted);
}
get fun get_totals(): (uint120, uint120) {
    val st = lazy MerkleClaimStorage.load();
    return (st.acceptedTotal, st.acceptedDeferred);
}
get fun get_claim_value(index: uint32, cliff: uint32, vesting: uint32, flags: uint8): coins {
    val st = lazy MerkleClaimStorage.load();
    assert (index < st.campaign.load().count && flags <= MC_PROTOCOL) throw ERR_GOVERNANCE_CONFIG;
    val exists = vesting > 0 ? st.vesting.exists(index >> 3) : st.bitmap.exists((index >> 8) as uint16);
    return merkle_claim_value(st.assets.load().ledger.load().slots.mustGet(0, ERR_JETTON_SLOT), merkle_claim_keep(exists),
        (cliff > 0 || vesting > 0) && flags == 0, flags, MC_CLAIM_GAS);
}
get fun get_jetton_slots(): map<uint8, JettonSlot> { return merkle_claim_ledger().slots; }
get fun get_min_discover(): coins { return merkle_claim_ledger().minDiscover(); }
get fun get_jetton_liabilities(slot: uint8): coins {
    val st = lazy MerkleClaimStorage.load();
    return st.liabilities(st.assets.load().ledger.load(), slot);
}
get fun get_min_allow(): coins {
    return calculateGasFee(BASECHAIN, MC_ALLOW_GAS) + calculateStorageFee(BASECHAIN, 5 * 31536000, 2500, 4);
}
get fun get_treasury(): address { return MerkleClaimStorage.load().assets.load().treasury; }
get fun get_min_sweep(slot: uint8): coins { return merkle_claim_ledger().jetton_min_sweep(slot, MC_BOUNCE_GAS); }
get fun get_min_claim(slot: uint8): coins { return merkle_claim_ledger().jetton_min_claim(slot, MC_BOUNCE_GAS); }
get fun get_sweep(slot: uint8): SweepSlot { return MerkleClaimStorage.load().assets.load().sweeps.load().get(slot); }
get fun get_owed(slot: uint8, owner: address): coins { return merkle_claim_ledger().owedOf(slot, owner); }
get fun get_owed_book(slot: uint8): (coins, int) {
    val ledger = merkle_claim_ledger();
    return (ledger.owedTotal(slot), ledger.owedCount(slot));
}
get fun get_unattributed_surplus(slot: uint8, balance: coins): (coins, coins, coins) {
    val liability = get_jetton_liabilities(slot);
    return (liability, max(balance - liability, 0), max(liability - balance, 0));
}
// Five years at the generator's cell ceiling, including a full-cell bit bound.
get fun get_rent_target(): coins { return calculateStorageFee(BASECHAIN, 5 * 31536000, 50000 * 1023, 50000); }

get fun get_owed_archive(slot: uint8): (uint65, uint256, coins) { return merkle_claim_ledger().owedArchive(slot); }
get fun get_min_archive_claim(slot: uint8): coins { return merkle_claim_ledger().jetton_min_archive_claim(slot, MC_BOUNCE_GAS); }

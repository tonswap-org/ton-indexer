tolk 1.5.0

import "@stdlib/gas-payments";
import "@stdlib/exotic-cells";
import "../shared/utils/error_codes";
import "@gen/op/referral";

const REFERRAL_MAX_LINKS = 24576;
const REFERRAL_LINK_PRICE = 50000000;
const REFERRAL_LINK_GAS = 260000;
const REFERRAL_QUERY_GAS = 140000;

struct ReferralRegistryStorage {
    // The wire stores a 64-bit instance followed by a 32-bit count. The cap prevents a carry into the instance.
    instanceAndCount: uint96;
    links: map<address, address>;
}
struct ReferralLinkPayload { queryId: uint64; sponsor: address }
struct ReferralQueryPayload { queryId: uint64; user: address; echo: cell }
struct ReferralAncestors { l1: address?; l2: address?; l3: address? }
struct (0x52525552) ReferralUpline { queryId: uint64; user: address; upline: Cell<ReferralAncestors>; echo: cell }

fun ReferralRegistryStorage.linkCount(self): int { return self.instanceAndCount & 0xffffffff; }
fun ReferralRegistryStorage.load(): ReferralRegistryStorage { return ReferralRegistryStorage.fromCell(contract.getData()); }
fun referral_sponsor(links: map<address, address>, owner: address): address? {
    val found = links.get(owner); return found.isFound ? found.loadValue() : null;
}
@inline_ref
fun referral_upline(owner: address): ReferralAncestors {
    val links = ReferralRegistryStorage.load().links;
    val first = links.get(owner);
    if (!first.isFound) { return { l1: null, l2: null, l3: null }; }
    val l1 = first.loadValue();
    val second = links.get(l1);
    if (!second.isFound) { return { l1, l2: null, l3: null }; }
    val l2 = second.loadValue();
    return { l1, l2, l3: referral_sponsor(links, l2) };
}
fun referral_min_value(op: int): coins {
    if (op == OP_REFERRAL_LINK) {
        return REFERRAL_LINK_PRICE + calculateGasFee(BASECHAIN, REFERRAL_LINK_GAS) + calculateForwardFee(BASECHAIN, 700, 1);
    }
    assert (op == OP_REFERRAL_UPLINE_QUERY) throw ERR_REFERRAL_UNKNOWN;
    return calculateGasFee(BASECHAIN, REFERRAL_QUERY_GAS) + calculateForwardFee(BASECHAIN, 3100, 4);
}
fun onInternalMessage(in: InMessage) {
    if (in.body.isEmpty()) { return; }
    val sender = in.senderAddress;
    var body = in.body;
    val op = body.loadUint(32);
    assert (sender.getWorkchain() == BASECHAIN) throw ERR_REFERRAL_VALUE;
    if (op == OP_REFERRAL_LINK) {
        assert (in.valueCoins >= referral_min_value(OP_REFERRAL_LINK)) throw ERR_REFERRAL_VALUE;
        var st = ReferralRegistryStorage.load();
        val msg = ReferralLinkPayload.fromSlice(body);
        assert (msg.sponsor.getWorkchain() == BASECHAIN) throw ERR_REFERRAL_CYCLE;
        assert (msg.sponsor != sender) throw ERR_REFERRAL_CYCLE;
        assert (st.linkCount() < REFERRAL_MAX_LINKS) throw ERR_REFERRAL_FUNDS;
        // Only a one- or two-edge path back to the sender can close a forbidden cycle.
        val parentEntry = st.links.get(msg.sponsor);
        if (parentEntry.isFound) {
            val parent = parentEntry.loadValue();
            assert (parent != sender) throw ERR_REFERRAL_CYCLE;
            val grandparent = st.links.get(parent);
            if (grandparent.isFound) { assert (grandparent.loadValue() != sender) throw ERR_REFERRAL_CYCLE; }
        }
        assert (st.links.addIfNotExists(sender, msg.sponsor)) throw ERR_REFERRAL_ALREADY_SET;
        st.instanceAndCount += 1; contract.setData(st.toCell());
        reserveGramsOnBalance(max(contract.getOriginalBalance() - in.valueCoins, 0) + REFERRAL_LINK_PRICE,
            RESERVE_MODE_EXACT_AMOUNT | RESERVE_MODE_BOUNCE_ON_ACTION_FAIL);
        createMessage({ bounce: BounceMode.NoBounce, dest: sender, value: 0 })
            .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
        return;
    }
    assert (op == OP_REFERRAL_UPLINE_QUERY) throw ERR_REFERRAL_UNKNOWN;
    assert (in.valueCoins >= referral_min_value(OP_REFERRAL_UPLINE_QUERY)) throw ERR_REFERRAL_VALUE;
    val msg = ReferralQueryPayload.fromSlice(body);
    val (echo, exotic) = msg.echo.beginParseSpecial();
    assert (msg.user.getWorkchain() == BASECHAIN) throw ERR_REFERRAL_UNKNOWN;
    assert (!exotic) throw ERR_REFERRAL_UNKNOWN;
    assert (echo.remainingRefsCount() == 0) throw ERR_REFERRAL_UNKNOWN;
    createMessage({ bounce: BounceMode.NoBounce, dest: sender, value: 0,
        body: ReferralUpline { queryId: msg.queryId, user: msg.user, upline: referral_upline(msg.user).toCell(), echo: msg.echo } })
        .send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE);
}
fun onBouncedMessage(in: InMessageBounced) {}
get fun get_sponsor(user: address): address? { return referral_sponsor(ReferralRegistryStorage.load().links, user); }
get fun get_upline(user: address): (address?, address?, address?) {
    val a = referral_upline(user); return (a.l1, a.l2, a.l3);
}
get fun get_link_count(): (int, int) { return (ReferralRegistryStorage.load().linkCount(), REFERRAL_MAX_LINKS); }
get fun get_min_value(op: uint32): coins { return referral_min_value(op); }

tolk 1.5.0

// Stand-in for a pool wherever the oracle protocol or one of its consumers is tested: a ring, the
// responder and one test hook in place of the handlers that move a real pool's active bin, health and
// depths. Like a pool, it sends nothing except through oracle_serve.

import "../generated/op/oracle.tolk";
import "../shared/oracle/evidence.tolk";
import "../shared/oracle/responder.tolk";
import "../shared/oracle/obs_ring.tolk";

// The depths stand for what a pool's book would give: current evidence answering a depth query carries them
// while healthy.
struct Storage {
    binSpacing: uint16;
    eligible: bool;
    depthDown: uint128;
    depthUp: uint128;
    ring: cell;
}

// A test hook, not a protocol message, so it carries a plain number instead of a registry tag:
// op:uint32 value:int32 healthy:bool depthDown:uint128 depthUp:uint128 records the state from this second on.
const STUB_OP_OBSERVE: int = 1;

fun onInternalMessage(in: InMessage) {
    // Deploy and top-up.
    if (in.body.remainingBitsCount() < 32) {
        return;
    }
    var s = Storage.fromCell(contract.getData());
    val op = in.body.preloadUint(32);
    if (op == OP_ORACLE_QUERY || op == OP_ORACLE_DEPTH_QUERY) {
        val depth = op == OP_ORACLE_DEPTH_QUERY;
        val query = oracle_query_admit(in.valueCoins, in.body, depth);
        oracle_serve(in.senderAddress, query, s.ring, s.eligible, s.binSpacing, depth ? s.depthDown : 0, depth ? s.depthUp : 0);
        return;
    }
    if (op == OP_ORACLE_MARK || op == OP_ORACLE_UNMARK) {
        s.ring = op == OP_ORACLE_MARK ? oracle_mark(in.senderAddress, in.valueCoins, in.body, s.ring, s.eligible, s.binSpacing)
            : oracle_unmark(in.senderAddress, in.valueCoins, in.body, s.ring);
        contract.setData(s.toCell());
        return;
    }
    // Test-only consecutive observations. Use the real write path for every eight-second bucket.
    if (op == 2) {
        var body = in.body;
        body.skipBits(32);
        val first = body.loadUint(32);
        val count = body.loadUint(8);
        body.assertEnd();
        assert (count > 0 && count <= 32 && first + 8 * (count - 1) == blockchain.now()) throw 0xffff;
        var at = first;
        repeat (count) {
            s.ring = ring_touch(s.ring, at, 500 + ((at / 8) % 2), true);
            at += 8;
        }
        contract.setData(s.toCell());
        return;
    }
    assert (op == STUB_OP_OBSERVE) throw 0xffff;
    var body = in.body;
    body.skipBits(32);
    val value = body.loadInt(32);
    val healthy = body.loadBool();
    s.depthDown = body.loadUint(128);
    s.depthUp = body.loadUint(128);
    body.assertEnd();
    s.ring = ring_touch(s.ring, blockchain.now(), value, healthy);
    contract.setData(s.toCell());
}

get fun oracle_evidence(at: int): cell {
    val s = Storage.fromCell(contract.getData());
    return oracle_evidence_cell(s.ring, s.eligible, s.binSpacing, blockchain.now(), at, s.depthDown, s.depthUp);
}

get fun twap_at(t: int, window: int): (bool, int, int, int) {
    val s = Storage.fromCell(contract.getData());
    return oracle_twap_at(s.ring, s.binSpacing, blockchain.now(), t, window);
}

get fun observation_bounds(): (int, int, int, int, bool) {
    return oracle_observation_bounds(Storage.fromCell(contract.getData()).ring);
}

get fun oracle_marks(): (int, map<uint256, bool>, map<uint256, ObsMark>) {
    return oracle_marks_of(Storage.fromCell(contract.getData()).ring);
}

get fun get_oracle_mark_value(): coins {
    return oracle_mark_value();
}

get fun get_oracle_min_forward(): coins {
    return oracle_min_forward();
}

get fun get_oracle_depth_forward(): coins {
    return oracle_depth_forward();
}

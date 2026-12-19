tolk 1.5.0

import "@stdlib/exotic-cells"
import "../options/child_types"
import "../shared/oracle/obs_ring"
import "../shared/oracle/evidence"

struct OptionMarkPolicy {
    factory: address; shoutHash: uint256; shoutDepth: uint16; outperfHash: uint256; outperfDepth: uint16;
}

// The level-zero StateInit hash uses the released code's hash and depth. Only
// the deterministic series child can reserve capacity in this pool.
fun pool_require_option_child(ring: cell, sender: address, seriesId: uint64, kind: uint16) {
    var tail = ObsRing.fromCell(ring).optionPolicy;
    assert (!tail.isEmpty() && (kind == 1 || kind == 2)) throw ERR_ORACLE_MARK;
    val p = OptionMarkPolicy.fromCell(tail.loadRef());
    val codeHash = kind == 1 ? p.shoutHash : p.outperfHash;
    val codeDepth = kind == 1 ? p.shoutDepth : p.outperfDepth;
    val pruned = beginCell().storeUint(1, 8).storeUint(1, 8)
        .storeUint(codeHash, 256).storeUint(codeDepth, 16).endCellSpecial();
    val data = option_initial_child_data(p.factory, seriesId);
    val init = StateInit { fixedPrefixLength:null, special:null, code:pruned, data, library:null }.toCell();
    assert (sender == address.fromWorkchainAndHash(0, init.hashOfLevel(0))) throw ERR_ORACLE_MARK;
}

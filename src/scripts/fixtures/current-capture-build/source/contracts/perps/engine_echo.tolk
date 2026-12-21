tolk 1.5.0

import "../shared/jetton/tep74_codec"
import "@stdlib/exotic-cells"

const PX_ECHO_PENDING = 1;
const PX_ECHO_EXIT = 2;
const PX_ECHO_LIQUIDATE = 3;
const PX_ECHO_REFRESH = 4;
const PX_ECHO_FUNDING = 5;
const PX_ECHO_REMOVE = 6;
// A liquidation discovered by activity: owner remainder becomes an owed claim.
const PX_ECHO_SWEEP = 7;
// The completion of a two-step entry: historical evidence for its fill second, paid from the order's escrow. The payer
// is whoever completed it.
const PX_ECHO_FILL = 8;

// A listing's pool query (PXLS), with its own layout: the lister and the jetton the factory checks the pool for.
const PX_ECHO_LIST = 9;
struct PxListEcho { sentAt: uint64; lister: address; xMaster: address; xDecimals: uint8 }
fun px_list_echo_cell(e: PxListEcho): cell {
    return beginCell().storeUint(PX_ECHO_LIST, 8).storeUint(e.sentAt, 64).storeAddress(e.lister).storeAddress(e.xMaster).storeUint(e.xDecimals, 8).endCell();
}
fun px_list_echo_decode(c: cell): PxListEcho? {
    var (s, exotic) = c.beginParseSpecial();
    if (exotic || s.remainingRefsCount() != 0 || s.remainingBitsCount() != 8 + 64 + 267 + 267 + 8 || s.loadUint(8) != PX_ECHO_LIST) { return null; }
    val sentAt = s.loadUint(64); val lister = s.tryLoadStdAddress(); val xMaster = s.tryLoadStdAddress();
    if (lister == null || xMaster == null) { return null; }
    return { sentAt, lister: lister!, xMaster: xMaster!, xDecimals: s.loadUint(8) };
}

// Kind-specific encoding avoids two addresses on an owner's own exit.
// The largest shape is EXIT: 719 bits at maximum Coins, with no references.
struct PxEcho {
    kind: uint8;
    marketId: uint32;
    sentAt: uint64;
    owner: address;
    payer: address;
    nonce: uint64;
    gen: uint64;
    deadline: uint32;
    size: int128;
    limit: coins;
}
fun px_echo_cell(e: PxEcho): cell {
    var b = beginCell().storeUint(e.kind, 8).storeUint(e.marketId, 32).storeUint(e.sentAt, 64);
    if (e.kind == PX_ECHO_REFRESH) { return b.storeAddress(e.payer).endCell(); }
    b.storeAddress(e.owner);
    if (e.kind == PX_ECHO_PENDING) { return b.storeUint(e.nonce, 64).endCell(); }
    if (e.kind == PX_ECHO_LIQUIDATE || e.kind == PX_ECHO_SWEEP) { return b.storeAddress(e.payer).storeUint(e.gen, 64).endCell(); }
    if (e.kind == PX_ECHO_FILL) { return b.storeAddress(e.payer).storeUint(e.nonce, 64).endCell(); }
    b.storeUint(e.gen, 64).storeUint(e.deadline, 32);
    if (e.kind == PX_ECHO_EXIT) { b.storeInt(e.size, 128).storeCoins(e.limit); }
    if (e.kind == PX_ECHO_REMOVE) { b.storeCoins(e.size as coins); }
    return b.endCell();
}
// The native payer is a canonical internal address and may be outside the token owner's workchain.
fun slice.px_load_payer(mutate self): address? {
    if (self.remainingBitsCount() < 267 || self.preloadUint(3) != 0b100) { return null; }
    return self.loadAddress();
}
fun px_echo_decode(c: cell): PxEcho? {
    var (s, exotic) = c.beginParseSpecial();
    if (exotic || s.remainingRefsCount() != 0 || s.remainingBitsCount() < 371) { return null; }
    val kind = s.loadUint(8);
    if (kind < PX_ECHO_PENDING || kind > PX_ECHO_FILL) { return null; }
    val marketId = s.loadUint(32);
    val sentAt = s.loadUint(64);
    val owner = kind == PX_ECHO_REFRESH ? s.px_load_payer() : s.tryLoadStdAddress();
    if (owner == null) { return null; }
    var e = PxEcho { kind, marketId, sentAt, owner: owner!, payer: owner!, nonce: 0, gen: 0, deadline: 0, size: 0, limit: 0 };
    if (kind == PX_ECHO_PENDING) {
        if (s.remainingBitsCount() != 64) { return null; }
        e.nonce = s.loadUint(64);
    } else if (kind == PX_ECHO_LIQUIDATE || kind == PX_ECHO_SWEEP || kind == PX_ECHO_FILL) {
        val payer = s.px_load_payer();
        if (payer == null || s.remainingBitsCount() != 64) { return null; }
        e.payer = payer!;
        if (kind == PX_ECHO_FILL) { e.nonce = s.loadUint(64); } else { e.gen = s.loadUint(64); }
    } else if (kind == PX_ECHO_EXIT || kind == PX_ECHO_FUNDING || kind == PX_ECHO_REMOVE) {
        if (s.remainingBitsCount() < 96) { return null; }
        e.gen = s.loadUint(64); e.deadline = s.loadUint(32);
        if (kind == PX_ECHO_EXIT) {
            if (s.remainingBitsCount() < 132) { return null; }
            e.size = s.loadInt(128);
            val limit = s.tryLoadCoins();
            if (limit == null) { return null; }
            e.limit = limit!;
        }
        if (kind == PX_ECHO_REMOVE) { val amount = s.tryLoadCoins(); if (amount == null) { return null; } e.size = amount! as int128; }
    }
    if (!s.isEmpty()) { return null; }
    return e;
}

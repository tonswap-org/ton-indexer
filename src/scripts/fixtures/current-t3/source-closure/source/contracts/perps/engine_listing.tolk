tolk 1.5.0

import "engine_types"
import "engine_state"
import "engine_commit"
import "engine_echo"
import "engine_messages"
import "../shared/oracle/evidence"
import "../shared/oracle/verdict"
import "../shared/dex/pool_check"
import "@stdlib/gas-payments"

// Permissionless listing (PXLS): anyone may open a market on a public-tier DLMM pool the release's factory made,
// pairing T3 with any jetton. Three handlers, each within PX_LIST_GAS: the request (engine.tolk), the pool's current
// evidence (px_list_reply) and the factory's answer (px_listed), which authenticates the pool. A reclaim (PXRC) is
// one handler within it too. At least 1.22 times the costliest, rounded up to the next 1,000: the answer that creates
// the last market of a full engine, 31,342 gas (a reclaim there 29,853; tests/perps/PerpsListing.spec.ts).
const PX_LIST_GAS = 39000;
// What a listed market adds to the engine's state at most: its record (market, parameters, totals, funding and
// controller cells), its entries in the markets and pools dictionaries and a fork in each.
const PX_MARKET_RECORD_BITS = 4000;
const PX_MARKET_RECORD_CELLS = 10;
// A listing pays that record's rent for five years of 365 days, and never gets it back.
const PX_LIST_RENT_SECONDS = 157680000;
// A listed market with no open interest and no accepted order for this long, and no order, may be reclaimed by anyone.
const PX_RECLAIM_IDLE = 604800;
const PX_EVENT_LIST = 14;
const PX_EVENT_RECLAIM = 15;

fun px_list_fee(): coins { return calculateStorageFee(BASECHAIN, PX_LIST_RENT_SECONDS, PX_MARKET_RECORD_BITS, PX_MARKET_RECORD_CELLS); }
// What a listing request must carry: the fee, its three handlers, the pool's plain query, the factory's check and
// the return of the rest to the lister.
fun px_list_value(): coins {
    return px_list_fee() + calculateGasFee(BASECHAIN, 3 * PX_LIST_GAS) + oracle_min_forward() + pool_check_value()
        + calculateForwardFee(BASECHAIN, 1500, 2);
}

// The pool's answer to a listing's query. A live reply whose current evidence is priced and healthy goes on to the
// factory with the pool that sent it; any other answer returns the value to the lister.
fun px_list_reply(pool: address, value: coins, reply: OracleResult, echo: PxListEcho) {
    val (valid, evidence) = evidence_decode(reply.evidence); val nowTs = blockchain.now();
    val listing = PxStorage.load().book.load().venues.load().settings.load().listing;
    px_reserve(value, 0);
    if (!valid || !oracle_priced(evidence, nowTs) || !oracle_request_live(echo.sentAt, nowTs) || listing == null) { px_return(echo.lister); return; }
    // The factory answers every check it can pay for, which this value covers; the check does not bounce.
    createMessage({bounce: BounceMode.NoBounce, value: 0, dest: listing!.load().factory,
        body: FactoryPoolCheck {queryId: reply.queryId, pool, xMaster: echo.xMaster, xDecimals: echo.xDecimals, echo: reply.echo}})
        .send(SEND_MODE_CARRY_ALL_BALANCE);
}

// The factory's answer. Only the configured factory's yes creates a market, and only if the pool still has none and
// a slot is free; every other answer returns its value to the lister named in the echo. The market takes
// governance's listing parameters, starts at 1x and is numbered after every earlier listing.
fun px_listed(sender: address, value: coins, body: slice) {
    val answer = FactoryPoolChecked.fromSlice(body); val decoded = px_list_echo_decode(answer.echo);
    assert (decoded != null) throw 9041; val echo = decoded!;
    var s = PxStorage.load(); var b = s.book.load(); var venues = b.venues.load(); val listing = venues.settings.load().listing;
    val peers = s.peers.load();
    if (!answer.isPublic || listing == null || sender != listing!.load().factory || answer.xMaster != echo.xMaster || venues.count >= PX_MARKET_CAP
        || venues.pools.exists(answer.pool) || peers.launchPools.exists(answer.pool)) {
        px_reserve(value, 0); px_return(echo.lister); return;
    }
    val id = (PX_LISTED_FIRST + venues.listed) as uint32;
    venues.markets.set(id, px_new_market(answer.pool, listing!.load().params).toCell()); venues.pools.set(answer.pool, id);
    venues.count += 1; venues.listed += 1; b.venues = venues.toCell(); s.book = b.toCell(); s.save();
    px_reserve(value, px_list_fee());
    px_log(PX_EVENT_LIST, 0, echo.lister, id, answer.queryId,
        beginCell().storeAddress(answer.pool).storeAddress(echo.xMaster).storeUint(echo.xDecimals, 8).storeCoins(px_list_fee()).endCell());
    px_return(echo.lister);
}

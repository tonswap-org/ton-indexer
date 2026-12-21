tolk 1.5.0

// What a pool reports about itself and how a consumer reads it. Evidence carries observations only:
// no threshold, coverage number or attestation travels, and the one authentication is that the
// message came from the pool the consumer is bound to.
//
// Prices are whole T3 per whole X scaled 10^9, whatever the jetton's decimals. A consumer quantity
// multiplied by a price is in 10^-9 units of whole X. Depths are raw T3 units (10^-9 T3).

import "@stdlib/gas-payments.tolk";
import "@stdlib/exotic-cells.tolk";
import "@gen/op/restricted_oracle_result";

const ORACLE_FLAG_HEALTHY_NOW: int = 1;   // current evidence only; set exactly when spot != 0
const ORACLE_FLAG_SHORT_OK: int = 2;
const ORACLE_FLAG_MEDIUM_OK: int = 4;
const ORACLE_FLAG_LONG_OK: int = 8;
const ORACLE_FLAG_HISTORICAL: int = 16;   // the windows end at `at`, not at the serving time
const ORACLE_FLAGS_ALL: int = 31;

const ORACLE_WINDOW_SHORT: int = 300;
const ORACLE_WINDOW_MEDIUM: int = 1800;
const ORACLE_WINDOW_LONG: int = 7200;

// A price below 10^6 moves by more than 1 ppm per unit, and one at 2^120 or above does not fit the
// amounts a consumer multiplies it with. Such a price is not reported and its flag stays clear.
const ORACLE_PRICE_E9_MIN: int = 1000000;
const ORACLE_PRICE_E9_LIMIT: int = 1 << 120;

// Depth is the T3 value a trade must take out of the pool to move its price by this band, down (selling X)
// and up (buying X). It covers the 500 bps maintenance margin of every stage-1 leverage level.
const ORACLE_DEPTH_BAND_BPS: int = 500;
const ORACLE_DEPTH_LIMIT: int = (1 << 128) - 1;
// A pool is healthy only while each of its two depths is at least this much: moving the price by the band
// either way takes 8,000 T3 out of it. A pool whose liquidity sits in one bin is healthy exactly when that
// bin holds this much value in each token.
const ORACLE_MIN_DEPTH_T3: int = 8000000000000;

// Part of the pool's wire contract: immutable pool code and every consumer price a query with them,
// so a consumer built later must use a value at least as large as the deployed pools'.
// 1.2 times the worst-case query of a pool (79,106): a full ring whose five-minute window is fragmented
// by an outage, every window at the costliest bin. A query reads no book.
const ORACLE_QUERY_GAS_MAX: int = 95000;
// 1.2 times the worst-case depth query of a pool (133,113): the same ring, healthy now, and both full
// depth walks over the costliest key layout (50,162).
const ORACLE_DEPTH_QUERY_GAS_MAX: int = 160000;

// Body sizes, tag included: a query also has one reference and a result two.
const ORACLE_QUERY_BITS: int = 160;
const ORACLE_RESULT_BITS: int = 96;
const ORACLE_EVIDENCE_BITS: int = 904;
const ORACLE_ECHO_MAX_BITS: int = 1023;

const ERR_ORACLE_QUERY_LAYOUT: int = 700;
const ERR_ORACLE_QUERY_ECHO: int = 701;
const ERR_ORACLE_QUERY_VALUE: int = 702;

struct Evidence {
    servedAt: uint64;
    at: uint64;      // equals servedAt in current evidence
    flags: uint8;
    spot: uint128;
    short: uint128;
    medium: uint128;
    long: uint128;
    depthDown: uint128;  // with spot only: zero unless HEALTHY_NOW, so always zero in historical evidence
    depthUp: uint128;
}

// `at` 0 asks for current evidence, any other value for the windows ending at that second. The echo is
// the consumer's own continuation: one cell without references, which the pool returns untouched. Current
// evidence answering it carries zero depths: the pool reads no book.
struct (0x4f515259) OracleQuery {
    queryId: uint64;
    at: uint64;
    echo: cell;
}

// The same query, whose current evidence carries the pool's two depths. The tag is the request flag: only a
// consumer that sizes positions by depth (a perps admission) sends it and pays for the two depth walks.
struct (0x4f514450) OracleDepthQuery {
    queryId: uint64;
    at: uint64;
    echo: cell;
}

// A query for current evidence that also marks `at`, a future second whose windows the sender will need.
struct (0x4f4d524b) OracleMark {
    queryId: uint64;
    at: uint64;
    seriesId: uint64;
    optionKind: uint16;
    echo: cell;
}

struct (0x4f554d4b) OracleUnmark {
    queryId: uint64;
    at: uint64;
}

struct (0x4f524553) OracleResult {
    queryId: uint64;
    evidence: Cell<Evidence>;
    echo: cell;
}

// What a query must carry: the worst-case compute of the pool plus the reply with a full echo. The
// pool's value check, its getter and every consumer's minimum call these functions.
fun oracle_min_forward(): coins {
    return calculateGasFee(BASECHAIN, ORACLE_QUERY_GAS_MAX)
        + calculateForwardFee(BASECHAIN, ORACLE_RESULT_BITS + ORACLE_EVIDENCE_BITS + ORACLE_ECHO_MAX_BITS, 3);
}
fun oracle_depth_forward(): coins {
    return calculateGasFee(BASECHAIN, ORACLE_DEPTH_QUERY_GAS_MAX)
        + calculateForwardFee(BASECHAIN, ORACLE_RESULT_BITS + ORACLE_EVIDENCE_BITS + ORACLE_ECHO_MAX_BITS, 3);
}

// Expiry marks. A mark is a future second at most 31 days ahead, which covers the longest option tenor;
// each new mark funds its two dictionary entries for the horizon plus a year of ordinary settlement.
const ORACLE_MARK_HORIZON: int = 2678400;
const ORACLE_MARK_RENT_PERIOD: int = 31622400;
// 1.2 times the worst-case registration on a full table, its current evidence without depths and its reply.
const ORACLE_MARK_GAS_MAX: int = 120000;
const ORACLE_UNMARK_GAS_MAX: int = 30000;
const ERR_ORACLE_MARK: int = 703;

fun oracle_mark_rent(): coins {
    return calculateStorageFee(BASECHAIN, ORACLE_MARK_HORIZON + ORACLE_MARK_RENT_PERIOD, 1500, 4);
}

fun oracle_mark_value(): coins {
    return calculateGasFee(BASECHAIN, ORACLE_MARK_GAS_MAX)
        + calculateForwardFee(BASECHAIN, ORACLE_RESULT_BITS + ORACLE_EVIDENCE_BITS + ORACLE_ECHO_MAX_BITS, 3)
        + oracle_mark_rent();
}

fun oracle_unmark_value(): coins {
    return calculateGasFee(BASECHAIN, ORACLE_UNMARK_GAS_MAX) + calculateForwardFee(BASECHAIN, 700, 1);
}

fun oracle_price_reported(price: int, flagSet: bool): bool {
    return flagSet ? price >= ORACLE_PRICE_E9_MIN && price < ORACLE_PRICE_E9_LIMIT : price == 0;
}

// Built only on refusal: evidence that a consumer passes on by value costs stack work per field.
@inline
fun evidence_none(): Evidence {
    return { servedAt: 0, at: 0, flags: 0, spot: 0, short: 0, medium: 0, long: 0, depthDown: 0, depthUp: 0 };
}

// Reads an evidence cell without ever throwing: (false, zeroes) unless the cell is ordinary, holds
// exactly the layout and is something a pool can have built. A consumer acts on (true, e) only.
fun evidence_decode(c: cell): (bool, Evidence) {
    val (s, exotic) = c.beginParseSpecial();
    if (exotic || s.remainingBitsCount() != ORACLE_EVIDENCE_BITS || s.remainingRefsCount() != 0) {
        return (false, evidence_none());
    }
    val read = Evidence.fromSlice(s);
    val f = read.flags;
    val historical = (f & ORACLE_FLAG_HISTORICAL) != 0;
    val healthyNow = (f & ORACLE_FLAG_HEALTHY_NOW) != 0;
    if ((f & ~ORACLE_FLAGS_ALL) != 0
        || !oracle_price_reported(read.spot, healthyNow)
        || !oracle_price_reported(read.short, (f & ORACLE_FLAG_SHORT_OK) != 0)
        || !oracle_price_reported(read.medium, (f & ORACLE_FLAG_MEDIUM_OK) != 0)
        || !oracle_price_reported(read.long, (f & ORACLE_FLAG_LONG_OK) != 0)
        || (!healthyNow && (read.depthDown | read.depthUp) != 0)
        || (historical ? healthyNow : read.at != read.servedAt)) {
        return (false, evidence_none());
    }
    return (true, read);
}

// The T3 value, in raw units, that a trade must take out of the pool to move its price `moveBps` down (or
// up) from the evidence's spot: a lower bound, which is the reported depth once the move covers the band and
// 0 for a smaller move, about which the evidence says nothing. Zero for evidence without a healthy spot.
fun oracle_depth_to_move(e: Evidence, moveBps: int, down: bool): int {
    if (moveBps < ORACLE_DEPTH_BAND_BPS) {
        return 0;
    }
    return down ? e.depthDown : e.depthUp;
}

// Dispatch malformed replies to the non-throwing consumer decoder too.
fun oracle_is_result(body: slice): bool {
    return body.remainingBitsCount() >= 32 && body.preloadUint(32) == OP_ORACLE_RESULT;
}

tolk 1.5.0

// Pool side of the oracle: the one writer of the ring, the evidence builder, the stateless answer to a
// query and the bodies of the pool's oracle getters. A pool emits an oracle result nowhere else.

import "@stdlib/gas-payments.tolk";
import "../../dlmm/math.tolk";
import "obs_ring.tolk";
import "evidence.tolk";

// 1.2 times the worst-case touch: one mark capture on a full ring and full mark table, then a new
// bucket with an eviction on a full ring whose keys fork on 28 bits, the most that unix time allows
// before the year 2106.
const RING_TOUCH_GAS_MAX: int = 82000;

// Copies the boundaries of the earliest pending mark whose second has passed. One capture per touch
// suffices because fewer than 1,149 marks can be pending (see OBS_MARK_CAPACITY).
fun ring_capture(mutate r: ObsRing, nowTs: int): bool {
    val first = r.pending.findFirst();
    if (!first.isFound) {
        return false;
    }
    val key = first.getKey();
    val at = key >> 224;
    if (at > nowTs) {
        return false;
    }
    r.pending.delete(key);
    val (end, short) = r.shortWindow(at, false);
    r.marks.set(key, ObsMark { end, short,
        medium: r.point(at - ORACLE_WINDOW_MEDIUM), long: r.point(at - ORACLE_WINDOW_LONG) });
    return true;
}

// The pool calls this after every handler that can change the active bin, its reserves, the pause or
// readiness. It returns the same cell when nothing changed, and it never throws.
fun ring_touch(ring: cell, nowTs: int, value: int, healthy: bool): cell {
    var r = ObsRing.fromCell(ring);
    val captured = ring_capture(mutate r, nowTs);
    if (!r.write(nowTs, value, healthy) && !captured) {
        return ring;
    }
    return r.toCell();
}

fun ObsRing.markAt(self, at: int): ObsMark? {
    val found = self.marks.findKeyGreaterOrEqual(at << 224);
    if (!found.isFound || (found.getKey() >> 224) != at) {
        return null;
    }
    return found.loadValue();
}

fun oracle_mark_price(end: ObsPoint, start: ObsPoint, window: int, binSpacing: int): int {
    if (!end.found) {
        return 0;
    }
    return oracle_window_price(end.v, end.h, (start.found, start.v, start.h), window, binSpacing);
}

// T3 per whole X scaled 10^9 at a bin, rounded up; 0 when the pool has no price for the bin or the
// result is not representable. It shares the pool's power function, so the two cannot drift.
fun oracle_price_e9(binId: int, binSpacing: int): int {
    val xPerT3 = dlmm_price_norm_q64(binId, binSpacing);
    if (xPerT3 == 0) {
        return 0;
    }
    val price = mulDivCeil(1 << 64, 1000000000, xPerT3);
    return price >= ORACLE_PRICE_E9_MIN && price < ORACLE_PRICE_E9_LIMIT ? price : 0;
}

// Price of the floor average bin of [t - window, t), given the cumulatives at both ends; 0 unless the
// start is retained and 80% of the window was healthy.
fun oracle_window_price(v1: int, h1: int, start: (bool, int, int), window: int, binSpacing: int): int {
    val healthy = h1 - start.2;
    if (!start.0 || healthy * 10000 < OBS_MIN_COVERAGE_BPS * window) {
        return 0;
    }
    return oracle_price_e9((v1 - start.1) / healthy, binSpacing);
}

// The evidence of a pool at nowTs: current when `at` is 0, else for the windows ending at `at`. A
// pool that is not eligible, an empty ring and an `at` in the future give evidence without a price.
// The pool's current depths travel with the spot price only.
fun oracle_evidence_cell(ring: cell, eligible: bool, binSpacing: int, nowTs: int, at: int, depthDown: int, depthUp: int): cell {
    val historical = at != 0;
    val t = historical ? at : nowTs;
    var flags = historical ? ORACLE_FLAG_HISTORICAL : 0;
    var spot = 0;
    var short = 0;
    var medium = 0;
    var long = 0;
    var down = 0;
    var up = 0;
    if (eligible && t <= nowTs) {
        val r = ObsRing.fromCell(ring);
        // Spot exists only while the pool is healthy: an unhealthy pool cannot follow the market.
        if (!historical && r.curHealthy) {
            spot = oracle_price_e9(r.curValue, binSpacing);
            if (spot != 0) {
                down = depthDown;
                up = depthUp;
            }
        }
        // A captured mark holds exactly the cumulatives the ring held at those seconds.
        val mark = historical ? r.markAt(t) : null;
        if (mark != null) {
            short = oracle_mark_price(mark.end, mark.short, ORACLE_WINDOW_SHORT, binSpacing);
            medium = oracle_mark_price(mark.end, mark.medium, ORACLE_WINDOW_MEDIUM, binSpacing);
            long = oracle_mark_price(mark.end, mark.long, ORACLE_WINDOW_LONG, binSpacing);
        } else {
            val (end, start) = r.shortWindow(t, !historical);
            if (end.found) {
                short = oracle_mark_price(end, start, ORACLE_WINDOW_SHORT, binSpacing);
                medium = oracle_window_price(end.v, end.h, r.cumAt(t - ORACLE_WINDOW_MEDIUM), ORACLE_WINDOW_MEDIUM, binSpacing);
                long = oracle_window_price(end.v, end.h, r.cumAt(t - ORACLE_WINDOW_LONG), ORACLE_WINDOW_LONG, binSpacing);
            }
        }
        if (spot != 0) { flags |= ORACLE_FLAG_HEALTHY_NOW; }
        if (short != 0) { flags |= ORACLE_FLAG_SHORT_OK; }
        if (medium != 0) { flags |= ORACLE_FLAG_MEDIUM_OK; }
        if (long != 0) { flags |= ORACLE_FLAG_LONG_OK; }
    }
    return Evidence {
        servedAt: nowTs as uint64,
        at: t as uint64,
        flags: flags as uint8,
        spot: spot as uint128,
        short: short as uint128,
        medium: medium as uint128,
        long: long as uint128,
        depthDown: down as uint128,
        depthUp: up as uint128,
    }.toCell();
}

// The checks of a query (OQRY) or a depth query (OQDP, `depth`), which share one layout, before the pool
// reads anything: so a refused query costs the same on any ring and book. A refusal throws, which bounces
// the query. The value check makes the reply, and for a depth query the two depth walks, affordable.
fun oracle_query_admit(value: coins, body: slice, depth: bool): OracleQuery {
    assert (body.remainingBitsCount() == ORACLE_QUERY_BITS && body.remainingRefsCount() == 1) throw ERR_ORACLE_QUERY_LAYOUT;
    var s = body;
    s.skipBits(32);
    val query = OracleQuery { queryId: s.loadUint(64), at: s.loadUint(64), echo: s.loadRef() };
    // The echo comes back in the reply, which is priced for one cell.
    assert (query.echo.depth() == 0) throw ERR_ORACLE_QUERY_ECHO;
    assert (value >= (depth ? oracle_depth_forward() : oracle_min_forward())) throw ERR_ORACLE_QUERY_VALUE;
    return query;
}

// Answers an admitted query to its sender and writes nothing. The pool calls it before any state-changing
// code and while paused, with its current depths when a depth query asks for current evidence, else zeros.
// The reply leaves with the whole remaining value as the only action.
fun oracle_serve(sender: address, query: OracleQuery, ring: cell, eligible: bool, binSpacing: int, depthDown: int, depthUp: int): void {
    val reply = createMessage({
        bounce: BounceMode.NoBounce,
        value: 0,
        dest: sender,
        body: OracleResult {
            queryId: query.queryId,
            evidence: oracle_evidence_cell(ring, eligible, binSpacing, blockchain.now(), query.at, depthDown, depthUp) as Cell<Evidence>,
            echo: query.echo,
        },
    });
    reply.send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE);
}

// Registers the sender's mark for `at` and answers current evidence like a query, without depths. A full
// table throws, so the request bounces and the consumer cannot rely on a checkpoint it does not have.
// Registration keeps the mark's rent in the pool; the reply carries the rest.
fun oracle_mark(sender: address, value: coins, body: slice, ring: cell, eligible: bool, binSpacing: int): cell {
    assert (body.remainingBitsCount() == (ORACLE_QUERY_BITS + 80) && body.remainingRefsCount() == 1) throw ERR_ORACLE_QUERY_LAYOUT;
    val m = OracleMark.fromSlice(body);
    assert (m.echo.depth() == 0) throw ERR_ORACLE_QUERY_ECHO;
    assert (value >= oracle_mark_value()) throw ERR_ORACLE_QUERY_VALUE;
    val nowTs = blockchain.now();
    assert (m.at > nowTs && m.at <= nowTs + ORACLE_MARK_HORIZON) throw ERR_ORACLE_MARK;
    var r = ObsRing.fromCell(ring);
    val key = obs_mark_key(m.at, sender);
    val fresh = !r.pending.exists(key) && !r.marks.exists(key);
    if (fresh) {
        // An admitted expiry remains live until its owner releases it.
        assert (r.markCount < OBS_MARK_CAPACITY) throw ERR_ORACLE_MARK;
        r.pending.set(key, true);
        r.markCount += 1;
    }
    reserveGramsOnBalance(max(contract.getOriginalBalance() - value, 0) + (fresh ? oracle_mark_rent() : (0 as coins)), RESERVE_MODE_EXACT_AMOUNT);
    createMessage({
        bounce: BounceMode.NoBounce,
        value: 0,
        dest: sender,
        body: OracleResult {
            queryId: m.queryId,
            evidence: oracle_evidence_cell(ring, eligible, binSpacing, nowTs, 0, 0, 0) as Cell<Evidence>,
            echo: m.echo,
        },
    }).send(SEND_MODE_CARRY_ALL_BALANCE);
    return r.toCell();
}

// Releases the sender's mark for `at` and returns the inbound value.
fun oracle_unmark(sender: address, value: coins, body: slice, ring: cell): cell {
    val m = OracleUnmark.fromSlice(body);
    assert (value >= oracle_unmark_value()) throw ERR_ORACLE_QUERY_VALUE;
    var r = ObsRing.fromCell(ring);
    val key = obs_mark_key(m.at, sender);
    val pending = r.pending.delete(key);
    val captured = r.marks.delete(key);
    if (pending || captured) {
        r.markCount -= 1;
    }
    createMessage({ bounce: BounceMode.NoBounce, value: 0, dest: sender })
        .send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
    return r.toCell();
}

// Body of the pool getter oracle_marks: (count, pending, captured).
fun oracle_marks_of(ring: cell): (int, map<uint256, bool>, map<uint256, ObsMark>) {
    val r = ObsRing.fromCell(ring);
    return (r.markCount, r.pending, r.marks);
}

// Body of the pool getter twap_at: (available, avgBin, priceE9, coverageBps). Unavailable for a window
// that is not positive, for a t in the future and wherever the ring has no average.
fun oracle_twap_at(ring: cell, binSpacing: int, nowTs: int, t: int, window: int): (bool, int, int, int) {
    if (window <= 0 || t > nowTs) {
        return (false, 0, 0, 0);
    }
    val (available, avgBin, coverageBps) = ObsRing.fromCell(ring).twapAt(t, window);
    if (!available) {
        return (false, 0, 0, coverageBps);
    }
    return (true, avgBin, oracle_price_e9(avgBin, binSpacing), coverageBps);
}

// Body of the pool getter observation_bounds: (count, oldestStart, newestStart, curBin, curHealthy).
fun oracle_observation_bounds(ring: cell): (int, int, int, int, bool) {
    val r = ObsRing.fromCell(ring);
    if (r.count == 0) {
        return (0, 0, 0, 0, false);
    }
    val history = r.history!.load();
    val first = history.oldest != null ? history.oldest!.load().key
        : !history.pairs.isEmpty() ? history.pairs.findFirst().getKey()
        : history.previous != null ? history.previous!.key : history.last.key;
    return (r.count, first * OBS_BUCKET_SECONDS, history.last.key * OBS_BUCKET_SECONDS, r.curValue, r.curHealthy);
}

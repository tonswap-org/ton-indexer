tolk 1.5.0

import "@stdlib/tvm-dicts";
import "evidence.tolk";

// Observation ring of a pool: what the observed value (the active bin) and the pool's health were in
// every retained second. A slot exists only for an 8-second bucket in which the state changed, so
// a write rate cannot shorten the retained history and a state held for
// one second weighs one second.

const OBS_BUCKET_SECONDS: int = 8;
// 2,049 buckets always span at least 2,048 * 8 = 16,384 seconds.
const OBS_CAPACITY: int = 2049;
const OBS_MIN_COVERAGE_BPS: int = 8000;
// A lane stores value + 2^31, so that eight values fill one unsigned word.
const OBS_LANE_OFFSET: int = 1 << 31;
const OBS_LANE_UNIT: int = 0x0000000100000001000000010000000100000001000000010000000100000001;
const OBS_LANES_ALL: int = 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff;

struct ObsSlot {
    cumV: int64;      // sum of the value over the healthy seconds before the bucket start
    cumH: uint40;     // healthy seconds before the bucket start
    priorRun: int33;  // last run before this bucket: start if healthy, -1-start if unhealthy
    mask: uint8;      // bit i: second i of the bucket was healthy
    lanes: uint256;   // second i of the bucket at bits [32i, 32i + 32)
}

// Index pairs by their first bucket. At capacity an append alternates removing the
// oldest pair (keeping its second bucket) and inserting a completed newest pair.
struct ObsBucket { key: uint32; slot: ObsSlot }
struct ObsPair { first: ObsSlot; second: ObsBucket }
struct ObsHistory {
    oldest: Cell<ObsBucket>?;
    pairs: map<uint32, ObsPair>;
    previous: ObsBucket?;
    last: ObsBucket;
}

// Cumulatives at one second, as ObsRing.cumAt returns them.
struct ObsPoint {
    found: bool;
    v: int64;
    h: uint40;
}

// End, selected five-minute run start, and the 30-minute and two-hour boundaries.
struct ObsMark {
    end: ObsPoint;
    short: ObsPoint;
    medium: ObsPoint;
    long: ObsPoint;
}

// A consumer marks a future second whose windows it will need. The first ring touch at or after that
// second copies the four boundary cumulatives before any write, so eviction cannot remove them. Keys are
// (at:32, owner hash:224); pending marks wait for their second and captured marks keep the boundaries.
// A mark's oldest boundary (at - 7200) leaves the ring only after 2,049 - 900 = 1,149 later buckets, each
// written by a touch that first captures the earliest matured mark; a capacity below 1,149 therefore
// captures every mark in time, whatever the traffic or message delays.
const OBS_MARK_CAPACITY: int = 1024;

struct ObsRing {
    count: uint16;
    curValue: int32;
    curHealthy: bool;
    history: Cell<ObsHistory>?;
    markCount: uint16;
    pending: map<uint256, bool>;
    marks: map<uint256, ObsMark>;
    optionPolicy: RemainingBitsAndRefs;
}

fun obs_ring_empty_cell(): cell { return obs_ring_initial(createEmptySlice()); }

fun obs_ring_initial(policy: slice): cell {
    return ObsRing { count: 0, curValue: 0, curHealthy: false, history: null, markCount: 0, pending: [], marks: [], optionPolicy: policy }.toCell();
}

fun obs_mark_key(at: int, owner: address): int {
    val (_, hash) = owner.getWorkchainAndHash();
    return (at << 224) | (hash >> 32);
}

fun obs_lane(lanes: int, i: int): int {
    return ((lanes >> (32 * i)) & 0xffffffff) - OBS_LANE_OFFSET;
}

fun obs_mask_bits(mask: int): int asm "UBITSIZE"

// Fold the elapsed mask bits into the prior tag. A set bit whose predecessor
// is clear starts a run. The highest such bit is its most recent start.
fun obs_run_tag(slot: ObsSlot, key: int, n: int): int {
    if (n == 0) { return slot.priorRun; }
    if (slot.mask == 255) { return slot.priorRun >= 0 ? slot.priorRun as int : key * OBS_BUCKET_SECONDS; }
    val mask = slot.mask & ((1 << n) - 1);
    val rises = mask & ~((mask << 1) | (slot.priorRun >= 0 ? 1 : 0));
    val prior = slot.priorRun >= 0 ? slot.priorRun as int : -1 - slot.priorRun;
    val since = rises == 0 ? prior : key * OBS_BUCKET_SECONDS + obs_mask_bits(rises) - 1;
    return (mask >> (n - 1)) != 0 ? since : -1 - since;
}

// Cumulatives at second n of the slot's bucket, n in 0..8.
@inline
fun obs_slot_cum(slot: ObsSlot, n: int): (int, int) {
    if (n == 0 || slot.mask == 0) { return (slot.cumV, slot.cumH); }
    var lanes = slot.lanes;
    var count = n;
    if (slot.mask == 255) {
        if (n < OBS_BUCKET_SECONDS) { lanes &= OBS_LANES_ALL >> (32 * (8 - n)); }
    } else {
        // A copy of the mask every 31 bits places bit i of copy i at bit
        // 32*i. Only that copy intersects the low bit of the same lane.
        val mask = slot.mask & ((1 << n) - 1);
        val spread = 0x2000000040000000800000010000000200000004000000080000001;
        val selected = (mask * spread) & OBS_LANE_UNIT;
        lanes &= selected * 0xffffffff;
        // Every 2^(32*i) is one modulo 2^32-1, so this counts the lanes.
        count = selected % 0xffffffff;
    }
    // A pair sums to fewer than 34 bits. Reducing the packed pairs modulo
    // 2^64 - 1 sums the four fields exactly (their total is below 2^35).
    val pairMask = 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff;
    val pairs = (lanes & pairMask) + ((lanes >> 32) & pairMask);
    val sum = pairs % 0xffffffffffffffff;
    return (slot.cumV + sum - count * OBS_LANE_OFFSET, slot.cumH + count);
}

// Records that the state is (value, healthy) from second nowTs on; false when that is already the
// state. It has no assert and no clock guard, because a pool must never fail on its ring: block time
// does not decrease for one account, and value is a bin id, which fits a lane.
fun ObsRing.write(mutate self, nowTs: int, value: int, healthy: bool): bool {
    if (self.count > 0 && self.curValue == value && self.curHealthy == healthy) {
        return false;
    }
    val bucket = nowTs / OBS_BUCKET_SECONDS;
    val offset = nowTs % OBS_BUCKET_SECONDS;
    var slot = ObsSlot { cumV: 0, cumH: 0, priorRun: -1, mask: 0, lanes: 0 };
    var history = ObsHistory { oldest: null, pairs: [], previous: null, last: { key: bucket, slot } };
    if (self.history != null) {
        history = self.history!.load();
    }
    if (self.count == 0) {
        self.count = 1;
    } else if (history.last.key == bucket) {
        slot = history.last.slot;
    } else {
        val prev = history.last.slot;
        var (v, h) = obs_slot_cum(prev, OBS_BUCKET_SECONDS);
        val gap = (bucket - history.last.key - 1) * OBS_BUCKET_SECONDS;
        if (self.curHealthy) {
            v += self.curValue * gap;
            h += gap;
        }
        slot = ObsSlot { cumV: v, cumH: h, priorRun: obs_run_tag(prev, history.last.key, OBS_BUCKET_SECONDS),
            mask: self.curHealthy ? 255 : 0,
            lanes: (self.curValue + OBS_LANE_OFFSET) * OBS_LANE_UNIT };
        if (history.previous != null) {
            val first = history.previous!;
            history.pairs.set(first.key, { first: first.slot, second: history.last });
            history.previous = null;
        } else {
            history.previous = history.last;
        }
        if (self.count < OBS_CAPACITY) {
            self.count += 1;
        } else if (history.oldest != null) {
            history.oldest = null;
        } else {
            var pairs = history.pairs.toLowLevelDict();
            val (_, leaf, _) = pairs.uDictDeleteFirstAndGet(32);
            val pair = lazy ObsPair.fromSlice(leaf!);
            history.oldest = pair.second.toCell();
            history.pairs = createMapFromLowLevelDict<uint32, ObsPair>(pairs);
        }
    }
    // Only the seconds from now on change; an elapsed second is never rewritten.
    if (offset == 0) {
        slot.lanes = ((value + OBS_LANE_OFFSET) * OBS_LANE_UNIT) as uint256;
        slot.mask = healthy ? 255 : 0;
    } else {
        val keepLanes = (1 << (32 * offset)) - 1;
        val keepMask = (1 << offset) - 1;
        slot.lanes = ((slot.lanes & keepLanes) | (((value + OBS_LANE_OFFSET) * OBS_LANE_UNIT) & ~keepLanes & OBS_LANES_ALL)) as uint256;
        slot.mask = ((slot.mask & keepMask) | (healthy ? (255 & ~keepMask) : 0)) as uint8;
    }
    history.last = { key: bucket, slot };
    self.history = history.toCell();
    self.curValue = value as int32;
    self.curHealthy = healthy;
    return true;
}

fun obs_history_at(c: Cell<ObsHistory>, bucket: int): ObsBucket? {
    val history = lazy c.load();
    if (bucket >= history.last.key) { return history.last; }
    if (history.previous != null && bucket >= history.previous!.key) { return history.previous; }
    val entry = history.pairs.findKeyLessOrEqual(bucket as uint32);
    if (entry.isFound) {
        val pair = entry.loadValue();
        if (bucket >= pair.second.key) { return pair.second; }
        return { key: entry.getKey(), slot: pair.first };
    }
    if (history.oldest != null) {
        val first = history.oldest!.load();
        if (bucket >= first.key) { return first; }
    }
    return null;
}

@inline
fun ObsBucket.cumulative(self, elapsed: int): (int, int) {
    val slot = self.slot;
    var (v, h) = obs_slot_cum(slot, min(elapsed, OBS_BUCKET_SECONDS));
    if (elapsed > OBS_BUCKET_SECONDS && (slot.mask >> 7) != 0) {
        val rest = elapsed - OBS_BUCKET_SECONDS;
        v += obs_lane(slot.lanes, 7) * rest;
        h += rest;
    }
    return (v, h);
}

// (found, sum of the value, healthy seconds) over the healthy seconds before t.
@inline
fun ObsRing.cumAt(self, t: int): (bool, int, int) {
    if (t < 0 || self.history == null) { return (false, 0, 0); }
    val entry = obs_history_at(self.history!, t / OBS_BUCKET_SECONDS);
    if (entry == null) { return (false, 0, 0); }
    val (v, h) = entry.cumulative(t - entry.key * OBS_BUCKET_SECONDS);
    return (true, v, h);
}

fun ObsRing.point(self, t: int): ObsPoint {
    val (found, v, h) = self.cumAt(t);
    return { found, v, h };
}

// Use the last run in the half-open interval. At the instant a live pool
// recovers, the preceding unhealthy second belongs to the old run.
@inline
fun ObsRing.shortWindow(self, t: int, current: bool): (ObsPoint, ObsPoint) {
    val missing = ObsPoint { found: false, v: 0, h: 0 };
    if (t < 0 || self.history == null) { return (missing, missing); }
    val row = obs_history_at(self.history!, t / OBS_BUCKET_SECONDS);
    if (row == null) { return (missing, missing); }
    val elapsed = t - row.key * OBS_BUCKET_SECONDS;
    val (v, h) = row.cumulative(elapsed);
    val end = ObsPoint { found: true, v, h };
    val start = self.point(t - ORACLE_WINDOW_SHORT);
    val total = h - start.h;
    if (!start.found || total == 0 || total == ORACLE_WINDOW_SHORT) { return (end, start); }
    val tag = obs_run_tag(row.slot, row.key, min(elapsed, OBS_BUCKET_SECONDS));
    if (current && self.curHealthy && tag < 0) { return (end, end); }
    val since = tag >= 0 ? tag : -1 - tag;
    return (end, since > t - ORACLE_WINDOW_SHORT ? self.point(since) : start);
}

// (found, sum of the value, healthy seconds) over [t - window, t).
fun ObsRing.windowAt(self, t: int, window: int): (bool, int, int) {
    val (found1, v1, h1) = self.cumAt(t);
    val (found0, v0, h0) = self.cumAt(t - window);
    if (!found1 || !found0) {
        return (false, 0, 0);
    }
    return (true, v1 - v0, h1 - h0);
}

// (available, floor of the average value over the healthy seconds, coverageBps) for [t - window, t),
// window > 0. An average needs both ends retained and 80% of the window healthy.
fun ObsRing.twapAt(self, t: int, window: int): (bool, int, int) {
    var found = false; var sum = 0; var healthy = 0;
    if (window == ORACLE_WINDOW_SHORT) {
        val (end, start) = self.shortWindow(t, false);
        found = end.found && start.found;
        sum = end.v - start.v;
        healthy = end.h - start.h;
    } else {
        (found, sum, healthy) = self.windowAt(t, window);
    }
    if (!found) { return (false, 0, 0); }
    val coverage = healthy * 10000 / window;
    if (healthy * 10000 < OBS_MIN_COVERAGE_BPS * window) {
        return (false, 0, coverage);
    }
    return (true, sum / healthy, coverage);
}

tolk 1.5.0

import "governance_types"
import "@stdlib/tvm-dicts"

// Each cursor separates the processed total from the pending per-day amounts.
@inline_ref
fun governance_day_delta(mutate days: map<uint32, coins>, through: uint32, day: uint32, delta: int): int {
    if (day <= through) { return delta; }
    val found = days.get(day);
    val amount = (found.isFound ? found.loadValue() : 0 as coins) + delta;
    if (amount == 0) { days.delete(day); }
    else { days.set(day, amount as coins); }
    return 0;
}

// Moving between buckets debits the old principal once. Within one bucket only its increase is due.
@inline_ref
fun governance_move_weight(mutate days: map<uint32, coins>, through: uint32,
    fromDay: uint32, toDay: uint32, principal: coins, increase: coins): int {
    var delta = 0;
    if (fromDay != toDay) {
        delta = governance_day_delta(mutate days, through, fromDay, -principal);
        increase += principal;
    }
    if (increase != 0) { delta += governance_day_delta(mutate days, through, toDay, increase); }
    return delta;
}

fun GovernanceStake.adjustWeight(mutate self, lock: GovernanceLock, bucketSeconds: int, delta: int) {
    self.mature += governance_day_delta(mutate self.buckets, self.matureThrough, lock.bucket, delta);
    self.expired += governance_day_delta(mutate self.expiring, self.expiredThrough, (lock.commitUntil / bucketSeconds) as uint32, delta);
}

fun GovernanceStake.rollComplete(self, today: int): bool {
    val young = self.buckets.findFirst();
    val end = self.expiring.findFirst();
    return (!young.isFound || young.getKey() > today - 30) && (!end.isFound || end.getKey() > today);
}

// The last due key bounds the sorted prefix. Every removed minimum through that key is due.
@inline_ref
fun governance_roll_days(mutate days: map<uint32, coins>, cutoff: int, limit: int,
    mutate cursor: uint32, mutate total: coins): int {
    var count = 0;
    val last = days.findKeyLessOrEqual(cutoff as uint32);
    if (!last.isFound) { cursor = max(cursor, cutoff) as uint32; return 0; }
    var tree = days.toLowLevelDict();
    repeat (limit) {
        val (key, value, _) = tree.uDictDeleteFirstAndGet(32);
        total += coins.fromSlice(value!);
        cursor = key! as uint32;
        count += 1;
        if (cursor == last.getKey()) { cursor = cutoff as uint32; break; }
    }
    days = createMapFromLowLevelDict<uint32, coins>(tree);
    return count;
}

// Alternation starts with maturity, so it gets ceil(limit/2) when both maps have work.
@inline_ref
fun GovernanceStake.roll(mutate self, today: int, limit: int): int {
    if (self.rollComplete(today)) {
        self.matureThrough = max(self.matureThrough, today - 30) as uint32;
        self.expiredThrough = max(self.expiredThrough, today) as uint32;
        return 0;
    }
    val youngQuota = (limit + 1) / 2;
    var young = governance_roll_days(mutate self.buckets, today - 30, youngQuota,
        mutate self.matureThrough, mutate self.mature);
    val expired = governance_roll_days(mutate self.expiring, today, limit - young,
        mutate self.expiredThrough, mutate self.expired);
    if (young == youngQuota && expired < limit - youngQuota) {
        young += governance_roll_days(mutate self.buckets, today - 30, limit - young - expired,
            mutate self.matureThrough, mutate self.mature);
    }
    return young + expired;
}

@inline_ref
fun governance_roll_through(mutate days: map<uint32, coins>, mutate cursor: uint32, until: int, mutate total: coins) {
    repeat (until - cursor) {
        cursor += 1;
        val removed = days.deleteAndGetDeleted(cursor);
        if (removed.isFound) { total += removed.loadValue(); }
    }
}

// Each unprocessed day after a cursor holds at most one key. If both spans fit, every due key is processed.
fun GovernanceStake.rollForWithdrawal(mutate self, today: int) {
    val maturity = max(self.matureThrough, today - 30);
    val expiry = max(self.expiredThrough, today);
    if ((maturity - self.matureThrough) + (expiry - self.expiredThrough) <= 8) {
        governance_roll_through(mutate self.buckets, mutate self.matureThrough, maturity, mutate self.mature);
        governance_roll_through(mutate self.expiring, mutate self.expiredThrough, expiry, mutate self.expired);
    } else {
        self.roll(today, 8);
    }
}

// Exact even when the roll is incomplete; callers use only present/future buckets.
fun GovernanceStake.weightAt(self, day: int): coins {
    var scaled = 30 * (self.mature - self.expired);
    var item = self.buckets.findFirst();
    while (item.isFound) {
        val age = day - item.getKey();
        if (age >= 7) { scaled += item.loadValue() * min(age, 30); }
        item = self.buckets.iterateNext(item);
    }
    var end = self.expiring.findFirst();
    while (end.isFound && end.getKey() <= day) {
        scaled -= 30 * end.loadValue();
        end = self.expiring.iterateNext(end);
    }
    return scaled / 30;
}

// Transaction paths call this only after rollComplete, so at most 23 young keys contribute.
fun GovernanceStake.snapshot(self, day: int): coins {
    var scaled = 30 * (self.mature - self.expired);
    var item = self.buckets.findFirst();
    while (item.isFound && item.getKey() <= day - 7) {
        scaled += item.loadValue() * (day - item.getKey());
        item = self.buckets.iterateNext(item);
    }
    return scaled / 30;
}

fun GovernanceLock.weight(self, start: uint32, bucketSeconds: int): (coins, uint122) {
    val day = start / bucketSeconds;
    val age = day - self.bucket;
    val commitment = self.commitChangedAt >= start ? self.prevCommit : self.commitUntil;
    if (age < 7 || commitment / bucketSeconds <= day) { return (0, 0); }
    val q = self.amount * min(age, 30) / 30;
    val remaining = commitment - start;
    val multiplier = remaining >= 90 * bucketSeconds ? 4 : remaining >= 30 * bucketSeconds ? 2 : 1;
    return (q, q * multiplier);
}

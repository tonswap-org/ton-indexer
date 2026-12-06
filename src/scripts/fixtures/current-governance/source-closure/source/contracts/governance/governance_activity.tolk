tolk 1.5.0

import "@stdlib/gas-payments"
import "governance_proposals"
import "governance_types"
import "../shared/platform_activity"
import "../shared/utils/error_codes"

struct (0x47445545) GovDue { tick:uint64 }

// The empty tail is the original, unbound assets layout. A release binds the relay once with GTOK.
fun governance_relay(tail:slice):address?{
    if(tail.isEmpty()){return null;}
    val relay=tail.loadAddress();tail.assertEnd();assert(relay.getWorkchain()==BASECHAIN) throw ERR_GOVERNANCE_CONFIG;
    return relay;
}
fun GovernanceStorage.activityCost(self):coins{
    return self.assets.load().activity.isEmpty()?0:activity_pool_cost();
}
fun GovernanceStorage.notify(self,payer:address){
    val relay=governance_relay(self.assets.load().activity);
    if(relay!=null){pool_send_activity(relay!,activity_refund(payer,relay!));}
}
fun GovernanceProps.wakeAt(self):int{
    if(self.wakeup.isEmpty()){return 0;}
    var tail=self.wakeup;val at=tail.loadUint(32);tail.assertEnd();return at;
}
fun GovernanceProps.setWake(mutate self,at:int){
    self.wakeup=at==0?createEmptySlice():beginCell().storeUint(at,32).endCell().beginParse();
}
fun GovernanceProps.noteDue(mutate self,at:int){
    val old=self.wakeAt();if(old==0||at<old){self.setWake(at);}
}
// Start and decision times are uint32. Even 28 more mainnet buckets keep expiry below 2^33.
const GOV_TIME_BOUND = 1 << 33

fun governance_due_scan(props: GovernanceProps, now: int): (int, int, int) {
    val bucket = governance_bucket();
    val normal = governance_params_for_bucket(0, bucket);
    // The fourth uint2 value follows the normal default in governance_params_for_bucket.
    val byClass: array<GovernanceParams> = [
        normal, governance_params_for_bucket(1, bucket), governance_params_for_bucket(2, bucket), normal
    ];
    // Read the timing prefix of every row, including queued proposals whose voting slots were reused.
    val rows = createMapFromLowLevelDict<uint32, slice>(props.proposals.toLowLevelDict());
    var bestId = 0;
    var bestScore = 2 * GOV_TIME_BOUND;
    var nextWake = GOV_TIME_BOUND;
    var dueCount = 0;
    var item = rows.findFirst();
    while (item.isFound) {
        val p = lazy GovernanceProposal.fromSlice(item.loadValue());
        val params = byClass.get(p.class);
        val close = p.closeAtForParams(params);
        val eta = close + params.delay;
        val due = p.queued ? eta : close;
        if (now >= due) {
            dueCount += 1;
            val expires = eta + params.grace;
            // All live expiries sort before cleanup. Strict comparison keeps the lowest ID on a tie.
            var score = GOV_TIME_BOUND + due;
            if ((p.decidedAt != 0) & (now <= expires)) {
                score = expires;
                if (now < eta) { nextWake = min(nextWake, eta); }
            }
            if (score < bestScore) { bestId = item.getKey(); bestScore = score; }
        } else {
            nextWake = min(nextWake, due);
        }
        item = rows.iterateNext(item);
    }
    // One tick advances one proposal. With more due, the next tick can run immediately.
    return (bestId, bestScore & (GOV_TIME_BOUND - 1), dueCount > 1 ? now : nextWake & (GOV_TIME_BOUND - 1));
}
fun governance_scan_value():coins{return calculateGasFee(BASECHAIN,500000)+calculateForwardFee(BASECHAIN,1200,2);}

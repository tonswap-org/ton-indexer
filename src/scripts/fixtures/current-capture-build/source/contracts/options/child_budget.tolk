tolk 1.5.0
import "@stdlib/gas-payments";
import "../generated/op/options";
import "../generated/op/oracle";
import "../shared/oracle/evidence";
import "./option_limits";

const CHILD_REQUEST_GAS = 60000;
const CHILD_REPLY_GAS = 120000;
// Full Factory commit/settlement plus the Vault continuation, each with margin.
const CHILD_SETTLEMENT_TAIL_GAS = 301000;
// The factory records a terminal notice and schedules payouts.
const CHILD_NOTICE_GAS = 60000;
// Bounced expiry queries from a bound pool before the series voids; a healthy pool never bounces one.
const OPTION_SETTLE_MAX_BOUNCES = 3;
fun child_transport_fee(): coins { return calculateForwardFee(BASECHAIN,1900,3); }
fun child_callback_value(): coins {
    return calculateGasFee(BASECHAIN,CHILD_SETTLEMENT_TAIL_GAS) + 3*child_transport_fee();
}
fun child_notice_value(): coins { return calculateGasFee(BASECHAIN,CHILD_NOTICE_GAS)+child_transport_fee(); }
// Seeding marks expiry at every bound pool, so that its windows survive until settlement.
fun child_seed_query_value(kind: int): coins {
    return (kind==OPTION_KIND_OUTPERF?2:1)*(oracle_mark_value()+calculateGasFee(BASECHAIN,CHILD_REPLY_GAS)+child_transport_fee());
}
fun child_unmark_total(kind: int): coins { return (kind==OPTION_KIND_OUTPERF?2:1)*oracle_unmark_value(); }
fun child_query_value(kind: int): coins {
    return (kind==OPTION_KIND_OUTPERF?2:1)*(oracle_min_forward()+calculateGasFee(BASECHAIN,CHILD_REPLY_GAS)+child_transport_fee());
}
fun child_min_value(kind: int,op: int): coins {
    val base=calculateGasFee(BASECHAIN,CHILD_REQUEST_GAS)+child_transport_fee();
    if(op==OP_OPTION_SEED) {return base+child_seed_query_value(kind);}
    if(op==OP_OX_BUY) {return base+child_query_value(kind)+child_callback_value();}
    if(op==OP_OPTION_SETTLE || op==OP_OX_DUE_SETTLE) {return base+child_query_value(OPTION_KIND_SHOUT)+child_notice_value()+child_unmark_total(kind);}
    if(op==OP_SHOUT) {return base+child_query_value(OPTION_KIND_SHOUT);}
    if(op==OP_OX_SETTLE_Q) {return base+child_callback_value();}
    if(op==OP_OF_EXERCISE) {return base+child_query_value(OPTION_KIND_SHOUT)+child_callback_value();}
    return base;
}

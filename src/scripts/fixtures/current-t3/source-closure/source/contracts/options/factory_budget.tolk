tolk 1.5.0
import "@stdlib/gas-payments";
import "./child_budget";
import "../generated/op/options";
import "../shared/oracle/verdict";
import "./option_limits";
import "../shared/platform_activity";

const OPTION_FACTORY_GAS = 120000;
// One due step: a bounded position scan, its queries and the index update. Three payouts keep a full step
// under GasVault's 1 GRAM row value at every qualified fee profile, including forward prices x256.
const OPTION_DUE_GAS = 150000;
const OPTION_DUE_POSITIONS = 3;
const OPTION_DUE_SCAN = 16;
// Steps without progress back a series off: four immediate retries, then 60 s doubling to one day. A series
// with open or pending positions never leaves the index, so no operator has to reinstate an entitlement.
const OPTION_DUE_FREE_TRIES = 4;
const OPTION_DUE_BACKOFF = 60;
const OPTION_DUE_MAX_BACKOFF = 86400;
fun of_due_backoff(tries: int): int {
    return tries<OPTION_DUE_FREE_TRIES?0:min(OPTION_DUE_BACKOFF<<min(tries-OPTION_DUE_FREE_TRIES,11),OPTION_DUE_MAX_BACKOFF);
}
fun of_due_local(): coins { return calculateGasFee(BASECHAIN,OPTION_DUE_GAS)+child_transport_fee(); }
fun of_due_settle(): coins { return child_min_value(OPTION_KIND_OUTPERF,OP_OX_DUE_SETTLE)+child_transport_fee(); }
fun of_due_pay(): coins { return child_min_value(OPTION_KIND_OUTPERF,OP_OX_SETTLE_Q)+child_transport_fee(); }
fun of_local_value(): coins { return calculateGasFee(BASECHAIN,OPTION_FACTORY_GAS)+child_transport_fee(); }
fun of_record_rent(): coins {
    return 2*calculateStorageFee(BASECHAIN,OPTION_MAX_TENOR+OPTION_BUY_CUTOFF+2592000,2400,8);
}
fun of_admission_value(kind: int): coins {
    if(kind==1){return of_local_value()+child_callback_value();}
    return of_local_value()+child_min_value(OPTION_KIND_OUTPERF,OP_OX_BUY)+of_record_rent();
}
fun of_min_value(op: int): coins {
    if(op==OP_OS_CREATE){return option_create_value()-calculateGasFee(BASECHAIN,OPTION_MANAGER_GAS);}
    // A holder's own exercise also funds its activity notice, which the vault sends after payment.
    if(op==OP_FACTORY_EXERCISE){return of_local_value()+child_min_value(1,OP_OX_SETTLE_Q)+activity_pool_cost();}
    if(op==OP_OF_EXERCISE){return of_local_value()+child_min_value(1,OP_OF_EXERCISE)+activity_pool_cost();}
    if(op==OP_OV_CANCEL || op==OP_OPTION_WITHDRAW_REQUEST){return of_local_value()+child_callback_value();}
    if(op==OP_OV_ADMIT){return of_admission_value(2);}
    if(op==OP_OF_DUE){return of_due_local()+max(of_due_settle(),OPTION_DUE_POSITIONS*of_due_pay());}
    return of_local_value();
}

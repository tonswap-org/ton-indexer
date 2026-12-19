tolk 1.5.0

import "@stdlib/gas-payments";
import "@gen/op/orders";
import "../shared/platform_activity";
import "../shared/jetton/jetton_quotes";
import "../shared/jetton/tep74_codec";
import "../shared/dex/swap_payload";

const ORDER_ACTIVE = 1;
const ORDER_EXECUTING = 2;
const ORDER_CLOSED = 3;
const ORDER_FILLED = 1;
const ORDER_CANCELLED = 2;
const ORDER_EXPIRED = 3;
const ORDER_EXEC_DOMAIN = 9223372036854775808;
const ORDER_ATTEMPT_GAP = 60;
const ORDER_STUCK_TIMEOUT = 3600;
const ORDER_MIN_TIP = 20000000;
const ORDER_CLOSE_REWARD_GAS = 150000;
const ORDER_CLOSED_RESERVE = 10000000;
const ORDER_RENT_RESERVE = 20000000;
const ORDER_EXEC_GAS = 60000;
const ORDER_CREATE_GAS = 60000;
const ORDER_INIT_GAS = 30000;
const ORDER_CONTROL_GAS = 40000;
const ORDER_CREDIT_GAS = 40000;
const ORDER_BOUNCE_GAS = 40000;
// A terminal refund never needs a reply to settle order state.
const ORDER_CLOSED_BOUNCE_GAS = 0;
const ORDER_FORWARD_GAS = 400000;
const ERR_ORDER_AUTH = 1240;
const ERR_ORDER_STATE = 1241;
const ERR_ORDER_ELIGIBLE = 1242;
const ERR_ORDER_VALUE = 1243;
const ERR_ORDER_SLOT = 1244;
const ERR_ORDER_GAP = 1245;
const ERR_ORDER_FORWARD = 1246;
const ERR_ORDER_TERMS = 1247;
// Transaction-driven execution. Allowances keep at least 20% above the measured paths, with queue
// operations at the 65-node depth bound of a 64-bit dictionary key.
const ORDER_POKE_GAS = 60000;
const ORDER_FACTORY_DUE_GAS = 110000;
const ORDER_FACTORY_TICK_GAS = 20000;
const ORDER_FACTORY_POKE_GAS = 110000;
// Row insertion inside an automated creation, beyond ORDER_CREATE_GAS.
const ORDER_FACTORY_ENROLL_GAS = 60000;
// Unmeasured tail of one poke iteration: message build and send.
const ORDER_TICK_SEND_GAS = 3000;
const ORDER_TICK_BATCH = 2;
// About two cells per row; this keeps the factory well inside the 65,536-cell account limit.
const ORDER_QUEUE_MAX = 16384;
const ORDER_POKE_LEASE = 600;
const ORDER_AUTO_RETRY = 300;
const ORDER_AUTO_BACKOFF_MAX = 8;
// A row lives at most from creation through the latest start and longest lifetime.
const ORDER_ENTRY_SECONDS = 10368000;
const ORDER_ENTRY_BITS = 700;
const ORDER_ENTRY_CELLS = 3;

struct OrderNums {
    amountIn: coins;
    minOutTotal: coins;
    slices: uint8;
    interval: uint32;
    startAt: uint32;
    expiresAt: uint32;
    tipPerSlice: coins;
    forwardGas: uint32;
    walletGas: uint32;
    walletGram: coins;
    // The keeper that may dispatch slices besides the owner; the factory itself for an automated order.
    executor: address;
    walletBudget: Cell<JettonWalletBudget>;
}
struct OrderTerms { inputMaster: address; pool: address; sellIndex: uint1; recipient: address; nums: Cell<OrderNums> }
struct OrderPeers { inputWallet: address?; keeper: address?; prevKeeper: address? }
struct OrderBody {
    state: uint2;
    closeReason: uint2;
    executedSlices: uint8;
    execId: uint32;
    lastExecutedAt: uint32;
    attemptAt: uint32;
    cancelRequested: bool;
    refundSeen: bool;
    // 0 none, 1 matching SWR3 credit, 2 matching JCLR credit.
    refundKind: uint2;
    // 0 none, 1 REFUND, 2 INPUT_OWED.
    refusal: uint2;
    // Factory row key dueAt:32|seq:32, set at creation and on each reported move; 0 when the order has no row.
    queuedKey: uint64;
    // Consecutive refused automated attempts; each doubles the automated retry gap.
    misses: uint4;
    peers: Cell<OrderPeers>;
    terms: Cell<OrderTerms>;
}
struct OrderStorage { factory: address; owner: address; nonce: uint64; body: Cell<OrderBody>? }
// Rows are keyed dueAt:32|seq:32 and hold the order address hash. The factory assigns seq once per
// enrollment, so an order cannot choose a key and the dictionary depth stays within 65 nodes.
struct OrderFactoryStorage { orderCode: cell; salt: uint64; count: uint16; seq: uint32; queue: map<uint64, uint256>; relay: RemainingBitsAndRefs }
struct (0x4f435254) CreateOrder { queryId: uint64; nonce: uint64; terms: Cell<OrderTerms> }
// key is the row the factory created for an automated order, or 0 when it had no capacity.
struct (0x4f494e49) OrderInit { queryId: uint64; key: uint64; terms: Cell<OrderTerms> }
struct (0x4f455845) ExecuteSlice { queryId: uint64; forwardGram: coins }
struct (0x4f434e4c) CancelOrder { queryId: uint64 }
struct (0x4f434c53) CloseExpired { queryId: uint64 }
struct (0x4f574452) WithdrawJetton { queryId: uint64; wallet: address; amount: coins; recovery: cell? }
struct (0x4f4b5044) KeeperPaid { execId: uint32; status: uint8; tip: coins }
struct (0x4f434c44) OrderClosed { reason: uint8; executedSlices: uint8; refund: coins; away: coins }
// GasVault rows send `op tick` with empty arguments.
struct (0x4f41544b) OrderTick { tick: uint64 }
// cost is the payer's measured spend for this poke: its share of the tick, transport and the attached value.
struct (0x4f504f4b) OrderPoke { queryId: uint64; key: uint64; cost: coins; payer: address }
// Keys precede addresses so a 256-bit bounce still names the row. paid is the order's own repayment.
// The child supplies its immutable identity. The factory authenticates the child and selects the relay.
struct (0x4f464143) OrderFundingActivity { owner: address; nonce: uint64 }
fun order_factory_notice_value(): coins { return calculateGasFee(BASECHAIN, ORDER_CREATE_GAS) + activity_pool_cost(); }
fun order_funding_notice_value(): coins {
    return calculateGasFee(BASECHAIN, ORDER_CREDIT_GAS) + activity_forward_fee() + order_factory_notice_value();
}

struct (0x4f445545) OrderDue { queryId: uint64; was: uint64; next: uint32; paid: coins; payer: address; owner: address; nonce: uint64 }
struct (0x4f52454e) OrderRearm { queryId: uint64 }

@inline
fun order_slice(amountIn: coins, slices: int, done: int): coins {
    return done == slices - 1 ? amountIn - (slices - 1) * (amountIn / slices) : amountIn / slices;
}
@inline
fun order_sold(amountIn: coins, slices: int, done: int): coins { return done == slices ? amountIn : done * (amountIn / slices); }
@inline
fun order_leg(n: OrderNums, fwd: coins, bits: int, cells: int, bounceGas: int): coins {
    return jetton_leg_value(n.walletGas,n.walletGram,n.walletBudget.load(),fwd,bits,cells,bounceGas);
}
fun order_refund_forward(): coins { return calculateGasFee(BASECHAIN,ORDER_CREDIT_GAS); }
// One maximum order lifetime after closure, at the qualified full-account size bounds.
fun order_late_refund_fees(): coins {
    return calculateStorageFee(BASECHAIN,7776000,100000,200) + calculateForwardFee(BASECHAIN,1000,1);
}
// Kept as one function: four handlers and getters quote it, and inlined at each it made every order's code (which
// each order stores and pays rent for) about 10,000 bits larger, past the order state's 100,000-bit budget.
@noinline
fun order_forward_floor(n: OrderNums): coins {
    return calculateGasFee(BASECHAIN,max(n.forwardGas,ORDER_FORWARD_GAS)) + swap_aux_value() + swap_log_fee()
        + order_leg(n,order_refund_forward(),628,1,POOL_BOUNCE_GAS) + jetton_owed_open_value(628,1);
}
fun order_exec_fee(): coins {
    return calculateGasFee(BASECHAIN,ORDER_EXEC_GAS) + 2 * calculateForwardFee(BASECHAIN,2000,3);
}
fun order_control_value(): coins { return calculateGasFee(BASECHAIN,ORDER_CONTROL_GAS) + 3 * calculateForwardFee(BASECHAIN,2000,3); }
fun order_close_reward(): coins {
    return max(ORDER_MIN_TIP,calculateGasFee(BASECHAIN,ORDER_CLOSE_REWARD_GAS) + 3*calculateForwardFee(BASECHAIN,2000,4));
}
fun order_poke_forward(): coins { return calculateForwardFee(BASECHAIN,1000,1); }
fun order_queued(key: int): bool { return key!=0; }
fun order_seq(key: int): int { return key&0xffffffff; }
fun order_due_forward(): coins { return calculateForwardFee(BASECHAIN,1000,2); }
fun order_return_forward(): coins { return calculateForwardFee(BASECHAIN,700,1); }
fun order_due_value(): coins { return order_due_forward()+calculateGasFee(BASECHAIN,ORDER_FACTORY_DUE_GAS)+order_return_forward(); }
// Attached to each poke: the order handler and the factory's due round trip back to the payer.
fun order_poke_value(): coins { return calculateGasFee(BASECHAIN,ORDER_POKE_GAS)+order_due_value(); }
// Upper bound of a payer's measured poke cost; an automated order must hold it to be poked.
fun order_poke_charge(): coins { return order_poke_value()+calculateGasFee(BASECHAIN,ORDER_FACTORY_POKE_GAS)+order_poke_forward(); }
fun order_tick_value(pokes: int): coins {
    return calculateGasFee(BASECHAIN,ORDER_FACTORY_TICK_GAS+pokes*ORDER_FACTORY_POKE_GAS)+pokes*(order_poke_forward()+order_poke_value())+order_return_forward();
}
// Prepaid factory rent for one queue row; the factory retains it at creation.
fun order_enroll_fee(): coins { return calculateStorageFee(BASECHAIN,ORDER_ENTRY_SECONDS,ORDER_ENTRY_BITS,ORDER_ENTRY_CELLS); }
fun order_auto(n: OrderNums,factory: address): bool { return n.executor==factory; }
// Gross native value one automated attempt must hold; unused transport returns to the order.
fun order_auto_dispatch(n: OrderNums): coins { return order_leg(n,order_forward_floor(n),972,1,ORDER_BOUNCE_GAS)+order_exec_fee(); }
// Row rent and insertion, the closing dequeue, one poke, one reserved final poke and one gross attempt.
fun order_auto_reserve(n: OrderNums): coins {
    return order_enroll_fee()+calculateGasFee(BASECHAIN,ORDER_FACTORY_ENROLL_GAS)+order_due_value()+2*order_poke_charge()+order_auto_dispatch(n);
}
// A factory poke must also leave the budget needed if the current or next slice is still away at close.
@noinline
fun order_refund_need(n: OrderNums,b: OrderBody,protectLate: bool = false): coins {
    val away=b.state==ORDER_EXECUTING && !b.refundSeen?order_slice(n.amountIn,n.slices,b.executedSlices):(0 as coins);
    val refund=n.amountIn-order_sold(n.amountIn,n.slices,b.executedSlices)-away;
    val waiting=protectLate && (away>0 || b.state==ORDER_ACTIVE);
    var legs=refund>0?1:0;
    if(waiting && (away>0 || b.executedSlices+1<n.slices)){legs+=1;}
    val transfers=legs>0?legs*order_leg(n,0,0,0,ORDER_CLOSED_BOUNCE_GAS):0;
    return transfers+ORDER_CLOSED_RESERVE+2*calculateForwardFee(BASECHAIN,2000,4)+(waiting?order_late_refund_fees():(0 as coins));
}
fun order_close_balance(n: OrderNums,b: OrderBody,protectLate: bool = false): coins {
    return order_close_reward()+order_refund_need(n,b,protectLate)+(order_queued(b.queuedKey)?order_due_value():(0 as coins));
}
fun order_bond(n: OrderNums,auto: bool): coins {
    // A final fill earns its tip. A timeout instead needs the public reward and the waiting refund fees.
    val terminal=max(n.tipPerSlice,order_close_reward()+order_late_refund_fees());
    val bond=(n.slices-1)*n.tipPerSlice + terminal + ORDER_CLOSED_RESERVE + ORDER_RENT_RESERVE
        + jetton_discover_value(n.walletGram) + 2*order_leg(n,0,0,0,ORDER_CLOSED_BOUNCE_GAS)
        + calculateGasFee(BASECHAIN,ORDER_INIT_GAS);
    return auto?bond+order_auto_reserve(n):bond;
}
fun order_initial(factory: address, owner: address, nonce: uint64): cell { return OrderStorage { factory,owner,nonce,body:null }.toCell(); }
fun order_validate(terms: Cell<OrderTerms>, owner: address): OrderTerms {
    val t=terms.load(); val n=t.nums.load();
    // fromCell/load assertEnd, including every immutable profile reference.
    val profile=jetton_budget_try_parse(n.walletBudget as cell);
    assert (owner.getWorkchain()==0 && t.inputMaster.getWorkchain()==0 && t.pool.getWorkchain()==0
        && t.recipient.getWorkchain()==0 && t.pool!=t.inputMaster && t.recipient!=t.pool
        && n.executor.getWorkchain()==0) throw ERR_ORDER_TERMS;
    val now=blockchain.now(); val start=max(n.startAt,now);
    assert (n.slices>=1 && n.slices<=50 && n.amountIn>=n.slices && n.minOutTotal>0
        && ((n.slices==1 && n.interval==0) || (n.slices>1 && n.interval>=120 && n.interval<=86400))
        && n.startAt<=now+2592000 && start+(n.slices-1)*n.interval<n.expiresAt && n.expiresAt<=now+7776000
        && n.tipPerSlice>=ORDER_MIN_TIP && n.forwardGas>=ORDER_FORWARD_GAS
        && n.walletGas>=10000 && n.walletGas<=500000 && n.walletGram<=500000000
        && profile!=null && jetton_budget_valid(profile!,n.walletGas)) throw ERR_ORDER_TERMS;
    return t;
}

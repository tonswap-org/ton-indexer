tolk 1.5.0

import "@stdlib/gas-payments";
import "../generated/op/t3";

// A reserve deposit's credit: the hub holds its tokens for owner until it is executed or refunded.
struct T3ReserveCredit { owner: address; queryId: uint64; amount: coins; intent: cell }

// The hub's compute budget for a record's request (HubExecute, HubDispatch) and for a deposit's notification. A
// record funds a refused request's return from what is left after it.
const T3_HUB_GAS = 350000;

// The legs of a deposit (slots 0..2) or redemption (slot 3), each with at most one record account: the payout of
// reserve output 0..2, the mint, and a deposit's pending credit.
const T3_HUB_LEG_MINT = 3;
const T3_HUB_LEG_CREDIT = 4;

const T3_HUB_RECORD_EMPTY = 0;
// A pending credit waiting for a step, or a failed leg waiting for a retry.
const T3_HUB_RECORD_OPEN = 1;
// The credit or the leg's current attempt is with the hub (or, for a pair's first credit, with its partner), or
// it was executed or sent.
const T3_HUB_RECORD_SENT = 2;

const T3_HUB_RECORD_GAS = 40000;
// A record's refusal of a pending credit it already holds. Only this refusal tells the hub that its second count
// of the deposit has no claim behind it.
const T3_HUB_RECORD_HELD = 1062;
// A record reserves rent for a year at its creation and on every step: longer than any evidence it accepts
// (T3_EVIDENCE_SECONDS), so it outlives the evidence that could replay it. Past that it freezes, which keeps its
// state hash and refuses evidence; its owner unfreezes it with its last state.
const T3_HUB_RECORD_RENT_SECONDS = 31536000;
// Largest record data: the state cell (435 bits), a credit body (64), its credit (455) and a normalized intent
// (at most 425): four cells. A leg's state and terms (722) take two.
const T3_HUB_RECORD_DATA_BITS = 1379;
const T3_HUB_RECORD_DATA_CELLS = 4;

// What the hub sends for a leg's current attempt: owner receives its excess and alone may redirect it.
struct T3HubLegTerms { amount: coins; recipient: address; owner: address; queryId: uint64 }
// A pending credit; partner names the pair partner it was sent to (0: none).
struct T3HubCreditBody { credit: Cell<T3ReserveCredit>; partner: uint64 }
struct T3HubRecordState { hub: address; slot: uint2; key: uint64; leg: uint3; phase: uint2; number: uint64; sentAt: uint32; body: cell? }

fun t3_hub_record_initial(hub: address, slot: int, key: uint64, leg: int): Cell<T3HubRecordState> {
    return T3HubRecordState { hub, slot: slot as uint2, key, leg: leg as uint3, phase: T3_HUB_RECORD_EMPTY, number: 0, sentAt: 0, body: null }.toCell();
}
fun t3_hub_record_init(hub: address, slot: int, key: uint64, leg: int, code: cell): AutoDeployAddress {
    return { workchain: 0, stateInit: { code, data: t3_hub_record_initial(hub,slot,key,leg) } };
}
// Code geometry as the record prices it: the code graph and one ordinary cell wrapping its reference.
fun t3_hub_record_geometry(code: cell): (int,int) {
    val (cells,bits,_) = beginCell().storeRef(code).endCell().calculateSizeStrict(65536);
    return (cells,bits);
}
fun t3_hub_record_rent(codeCells: int, codeBits: int): coins {
    return calculateStorageFee(0,T3_HUB_RECORD_RENT_SECONDS,codeBits + T3_HUB_RECORD_DATA_BITS,codeCells + T3_HUB_RECORD_DATA_CELLS);
}
// Hub -> record: the deposit's pending credit (slot and key let the hub authenticate a refusal's bounce). counted
// says whether this send counted the deposit (a registration) or not (a reopening after a certified failure of an
// earlier send); sentAt dates the send for a failure certificate's evidence window.
fun t3_hub_record_open_body(slot: int, key: uint64, counted: bool, sentAt: uint32, credit: Cell<T3ReserveCredit>): cell {
    return beginCell().storeUint(OP_T3_HUB_RECORD_OPEN,32).storeUint(slot,2).storeUint(key,64).storeBool(counted).storeUint(sentAt,32).storeRef(credit).endCell();
}
const T3_HUB_RECORD_OPEN_BITS = 131;
// Hub -> record: authenticated failure of the leg's attempt sent at sentAt with these terms.
fun t3_hub_record_fail_body(attempt: uint64, sentAt: uint32, terms: Cell<T3HubLegTerms>): cell {
    return beginCell().storeUint(OP_T3_HUB_RECORD_FAIL,32).storeUint(attempt,64).storeUint(sentAt,32).storeRef(terms).endCell();
}

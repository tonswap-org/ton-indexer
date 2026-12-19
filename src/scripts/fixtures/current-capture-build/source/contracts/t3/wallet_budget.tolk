tolk 1.5.0

import "@gen/op/tep";
import "@stdlib/gas-payments";
import "wallet_types";
import "../shared/jetton/tep74_codec";

// Compute is bounded and independent of the wallet's history.
const T3_WALLET_GAS = 250000;
const T3_WALLET_SEND_GAS = 150000;
const T3_WALLET_RECEIVE_GAS = 50000;
// Every transfer funds the failure hand-off; RecordFail needs less compute than a retry or cancellation.
const T3_WALLET_BOUNCE_GAS = 90000;
const T3_RECORD_GAS = 100000;
const T3_RECORD_FAIL_GAS = 25000;
const T3_WALLET_RENT_SECONDS = 157680000;
// Failure evidence of an attempt is accepted for 90 days after it was sent. Every record that accepts evidence
// holds rent for T3_WALLET_RENT_SECONDS (5 years) at that time's prices, so the record that remembers an accepted
// failure outlives all evidence of it unless storage prices rise more than 20-fold within those 90 days.
const T3_EVIDENCE_SECONDS = 7776000;
// Pristine config and state: two cells and at most 1491 bits, including a maximum-width Coins balance.
const T3_WALLET_DATA_BITS = 1491;
const T3_WALLET_DATA_CELLS = 2;
// A record's data: one cell of 765 bits.
const T3_RECORD_DATA_BITS = 765;
fun t3_wallet_code_size(code: cell): (int,int) {
    val graph = beginCell().storeRef(code).endCell();
    val (cells,bits,_) = graph.calculateSizeStrict(65536);
    return (cells,bits);
}
fun t3_wallet_rent_for_size(cells: int,bits: int): coins {
    return calculateStorageFee(0,T3_WALLET_RENT_SECONDS,bits + T3_WALLET_DATA_BITS,cells + T3_WALLET_DATA_CELLS);
}
fun t3_wallet_rent(code: cell): coins {
    val (cells,bits) = t3_wallet_code_size(code);
    return t3_wallet_rent_for_size(cells,bits);
}
// cells/bits: a record's code geometry with its code wrapper (t3_wallet_code_size of the record code).
fun t3_record_rent(cells: int,bits: int): coins {
    return calculateStorageFee(0,T3_WALLET_RENT_SECONDS,bits + T3_RECORD_DATA_BITS,cells + 1);
}
@inline_ref
fun t3_record_value(cells: int,bits: int,queryId: uint64,response: address?): coins {
    return calculateGasFee(0,T3_RECORD_FAIL_GAS) + t3_record_rent(cells,bits) + t3_wallet_excess_fee(queryId,response) + 1;
}
// Hand-off of failure evidence to the record: the RecordFail forward with the record's StateInit (the code
// wrapper counts the StateInit cell, 53 bits its flags and the wallet geometry), then the record itself.
// bodyCells/bodyBits: the size of the attempt's delivery or burn body, op and attempt graph.
@inline_ref
fun t3_record_handoff(bodyCells: int,bodyBits: int,queryId: uint64,response: address?,cells: int,bits: int): coins {
    return calculateForwardFee(0,bits + T3_RECORD_DATA_BITS + bodyBits + 53,cells + 1 + bodyCells)
        + t3_record_value(cells,bits,queryId,response);
}
fun t3_wallet_excess_body(queryId: uint64): cell {
    return beginCell().storeUint(OP_TEP74_EXCESSES,32).storeUint(queryId,64).endCell();
}
@inline_ref
fun t3_wallet_excess_fee(queryId: uint64, response: address?): coins {
    if (response == null) { return 0; }
    return createMessage({ bounce: BounceMode.NoBounce, dest: response!, value: 0, body: t3_wallet_excess_body(queryId) })
        .estimateFeeWithoutSending(SEND_MODE_REGULAR);
}
fun t3_wallet_notification(terms: WalletTerms): cell {
    val d = terms.details.load();
    return beginCell().storeUint(OP_TEP74_TRANSFER_NOTIFICATION,32).storeUint(d.queryId,64).storeCoins(terms.amount)
        .storeAddress(terms.owner).storeSlice(d.forwardPayload.beginParse()).endCell();
}
@inline_ref
fun t3_wallet_command_gas(details: WalletDetails): int {
    val graph = beginCell().storeRef(details.forwardPayload).storeMaybeRef(details.customPayload).endCell();
    assert (graph.depth() <= 200) throw 855;
    val (cells,_,_,valid) = graph.calculateSize(384);
    assert (valid) throw 855;
    return cells! <= 64 ? T3_WALLET_SEND_GAS : T3_WALLET_GAS;
}
@inline_ref
fun t3_wallet_receive_gas(details: WalletDetails): int {
    if (details.forwardValue == 0) { return T3_WALLET_RECEIVE_GAS; }
    val (_,_,_,small) = details.forwardPayload.calculateSize(64);
    return small ? T3_WALLET_RECEIVE_GAS : T3_WALLET_GAS;
}
fun t3_wallet_receive_value(terms: WalletTerms,coldRent: coins,failure: coins): coins {
    val d = terms.details.load();
    var delivered = coldRent;
    if (d.forwardValue > 0) {
        delivered += d.forwardValue + createMessage({ bounce: BounceMode.NoBounce, dest: terms.recipient,
            value: d.forwardValue, body: t3_wallet_notification(terms) }).estimateFeeWithoutSending(SEND_MODE_PAY_FEES_SEPARATELY);
    }
    // Recipient actions and its rent reserve roll back on failure. The same
    // caller value then funds the failure's hand-off instead of the delivery.
    return calculateGasFee(0,t3_wallet_receive_gas(d)) + t3_wallet_excess_fee(d.queryId,d.response)
        + max(delivered,failure) + 1;
}
// The value a dispatch of an attempt attaches, and what the dispatching transaction needs beyond its own gas:
// that value and two forwards (the message and its bounce). codeCells/codeBits: the wallet's code geometry with
// its wrapper; recordCells/recordBits: the record's. The wallet and the record compute it alike.
@inline_ref
fun t3_wallet_dispatch_value(terms: WalletTerms,bodyCells: int,bodyBits: int,codeCells: int,codeBits: int,recordCells: int,recordBits: int): (coins,coins) {
    val d = terms.details.load();
    // A failure returns at least this much to the wallet, which hands the attempt to its record.
    val failure = calculateGasFee(0,T3_WALLET_BOUNCE_GAS) + t3_record_handoff(bodyCells,bodyBits,d.queryId,d.response,recordCells,recordBits);
    if (terms.burn) {
        // Redeem callers additionally fund the hub's exact payout quote.
        val value = calculateGasFee(0,T3_WALLET_GAS) + failure + t3_wallet_excess_fee(d.queryId,d.response) + 1;
        return (value, value + 2 * calculateForwardFee(0,bodyBits,bodyCells));
    }
    val value = t3_wallet_receive_value(terms,t3_wallet_rent_for_size(codeCells,codeBits),failure);
    // Forward prices exclude the message root. The immutable code, the cold StateInit/data cells and the payload
    // graph cover every referenced cell. Counting shared or inlined cells twice only increases this quote.
    return (value, value + 2 * calculateForwardFee(0,codeBits + T3_WALLET_DATA_BITS + bodyBits,codeCells + T3_WALLET_DATA_CELLS + bodyCells));
}
fun t3_wallet_mint_value(queryId: uint64, response: address?, code: cell): coins {
    return calculateGasFee(0,T3_WALLET_RECEIVE_GAS) + t3_wallet_rent(code) + t3_wallet_excess_fee(queryId,response) + 1;
}
// Keeps the balance from before this message, at least rent, and returns what the message's value must add for
// that. A storage debt collected from the value leaves the balance below the value; the difference counts too, so
// a check of the value against the top-up checks what the balance holds. Every caller asserts that the value
// covers the returned top-up and its gas, so the reserve cannot fail and needs no bounce flag of its own.
fun t3_wallet_reserve(incoming: coins, rent: coins): coins {
    val original = contract.getOriginalBalance();
    val reserve = max(max(original - incoming,0),rent);
    reserveGramsOnBalance(reserve,RESERVE_MODE_EXACT_AMOUNT);
    return reserve + incoming - original;
}
@inline_ref
fun t3_wallet_excess(queryId: uint64, response: address?) {
    if (response != null) {
        createMessage({ bounce: BounceMode.NoBounce, dest: response!, value: 0, body: t3_wallet_excess_body(queryId) })
            .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
    }
}

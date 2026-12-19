tolk 1.5.0

import "@gen/op/tep";
import "@stdlib/gas-payments";
import "@stdlib/exotic-cells";
import "hub_record_types";
import "../shared/utils/rich_bounce";
import "../generated/op/t3";

// The recovery state of one leg of a T3 hub deposit or redemption: a pending credit (leg 4), or a failed mint
// (leg 3) or reserve payout (legs 0..2). The hub deploys it with the credit or with the first authenticated
// failure, and from then on it is the only memory of that leg: the hub keeps none. It asks the hub to execute or
// refund its credit (HubExecute) or to send its leg's next attempt (HubDispatch), and never holds tokens.
// Nothing the hub does for other deposits, redemptions or records reaches it.

// Keeps this record's rent (at most what this compute leaves of its balance, so keeping never fails) and returns
// what this message's value must add to the balance from before it for the whole rent (a storage debt collected
// from the value counts too).
fun t3_hub_record_keep(incoming: coins): coins {
    val (cells,bits) = t3_hub_record_geometry(contract.getCode()); val rent = t3_hub_record_rent(cells,bits);
    reserveGramsOnBalance(rent,RESERVE_MODE_AT_MOST);
    return max(rent + incoming - contract.getOriginalBalance(),0);
}
fun t3_hub_record_address(st: T3HubRecordState, slot: int, key: uint64, leg: int): address {
    return t3_hub_record_init(st.hub,slot,key,leg,contract.getCode()).calculateAddress();
}
// A request travels hops messages before it reaches the hub (1, or 3 for a pair from its first credit, 2 from its
// second): it funds those records' compute, the hub's, the compute that takes a refusal back and as many
// forwards of messages of at most bits and cells. What the hub needs beyond that (its rent, mint or payout values)
// it checks itself; a request it refuses for its value comes back.
fun t3_hub_record_request_value(hops: int, bits: int, cells: int): coins {
    return (hops + 1) * (calculateGasFee(0,T3_HUB_RECORD_GAS) + calculateForwardFee(0,bits + 256,cells + 2))
        + calculateGasFee(0,T3_HUB_GAS);
}
fun t3_hub_record_send(dest: address, body: cell, bounce: bool) {
    val mode = bounce ? SEND_MODE_CARRY_ALL_BALANCE : SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE;
    createMessage({ bounce: bounce ? BounceMode.RichBounce : BounceMode.NoBounce, dest, value: 0, body })
        .send(mode | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
fun t3_hub_record_excess(to: address, queryId: uint64, mode: int = SEND_MODE_CARRY_ALL_BALANCE) {
    createMessage({ bounce: BounceMode.NoBounce, dest: to, value: 0,
        body: beginCell().storeUint(OP_TEP74_EXCESSES,32).storeUint(queryId,64).endCell() })
        .send(mode | SEND_MODE_IGNORE_ERRORS);
}

fun onBouncedMessage(in: InMessageBounced) {
    if (!rich_bounce_is_canonical(in.bouncedBody)) { return; }
    val rich = RichBounceBody.fromSlice(in.bouncedBody);
    var (s,exotic) = rich.originalBody.beginParseSpecial();
    if (exotic || s.remainingBitsCount() < 32) { return; }
    val op = s.loadUint(32);
    var st = T3HubRecordState.fromCell(contract.getData());
    if (st.phase != T3_HUB_RECORD_SENT) { return; }

    var payer: address;
    var queryId: uint64;
    if (op == OP_T3_HUB_DISPATCH) {
        if (in.senderAddress != st.hub) { return; }
        s.skipBits(2 + 64 + 3 + 64 + 32);
        payer = s.loadAddress();
        queryId = T3HubLegTerms.fromCell(st.body!).queryId;
    } else if (op == OP_T3_HUB_EXECUTE) {
        if (in.senderAddress != st.hub) { return; }
        s.skipBits(2 + 64);
        val refund = s.loadBool(); val to = s.loadAddress(); val credit = T3ReserveCredit.fromCell(s.loadRef());
        val first = s.loadMaybeRef(); val partner = s.loadUint(64);
        if (first != null) {
            // The first record must reopen too. RETURN delivers the remainder to its owner.
            st.phase = T3_HUB_RECORD_OPEN; contract.setData(st.toCell());
            t3_hub_record_send(t3_hub_record_address(st,1 - st.slot,partner as uint64,T3_HUB_LEG_CREDIT),
                beginCell().storeUint(OP_T3_HUB_RECORD_RETURN,32).storeUint(st.key,64).endCell(),false);
            return;
        }
        // A refund may redirect the tokens. Its owner still paid for the step.
        payer = refund ? credit.owner : to; queryId = credit.queryId;
    } else if (op == OP_T3_HUB_RECORD_STAGE) {
        if (st.leg != T3_HUB_LEG_CREDIT) { return; }
        val own = T3HubCreditBody.fromCell(st.body!);
        if (in.senderAddress != t3_hub_record_address(st,1 - st.slot,own.partner,T3_HUB_LEG_CREDIT)) { return; }
        val credit = own.credit.load();
        payer = credit.owner; queryId = credit.queryId;
    } else { return; }
    st.phase = T3_HUB_RECORD_OPEN; contract.setData(st.toCell());
    // The bounce carries this payer's change. Reserve and earlier account funds stay in the record.
    t3_hub_record_excess(payer,queryId,SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE);
}

fun onInternalMessage(in: InMessage) {
    if (in.body.remainingBitsCount() < 32) { return; }
    var body = in.body; val op = body.loadUint(32);
    if (op == OP_TEP74_EXCESSES) { return; }
    var st = T3HubRecordState.fromCell(contract.getData());
    if (op == OP_T3_HUB_RECORD_OPEN) {
        // The hub opens a pending credit once: a second registration of the same deposit is refused, and its
        // bounce undoes the hub's count of it. That is the only refusal. The hub has counted the deposit and
        // funded this record by the record's own formula; were the value judged again here, at prices that may
        // have moved since, a refusal would leave the deposit counted with no record to execute or refund it.
        // The record keeps what it got, and each later step tops its rent up.
        val slot = body.loadUint(2); val key = body.loadUint(64); body.skipBits(33); val credit = body.loadRef() as Cell<T3ReserveCredit>; body.assertEnd();
        assert (in.senderAddress == st.hub && st.leg == T3_HUB_LEG_CREDIT && slot == st.slot && key == st.key) throw 1061;
        assert (st.phase == T3_HUB_RECORD_EMPTY) throw T3_HUB_RECORD_HELD;
        t3_hub_record_keep(in.valueCoins);
        st.phase = T3_HUB_RECORD_OPEN; st.body = T3HubCreditBody { credit, partner: 0 }.toCell(); contract.setData(st.toCell());
        val c = credit.load(); t3_hub_record_excess(c.owner,c.queryId); return;
    }
    assert (in.valueCoins >= calculateGasFee(0,T3_HUB_RECORD_GAS)) throw 1060;
    setGasLimit(T3_HUB_RECORD_GAS);
    if (op == OP_T3_HUB_RECORD_FAIL) {
        val attempt = body.loadUint(64); val sentAt = body.loadUint(32); val terms = body.loadRef() as Cell<T3HubLegTerms>; body.assertEnd();
        assert (in.senderAddress == st.hub && st.leg != T3_HUB_LEG_CREDIT) throw 1061;
        // EMPTY accepts the leg's first attempt, SENT exactly its current one. Anything else is repeated or
        // superseded evidence and changes nothing.
        if (st.phase == T3_HUB_RECORD_EMPTY ? attempt == 0
            : (st.phase == T3_HUB_RECORD_SENT && attempt == st.number && sentAt == st.sentAt && terms.hash() == st.body!.hash())) {
            st.phase = T3_HUB_RECORD_OPEN; st.number = attempt; st.sentAt = sentAt; st.body = terms;
        }
        t3_hub_record_keep(in.valueCoins); contract.setData(st.toCell());
        val t = terms.load(); t3_hub_record_excess(t.owner,t.queryId); return;
    }
    if (op == OP_T3_HUB_RECORD_RETURN) {
        // The hub refused the pair this credit was staged for: the partner returns it.
        val partner = body.loadUint(64); body.assertEnd();
        assert (st.leg == T3_HUB_LEG_CREDIT && st.phase == T3_HUB_RECORD_SENT) throw 1062;
        val own = T3HubCreditBody.fromCell(st.body!);
        assert (st.slot < 2 && partner == own.partner && in.senderAddress == t3_hub_record_address(st,1 - st.slot,own.partner,T3_HUB_LEG_CREDIT)) throw 1061;
        st.phase = T3_HUB_RECORD_OPEN; contract.setData(st.toCell());
        val c = own.credit.load(); t3_hub_record_excess(c.owner,c.queryId,SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE); return;
    }
    if (op == OP_T3_HUB_RECORD_STAGE) {
        // A pair's first credit, from its own record, joins this one (the second) and goes to the hub with it.
        val partner = body.loadUint(64); val excess = body.loadAddress(); val first = body.loadRef() as Cell<T3ReserveCredit>; body.assertEnd();
        assert (st.leg == T3_HUB_LEG_CREDIT && st.slot < 2
            && in.senderAddress == t3_hub_record_address(st,1 - st.slot,partner as uint64,T3_HUB_LEG_CREDIT)) throw 1061;
        assert (st.phase == T3_HUB_RECORD_OPEN) throw 1062;
        val own = T3HubCreditBody.fromCell(st.body!);
        assert (first.load().owner == own.credit.load().owner) throw 1064;
        val request = beginCell().storeUint(OP_T3_HUB_EXECUTE,32).storeUint(st.slot,2).storeUint(st.key,64).storeBool(false)
            .storeAddress(excess).storeRef(own.credit).storeMaybeRef(first).storeUint(partner,64).endCell();
        val (cells,bits,_) = request.calculateSizeStrict(65536);
        val topup = t3_hub_record_keep(in.valueCoins);
        assert (in.valueCoins >= topup + t3_hub_record_request_value(2,bits,cells)) throw 1060;
        st.phase = T3_HUB_RECORD_SENT; contract.setData(st.toCell()); t3_hub_record_send(st.hub,request,true); return;
    }
    assert (op == OP_T3_HUB_RECORD_RETRY || op == OP_T3_HUB_RECORD_ACCEPT || op == OP_T3_HUB_RECORD_REFUND
        || op == OP_T3_HUB_RECORD_PAIR) throw 1063;
    assert (st.phase == T3_HUB_RECORD_OPEN) throw 1062;
    var request: cell = createEmptyCell(); var dest = st.hub; var hops = 1;
    if (op == OP_T3_HUB_RECORD_RETRY) {
        // Anyone may send the next attempt with the recorded terms; only the leg's owner may change its recipient.
        val recipient = body.loadAddress(); body.assertEnd();
        assert (st.leg != T3_HUB_LEG_CREDIT && st.number < 18446744073709551615) throw 1063;
        var terms = T3HubLegTerms.fromCell(st.body!);
        assert (recipient.getWorkchain() == 0 && (recipient == terms.recipient || in.senderAddress == terms.owner)) throw 1064;
        terms.recipient = recipient; st.number += 1; st.sentAt = blockchain.now() as uint32; st.body = terms.toCell();
        request = beginCell().storeUint(OP_T3_HUB_DISPATCH,32).storeUint(st.slot,2).storeUint(st.key,64).storeUint(st.leg,3)
            .storeUint(st.number,64).storeUint(st.sentAt,32).storeAddress(in.senderAddress).storeRef(st.body!).endCell();
    } else {
        assert (st.leg == T3_HUB_LEG_CREDIT) throw 1063;
        var own = T3HubCreditBody.fromCell(st.body!); val credit = own.credit.load();
        if (op == OP_T3_HUB_RECORD_PAIR) {
            // The owner sends this credit to its pair partner, which goes to the hub with both or returns it.
            val partner = body.loadUint(64); body.assertEnd();
            assert (in.senderAddress == credit.owner && st.slot < 2) throw 1064;
            own.partner = partner as uint64; st.body = own.toCell(); dest = t3_hub_record_address(st,1 - st.slot,own.partner,T3_HUB_LEG_CREDIT); hops = 3;
            request = beginCell().storeUint(OP_T3_HUB_RECORD_STAGE,32).storeUint(st.key,64).storeAddress(in.senderAddress).storeRef(own.credit).endCell();
        } else {
            // Anyone may ask the hub to execute the credit's own intent; only its owner may refund it, to a recipient
            // of the owner's choice.
            val refund = op == OP_T3_HUB_RECORD_REFUND; var to = in.senderAddress;
            if (refund) { to = body.loadAddress(); assert (in.senderAddress == credit.owner) throw 1064; }
            body.assertEnd();
            request = beginCell().storeUint(OP_T3_HUB_EXECUTE,32).storeUint(st.slot,2).storeUint(st.key,64).storeBool(refund)
                .storeAddress(to).storeRef(own.credit).storeMaybeRef(null).storeUint(0,64).endCell();
        }
    }
    var (cells,bits,_) = request.calculateSizeStrict(65536);
    // A pair's request grows by the second credit on its way.
    if (hops == 3) { cells *= 2; bits *= 2; }
    val topup = t3_hub_record_keep(in.valueCoins);
    assert (in.valueCoins >= topup + t3_hub_record_request_value(hops,bits,cells)) throw 1060;
    st.phase = T3_HUB_RECORD_SENT; contract.setData(st.toCell()); t3_hub_record_send(dest,request,true);
}

get fun record_state(): (address,int,uint64,int,int,uint64,uint32,cell?) {
    val st = T3HubRecordState.fromCell(contract.getData());
    return (st.hub,st.slot,st.key,st.leg,st.phase,st.number,st.sentAt,st.body);
}
// What a step attaches for this record and its forwarding, before what the hub needs for the execution or
// dispatch (T3Hub's get_min_execute, get_min_refund or get_min_dispatch): the rent this record lacks, one day of
// its storage as margin, and the request's compute and forwards (pair: from the first credit).
get fun step_overhead(pair: bool): coins {
    val (cells,bits) = t3_hub_record_geometry(contract.getCode());
    return max(t3_hub_record_rent(cells,bits) - contract.getOriginalBalance(),0)
        + calculateStorageFee(0,86400,bits + T3_HUB_RECORD_DATA_BITS,cells + T3_HUB_RECORD_DATA_CELLS)
        + t3_hub_record_request_value(pair ? 3 : 1,2 * T3_HUB_RECORD_DATA_BITS,2 * T3_HUB_RECORD_DATA_CELLS);
}

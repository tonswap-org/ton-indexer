tolk 1.5.0

import "@stdlib/gas-payments";
import "@stdlib/exotic-cells";
import "wallet_types";
import "wallet_budget";
import "../shared/utils/rich_bounce";
import "../generated/op/t3";

// The recovery state of one failed outgoing transfer of a T3 wallet. The wallet deploys it with the first
// authenticated failure evidence (RecordFail); from then on it is the only memory of that transfer's attempts.
// It asks the wallet to dispatch an attempt (WalletDispatch) or to restore a failed burn (WalletRestore) and never
// holds tokens. Nothing the wallet does for other transfers reaches it.

fun t3_record_geometry(): (int,int) { return t3_wallet_code_size(contract.getCode()); }

// Each basechain gas table ends in freeze_due_limit:uint64 delete_due_limit:uint64 (config 21).
// After storage, a bounceable request can execute only if the uncovered debt fits the freeze limit.
fun t3_record_storage_allowance(rent: coins): coins {
    var limits = blockchain.configParam(21)!.beginParse();
    limits.skipBits(limits.remainingBitsCount() - 128);
    return rent + limits.loadUint(64);
}

fun t3_record_current_rent(): coins {
    val (cells,bits) = t3_record_geometry();
    return t3_record_rent(cells,bits);
}

// A request must fund this record's compute now and again on a refused request's return, the wallet's compute,
// the wallet's whole rent (the wallet keeps only what it lacks; the rest travels on) and what the wallet needs to
// act (for a dispatch exactly the wallet's own quote, priced with the wallet's geometry), and two forwards of the
// request (one for its rich bounce, metadata included). So the wallet does not refuse a request for its value, and
// a refused one returns enough for this record to take it back.
fun T3RecordState.requestValue(self,request: int,terms: WalletTerms,bodyCells: int,bodyBits: int): coins {
    var wallet = t3_wallet_rent_for_size(self.walletCells,self.walletBits);
    if (request == OP_T3_WALLET_DISPATCH) {
        val (cells,bits) = t3_record_geometry();
        val (_,required) = t3_wallet_dispatch_value(terms,bodyCells,bodyBits,self.walletCells,self.walletBits,cells,bits);
        wallet += required;
    } else {
        val d = terms.details.load(); wallet += t3_wallet_excess_fee(d.queryId,d.response) + 1;
    }
    return 2 * calculateGasFee(0,T3_RECORD_GAS) + calculateGasFee(0,T3_WALLET_GAS) + wallet
        + 2 * calculateForwardFee(0,bodyBits + 256,bodyCells + 2);
}

fun onBouncedMessage(in: InMessageBounced) {
    if (!rich_bounce_is_canonical(in.bouncedBody)) { return; }
    val rich = RichBounceBody.fromSlice(in.bouncedBody);
    var (s,exotic) = rich.originalBody.beginParseSpecial();
    if (exotic || s.remainingBitsCount() != 32 || s.remainingRefsCount() != 1) { return; }
    val op = s.loadUint(32);
    var st = T3RecordState.fromCell(contract.getData());
    // At most one request is unresolved: the one that left FAILED for the current phase. Its refusal means
    // that attempt (or that restore) never left the wallet.
    if (in.senderAddress != st.wallet || !((op == OP_T3_WALLET_DISPATCH && st.phase == T3_RECORD_SENT)
        || (op == OP_T3_WALLET_RESTORE && st.phase == T3_RECORD_CANCELLED))) { return; }
    if ((s.loadRef() as Cell<WalletAttempt>).load().attempt != st.number) { return; }
    st.phase = T3_RECORD_FAILED; contract.setData(st.toCell());
}

fun onInternalMessage(in: InMessage) {
    if (in.body.remainingBitsCount() < 32) { return; }
    var body = in.body; val op = body.loadUint(32);
    // Failure evidence, funded by the wallet, has its own smaller budget; a step the full one.
    val gas = op == OP_T3_RECORD_FAIL ? T3_RECORD_FAIL_GAS : T3_RECORD_GAS;
    assert (in.valueCoins >= calculateGasFee(0,gas)) throw 848;
    setGasLimit(gas);
    var st = T3RecordState.fromCell(contract.getData());
    if (op == OP_T3_RECORD_FAIL) {
        val attempt = body.loadRef() as Cell<WalletAttempt>; val walletCells = body.loadUint(16); val walletBits = body.loadUint(32);
        body.assertEnd();
        assert (in.senderAddress == st.wallet) throw 858;
        val a = attempt.load(); val terms = a.terms.hash();
        // EMPTY accepts the transfer's first attempt, SENT exactly its current one. Anything else is a repeated or
        // superseded piece of evidence and changes nothing.
        if (a.id == st.id && a.originLt == st.originLt && (st.phase == T3_RECORD_EMPTY ? a.attempt == 0
            : (st.phase == T3_RECORD_SENT && a.attempt == st.number && terms == st.terms))) {
            st.phase = T3_RECORD_FAILED; st.number = a.attempt; st.terms = terms as uint256;
            st.walletCells = walletCells as uint16; st.walletBits = walletBits as uint32;
        }
        val d = a.terms.load().details.load();
        reserveGramsOnBalance(t3_record_current_rent(),RESERVE_MODE_EXACT_AMOUNT);
        contract.setData(st.toCell()); t3_wallet_excess(d.queryId,d.response); return;
    }
    assert (op == OP_T3_RECORD_RETRY || op == OP_T3_RECORD_CANCEL) throw 845;
    val presented = body.loadRef() as Cell<WalletTerms>;
    assert (st.phase == T3_RECORD_FAILED && presented.hash() == st.terms) throw 850;
    var terms = presented.load(); var number = st.number as int; var request = OP_T3_WALLET_RESTORE;
    if (op == OP_T3_RECORD_RETRY) {
        val recipient = body.loadAddress(); body.assertEnd();
        assert (number < 18446744073709551615 && recipient.getWorkchain() == 0) throw 852;
        assert (recipient == terms.recipient || (!terms.burn && in.senderAddress == terms.owner)) throw 853;
        terms.recipient = recipient; number += 1; request = OP_T3_WALLET_DISPATCH; st.phase = T3_RECORD_SENT;
    } else {
        body.assertEnd();
        assert (terms.burn && in.senderAddress == terms.owner) throw 854;
        st.phase = T3_RECORD_CANCELLED;
    }
    val next: WalletAttempt = { id: st.id,originLt: st.originLt,attempt: number as uint64,sentAt: blockchain.now() as uint32,terms: terms.toCell() };
    val message = t3_record_request(request,next.toCell());
    val (bodyCells,bodyBits,_) = message.calculateSizeStrict(65536);
    val rent = t3_record_current_rent();
    // Original balance reflects storage already collected. DUEPAYMENT is still unpaid.
    val reserve = rent + contract.getStorageDuePayment();
    val topup = max(reserve + in.valueCoins - contract.getOriginalBalance(),0);
    val operation = st.requestValue(request,terms,bodyCells,bodyBits);
    assert (in.valueCoins >= topup + operation) throw 848;
    reserveGramsOnBalance(reserve,RESERVE_MODE_EXACT_AMOUNT);
    // Refund only the unused storage allowance. Extra burn/redemption funding travels to the wallet.
    val refund = min(in.valueCoins - operation,t3_record_storage_allowance(rent)) - topup;
    if (refund > 0) {
        val excess = createMessage({ bounce: BounceMode.NoBounce,dest: in.senderAddress,value: refund,body: t3_wallet_excess_body(0) });
        if (refund > excess.estimateFeeWithoutSending(SEND_MODE_REGULAR)) {
            excess.send(SEND_MODE_REGULAR | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        }
    }
    st.number = next.attempt; st.terms = next.terms.hash() as uint256; contract.setData(st.toCell());
    createMessage({ bounce: BounceMode.RichBounce,dest: st.wallet,value: 0,body: message })
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}

get fun record_state(): (address,uint64,int,uint64,uint64,uint256) {
    val st = T3RecordState.fromCell(contract.getData());
    return (st.wallet,st.id,st.phase,st.number,st.originLt,st.terms);
}
// Storage runs before credit for a bounceable request. Quote even an empty prebalance and the
// largest remaining debt that still lets this account execute; settle against its actual balance.
get fun step_value(terms: Cell<WalletTerms>,cancel: bool): coins {
    val st = T3RecordState.fromCell(contract.getData());
    val request = cancel ? OP_T3_WALLET_RESTORE : OP_T3_WALLET_DISPATCH;
    val next: WalletAttempt = { id: st.id,originLt: st.originLt,attempt: (cancel ? st.number : st.number + 1) as uint64,sentAt: blockchain.now() as uint32,terms };
    val (bodyCells,bodyBits,_) = t3_record_request(request,next.toCell()).calculateSizeStrict(65536);
    return t3_record_storage_allowance(t3_record_current_rent())
        + st.requestValue(request,terms.load(),bodyCells,bodyBits);
}

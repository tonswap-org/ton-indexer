tolk 1.5.0

import "@gen/op/tep";
import "../shared/jetton/protected_credit";
import "@gen/op/jetton";

import "@stdlib/exotic-cells";
import "@stdlib/gas-payments";
import "wallet_types";
import "wallet_budget";
import "recovery_types";
import "../shared/utils/rich_bounce";
import "../shared/jetton/tep74_codec";
import "../generated/op/t3";

// Exact geometry of this wallet's compiled code, including the code wrapper.
import "@gen/t3_wallet_geometry";
// The transfer records' code, compiled first and embedded by the build, with its geometry.
import "@gen/t3_wallet_record";
fun t3_wallet_destination(attempt: Cell<WalletAttempt>, cfg: WalletConfig): address {
    val terms = attempt.load().terms.load();
    return terms.burn ? cfg.master : t3_wallet_init(terms.recipient,cfg.master,cfg.proofCodeHash,contract.getCode()).calculateAddress();
}
@inline_ref
fun t3_wallet_dispatch_plan(attempt: Cell<WalletAttempt>,cfg: WalletConfig): (OutMessage, coins) {
    val terms = attempt.load().terms.load();
    val body = t3_wallet_attempt_body(attempt);
    val (bodyCells,bodyBits,_) = body.calculateSizeStrict(65536);
    val (value,required) = t3_wallet_dispatch_value(terms,bodyCells,bodyBits,T3_SELF_CODE_CELLS,T3_SELF_CODE_BITS,T3_RECORD_CODE_CELLS,T3_RECORD_CODE_BITS);
    if (terms.burn) { return (createMessage({ bounce: BounceMode.RichBounce,dest: cfg.master,value,body }), required); }
    val dest = t3_wallet_init(terms.recipient,cfg.master,cfg.proofCodeHash,contract.getCode());
    return (createMessage({ bounce: BounceMode.RichBounce,dest,value,body }), required);
}
// topup: what this message's value added to the wallet's own rent reserve, which the caller has made.
@inline_ref
fun t3_wallet_send(attempt: Cell<WalletAttempt>,cfg: WalletConfig,incoming: coins,gasBudget: int,topup: coins) {
    val (message,required) = t3_wallet_dispatch_plan(attempt,cfg);
    assert (incoming >= topup + calculateGasFee(0,gasBudget) + required) throw 848;
    message.send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
@inline_ref
fun t3_wallet_recovery_funding(incoming: coins,queryId: uint64,response: address?,gasBudget: int) {
    val topup = t3_wallet_reserve(incoming,t3_wallet_rent_for_size(T3_SELF_CODE_CELLS,T3_SELF_CODE_BITS));
    assert (incoming >= topup + calculateGasFee(0,gasBudget) + t3_wallet_excess_fee(queryId,response) + 1) throw 848;
}
fun t3_wallet_fail_message(attempt: Cell<WalletAttempt>): OutMessage {
    // The record of the transfer id started at originLt: the only account that may ask this wallet to dispatch
    // or restore that transfer.
    val a = attempt.load();
    return createMessage({ bounce: BounceMode.NoBounce,dest: t3_record_init(contract.getAddress(),a.id,a.originLt,t3_wallet_record_code()),value: 0,
        body: beginCell().storeUint(OP_T3_RECORD_FAIL,32).storeRef(attempt).storeUint(T3_SELF_CODE_CELLS,16).storeUint(T3_SELF_CODE_BITS,32).endCell() });
}
// Authenticated failure evidence of an attempt goes to the transfer's record, deployed on first use, which
// accepts it at most once. Only the evidence's own value pays for that (the hand-off carries what remains of
// it): the wallet keeps its balance and its state. Evidence older than T3_EVIDENCE_SECONDS is refused, so it
// cannot outlive the record that remembers it.
@inline_ref
fun t3_wallet_fail(attempt: Cell<WalletAttempt>,incoming: coins,gasBudget: int) {
    val a = attempt.load(); val d = a.terms.load().details.load();
    assert (blockchain.now() <= a.sentAt + T3_EVIDENCE_SECONDS) throw 857;
    val message = t3_wallet_fail_message(attempt);
    assert (incoming >= calculateGasFee(0,gasBudget) + message.estimateFeeWithoutSending(SEND_MODE_REGULAR)
        + t3_record_value(T3_RECORD_CODE_CELLS,T3_RECORD_CODE_BITS,d.queryId,d.response)) throw 848;
    message.send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
fun t3_wallet_auth_failure(sender: address,cfg: WalletConfig,proofConfig: Cell<ProofConfig>,proofCode: cell,attempt: Cell<WalletAttempt>) {
    val p = proofConfig.load(); val credit = p.credit.load();
    var ids = credit.identities.beginParse();
    assert (ids.loadAddress() == contract.getAddress() && ids.loadAddress() == cfg.master && ids.loadAddress() == cfg.master) throw 851;
    ids.assertEnd();
    val a = attempt.load(); val terms = a.terms.load(); val d = terms.details.load();
    val dest = t3_wallet_destination(attempt,cfg);
    var wallets = credit.wallets.beginParse();
    assert (wallets.loadAddress() == dest && wallets.loadAddress() == dest && wallets.loadUint(64) == d.queryId
        && wallets.loadCoins() == terms.amount) throw 851;
    wallets.assertEnd();
    assert (credit.codeHash == (terms.burn ? (0 as uint256) : contract.getCode().hash())
        && credit.requestHash == t3_wallet_attempt_body(attempt).hash()) throw 851;
    val targets = p.targets.load();
    assert (targets.source.hash() == targets.target.hash() && targets.source.load().lt > a.originLt) throw 851;
    assert (proofCode.hash() == cfg.proofCodeHash && sender == t3_proof_address(proofConfig,proofCode)) throw 851;
}
fun onBouncedMessage(in: InMessageBounced) {
    if (!rich_bounce_is_canonical(in.bouncedBody)) { return; }
    val rich = RichBounceBody.fromSlice(in.bouncedBody);
    var (s,exotic) = rich.originalBody.beginParseSpecial();
    if (exotic || s.remainingBitsCount() != 32 || s.remainingRefsCount() != 1) { return; }
    val op = s.loadUint(32);
    if (op != OP_T3_WALLET_DELIVERY && op != OP_T3_WALLET_BURN) { return; }
    val attempt = s.loadRef() as Cell<WalletAttempt>; s.assertEnd();
    val terms = attempt.load().terms.load();
    val cfg = T3WalletState.fromCell(contract.getData()).config.load();
    assert (terms.owner == cfg.owner && in.senderAddress == t3_wallet_destination(attempt,cfg)
        && (op == OP_T3_WALLET_BURN) == terms.burn) throw 846;
    assert (in.valueCoins >= calculateGasFee(0,T3_WALLET_BOUNCE_GAS)) throw 848;
    setGasLimit(T3_WALLET_BOUNCE_GAS);
    t3_wallet_fail(attempt,in.valueCoins,T3_WALLET_BOUNCE_GAS);
}
fun onInternalMessage(in: InMessage) {
    if (in.body.remainingBitsCount() < 32) { return; }
    var body = in.body; val op = body.loadUint(32);
    if (op == OP_TEP74_EXCESSES) { return; }
    val gasBudget = (op == OP_TEP74_TRANSFER || op == OP_TEP74_BURN) ? T3_WALLET_SEND_GAS
        : (op == OP_T3_WALLET_MINT || op == OP_T3_WALLET_DELIVERY) ? T3_WALLET_RECEIVE_GAS : T3_WALLET_GAS;
    assert (in.valueCoins >= calculateGasFee(0,gasBudget)) throw 848;
    setGasLimit(T3_WALLET_GAS);
    var st = T3WalletState.fromCell(contract.getData()); val cfg = st.config.load();
    if (op == OP_T3_WALLET_MINT) {
        val queryId = body.loadUint(64); val amount = body.loadCoins();
        body.loadRef(); val response = body.loadAddressOpt(); body.assertEnd();
        assert (in.senderAddress == cfg.master && amount > 0) throw 847;
        st.balance += amount; t3_wallet_recovery_funding(in.valueCoins,queryId,response,T3_WALLET_RECEIVE_GAS); contract.setData(st.toCell()); t3_wallet_excess(queryId,response); return;
    }
    if (op == OP_T3_WALLET_DELIVERY) {
        val a = (body.loadRef() as Cell<WalletAttempt>).load(); body.assertEnd(); val terms = a.terms.load();
        assert (!terms.burn && terms.recipient == cfg.owner && terms.amount > 0 && in.senderAddress ==
            t3_wallet_init(terms.owner,cfg.master,cfg.proofCodeHash,contract.getCode()).calculateAddress()) throw 847;
        val d = terms.details.load();
        st.balance += terms.amount;
        if (terms.owner != cfg.owner && d.forwardValue > 0 && jetton_protected_payload(d.forwardPayload)) {
            st.protectedCredits += terms.amount;
        }
        val topup = t3_wallet_reserve(in.valueCoins,t3_wallet_rent_for_size(T3_SELF_CODE_CELLS,T3_SELF_CODE_BITS));
        val receiveGas = t3_wallet_receive_gas(d); setGasLimit(receiveGas);
        var needed = calculateGasFee(0,receiveGas) + topup + t3_wallet_excess_fee(d.queryId,d.response) + 1;
        if (d.forwardValue > 0) {
            val notification = createMessage({ bounce: BounceMode.NoBounce,dest: cfg.owner,value: d.forwardValue,body: t3_wallet_notification(terms) });
            needed += d.forwardValue + notification.estimateFeeWithoutSending(SEND_MODE_PAY_FEES_SEPARATELY);
            notification.send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        }
        assert (in.valueCoins >= needed) throw 848;
        contract.setData(st.toCell()); t3_wallet_excess(d.queryId,d.response); return;
    }
    if (op == OP_TEP74_TRANSFER || op == OP_TEP74_BURN) {
        assert (in.senderAddress == cfg.owner) throw 849;
        val queryId = body.loadUint(64); val amount = body.loadCoins();
        val burn = op == OP_TEP74_BURN;
        val recipient = burn ? cfg.owner : body.loadAddress();
        val response = body.loadAddressOpt(); val customPayload = body.loadMaybeRef();
        val forwardValue = burn ? (0 as coins) : body.loadCoins();
        var forwardPayload = beginCell().storeBool(false).endCell();
        if (burn) { body.assertEnd(); }
        else {
            forwardPayload = body.toCell();
            if (body.loadBool()) { body.loadRef(); body.assertEnd(); }
        }
        assert (recipient.getWorkchain() == 0 && amount > 0 && amount <= st.balance && st.nextId < 18446744073709551616) throw 849;
        if (customPayload != null && jetton_exact_tag(customPayload!,OP_JETTON_SNAPSHOT_REQUEST)) {
            assert (!burn && recipient == cfg.owner && forwardValue > 0
                && forwardPayload.beginParse().remainingBitsCount() == 1 && forwardPayload.beginParse().remainingRefsCount() == 0
                && forwardPayload.beginParse().preloadUint(1) == 0) throw 849;
            forwardPayload = beginCell().storeBool(true).storeRef(JettonSnapshotCredit { protectedCredits: st.protectedCredits,acceptedTransfers:st.acceptedTransfers }.toCell()).endCell();
        }
        val details: WalletDetails = { queryId,response,forwardValue,forwardPayload,customPayload };
        val commandGas = t3_wallet_command_gas(details);
        assert (in.valueCoins >= calculateGasFee(0,commandGas)) throw 848; setGasLimit(commandGas);
        val terms: WalletTerms = { owner: cfg.owner,recipient,burn,amount,details: details.toCell() };
        val a: WalletAttempt = { id: st.nextId as uint64,originLt: blockchain.logicalTime() as uint64,attempt: 0,sentAt: blockchain.now() as uint32,terms: terms.toCell() };
        st.nextId += 1; st.balance -= amount;
        if (!burn && recipient != cfg.owner) { st.acceptedTransfers += amount; }
        val topup = t3_wallet_reserve(in.valueCoins,t3_wallet_rent_for_size(T3_SELF_CODE_CELLS,T3_SELF_CODE_BITS));
        contract.setData(st.toCell()); t3_wallet_send(a.toCell(),cfg,in.valueCoins,commandGas,topup); return;
    }
    if (op == OP_T3_FAILURE_CERTIFICATE) {
        val proofConfig = body.loadRef() as Cell<ProofConfig>; val attempt = body.loadRef() as Cell<WalletAttempt>;
        val proofCode = body.loadRef(); body.loadAddress(); body.assertEnd();
        t3_wallet_auth_failure(in.senderAddress,cfg,proofConfig,proofCode,attempt);
        t3_wallet_fail(attempt,in.valueCoins,T3_WALLET_GAS); return;
    }
    assert (op == OP_T3_WALLET_DISPATCH || op == OP_T3_WALLET_RESTORE) throw 845;
    val attempt = body.loadRef() as Cell<WalletAttempt>; body.assertEnd(); val a = attempt.load();
    assert (in.senderAddress == t3_record_init(contract.getAddress(),a.id,a.originLt,t3_wallet_record_code()).calculateAddress()) throw 856;
    // The record dispatches only a failed attempt's successor and restores only a failed burn, at most once each.
    // Its request also renews this wallet's rent, so a wallet kept alive by retries alone never meets one in debt.
    val topup = t3_wallet_reserve(in.valueCoins,t3_wallet_rent_for_size(T3_SELF_CODE_CELLS,T3_SELF_CODE_BITS));
    if (op == OP_T3_WALLET_DISPATCH) { t3_wallet_send(attempt,cfg,in.valueCoins,T3_WALLET_GAS,topup); return; }
    val terms = a.terms.load(); val d = terms.details.load();
    assert (in.valueCoins >= topup + calculateGasFee(0,T3_WALLET_GAS) + t3_wallet_excess_fee(d.queryId,d.response) + 1) throw 848;
    st.balance += terms.amount; contract.setData(st.toCell()); t3_wallet_excess(d.queryId,d.response);
}
get fun get_wallet_data(): (coins,address,address,cell) {
    val st = T3WalletState.fromCell(contract.getData()); val cfg = st.config.load();
    return (st.balance,cfg.owner,cfg.master,contract.getCode());
}
get fun next_id(): uint65 { return T3WalletState.fromCell(contract.getData()).nextId; }
get fun record_address(id: uint64,originLt: uint64): address {
    return t3_record_init(contract.getAddress(),id,originLt,t3_wallet_record_code()).calculateAddress();
}
// The value a failure certificate of this attempt brings to this wallet.
get fun failure_value(attempt: Cell<WalletAttempt>): coins {
    val d = attempt.load().terms.load().details.load();
    return calculateGasFee(0,T3_WALLET_GAS) + t3_wallet_fail_message(attempt).estimateFeeWithoutSending(SEND_MODE_REGULAR)
        + t3_record_value(T3_RECORD_CODE_CELLS,T3_RECORD_CODE_BITS,d.queryId,d.response);
}
get fun accepted_transfers(): uint256 { return T3WalletState.fromCell(contract.getData()).acceptedTransfers; }
get fun protected_credits(): uint256 { return T3WalletState.fromCell(contract.getData()).protectedCredits; }
get fun outgoing_value(attempt: Cell<WalletAttempt>): coins {
    val st = T3WalletState.fromCell(contract.getData()); val cfg = st.config.load();
    var a = attempt.load(); var terms = a.terms.load(); var d = terms.details.load();
    // A new snapshot command becomes a larger authenticated payload before dispatch.
    if (d.customPayload != null && jetton_exact_tag(d.customPayload!,OP_JETTON_SNAPSHOT_REQUEST)) {
        assert (!terms.burn && terms.recipient == cfg.owner && d.forwardValue > 0) throw 849;
        d.forwardPayload = beginCell().storeBool(true).storeRef(JettonSnapshotCredit { protectedCredits: st.protectedCredits,acceptedTransfers:st.acceptedTransfers }.toCell()).endCell();
        terms.details = d.toCell(); a.terms = terms.toCell();
    }
    val (_, required) = t3_wallet_dispatch_plan(a.toCell(),cfg);
    return t3_wallet_rent_for_size(T3_SELF_CODE_CELLS,T3_SELF_CODE_BITS) + calculateGasFee(0,t3_wallet_command_gas(d)) + required;
}
get fun mint_value(queryId: uint64,response: address?): coins {
    val cfg = T3WalletState.fromCell(contract.getData()).config.load();
    return t3_wallet_mint_value(queryId,response,contract.getCode());
}

tolk 1.5.0

// One debt of a jetton holder: a payout the holder could not make, kept in an account of its own.
// The holder opens the account, and anyone can request payment to the recorded owner. Only that owner
// can redirect it. An accepted holder dispatch consumes the entitlement. A refused OwedPay reopens it.
// The holder's journal also authenticates the latest issue or dispatch across message loss and deletion.
// No getter: the code is stored once per debt and every cell of it is rent. Clients read OwedAccount from the
// account's data.
import "@stdlib/gas-payments"
import "@stdlib/exotic-cells"
import "@gen/op/jetton"
import "owed_types"
import "../utils/error_codes"
import "../utils/rich_bounce"

// The holder's refusal of the request this account sent, while it is CLAIMED: nothing was paid. A bounce is
// this account's own request when it comes from the holder and carries the OwedPay of this id (the first 256
// bits of the body come back; only one request is in flight, as a claim needs the debt OPEN). The account keeps
// its rent from before the claim and any top-up made since; the claimer gets back the rest of what returned.
fun onBouncedMessage(in: InMessageBounced) {
    var st = OwedAccount.fromCell(contract.getData());
    var b = in.bouncedBody;
    if (in.senderAddress != st.holder) { return; }
    if (rich_bounce_is_canonical(b)) {
        // The only rich-bounce request this account sends is its snapshot request.
        val original = RichBounceBody.fromSlice(b).originalBody;
        val msg = OwedFund.fromCell(original);
        var tail = msg.tail;
        assert (msg.kind == 1 && tail.loadUint(64) == st.id) throw ERR_OWED_ACCOUNT;
        tail.skipBits(64); val sponsor = tail.loadAddress(); tail.assertEnd();
        owed_repair_return(sponsor, in.valueCoins);
        return;
    }
    if (st.phase != OWED_CLAIMED || b.remainingBitsCount() < 128
        || b.loadUint(32) != 0xffffffff || b.loadUint(32) != OP_OWED_PAY || b.loadUint(64) != st.id) { return; }
    val claimer = st.claimer!; val kept = st.kept;
    st.repair = null; st.phase = OWED_OPEN; st.claimer = null; st.kept = 0; contract.setData(st.toCell());
    reserveGramsOnBalance(max(contract.getOriginalBalance() - in.valueCoins, 0) + kept, RESERVE_MODE_AT_MOST);
    createMessage({ bounce: BounceMode.NoBounce, dest: claimer, value: 0, body: OwedReturned { id: st.id } })
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}

// Each helper keeps its own unused GRAM. A final issuance also preserves the debt's rent.
fun owed_repair_return(to: address, value: coins, rent: coins = 0) {
    reserveGramsOnBalance(max(contract.getOriginalBalance() - value, rent), RESERVE_MODE_EXACT_AMOUNT);
    createMessage({ bounce: BounceMode.NoBounce, dest: to, value: 0 })
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}

// Once a snapshot has arrived, other creditors can neither stale it nor reset the progress.
fun owed_repair(mutate st: OwedAccount, sender: address, value: coins, body: slice) {
    val msg = OwedFund.fromSlice(body);
    var b = msg.tail;
    if (msg.kind == 2) {
        assert (sender == st.holder) throw ERR_OWED_ACCOUNT;
        val nonce = b.loadUint(64); val head = b.loadUint(256) as uint256; val payer = b.loadAddress(); b.assertEnd();
        if (st.repair != null) {
            var pending = st.repair!.load();
            if (pending.nonce == nonce && pending.head == 0) {
                pending.head = head; st.repair = pending.toCell();
            }
        }
        // Each round trip owns its value, even if an earlier reply already advanced the account.
        owed_repair_return(payer, value);
        return;
    }
    assert (st.phase == OWED_EMPTY || st.phase == OWED_CLAIMED) throw ERR_JETTON_NOTHING_OWED;
    if (msg.kind == 0) {
        b.assertEnd();
        assert (value >= calculateGasFee(BASECHAIN, 100000) + 3 * calculateForwardFee(BASECHAIN, 640, 0)) throw ERR_JETTON_VALUE;
        val repair = st.repair == null ? OwedRepair { nonce: blockchain.logicalTime() as uint64, head: 0 } : st.repair!.load();
        assert (repair.head == 0) throw ERR_OWED_ACCOUNT;
        st.repair = repair.toCell();
        reserveGramsOnBalance(max(contract.getOriginalBalance() - value, 0), RESERVE_MODE_EXACT_AMOUNT);
        createMessage({ bounce: BounceMode.RichBounce, dest: st.holder, value: 0,
            body: beginCell().storeUint(OP_OWED_FUND, 32).storeUint(1, 2).storeUint(st.id, 64).storeUint(repair.nonce, 64).storeAddress(sender) })
            .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        return;
    }
    assert (st.repair != null) throw ERR_OWED_ACCOUNT;
    var repair = st.repair!.load();
    assert (b.loadUint(64) == repair.nonce) throw ERR_OWED_ACCOUNT;
    assert (msg.kind == 3 && repair.head != 0) throw ERR_OWED_ACCOUNT;
    assert (value >= calculateGasFee(BASECHAIN, OWED_REPAIR_GAS)) throw ERR_JETTON_VALUE;
    var batch = b.loadRef(); b.assertEnd();
    repeat (OWED_REPAIR_BATCH) {
        val node = OwedJournalBatch.fromCell(batch);
        assert ((node.entry as cell).hash() == repair.head) throw ERR_OWED_ACCOUNT;
        val entry = node.entry.load();
        if (entry.id == st.id) {
            assert (node.next == null) throw ERR_OWED_ACCOUNT;
            var rent: coins = 0;
            if (entry.debt != null) {
                val (dc, db, _) = entry.debt!.load().payload.calculateSizeStrict(255);
                val (cc, cb, _) = contract.getCode().calculateSizeStrict(256);
                rent = owed_storage_rent(cb + OWED_ACCOUNT_DATA_BITS + OWED_DEBT_BITS + db, cc + dc + 3);
                assert (value >= calculateGasFee(BASECHAIN, OWED_REPAIR_GAS + OWED_CELL_GAS * dc) + rent) throw ERR_JETTON_VALUE;
            }
            st.phase = entry.debt == null ? OWED_PAID : OWED_OPEN;
            st.debt = entry.debt; st.claimer = null; st.kept = 0; st.repair = null;
            owed_repair_return(sender, value, rent);
            return;
        }
        repair.head = entry.prev;
        if (node.next == null) {
            st.repair = repair.toCell();
            owed_repair_return(sender, value);
            return;
        }
        batch = node.next!;
    }
    throw ERR_OWED_ACCOUNT;
}

fun onInternalMessage(in: InMessage) {
    // Anyone may top up the account's rent with a plain transfer, with or without a text comment (op 0).
    if (in.body.remainingBitsCount() < 32) { return; }
    val op = in.body.preloadUint(32);
    if (op == 0) { return; }
    var st = OwedAccount.fromCell(contract.getData());
    if (op == OP_OWED_FUND) {
        owed_repair(mutate st, in.senderAddress, in.valueCoins, in.body);
        contract.setData(st.toCell());
        return;
    }
    if (op == OP_OWED_OPEN) {
        val msg = OwedOpen.fromSlice(in.body);
        assert (in.senderAddress == st.holder && msg.id == st.id && st.phase == OWED_EMPTY) throw ERR_OWED_ACCOUNT;
        st.repair = null; st.phase = OWED_OPEN; st.debt = msg.debt; contract.setData(st.toCell());
        return;
    }
    if (op == OP_OWED_PAID) {
        // Only the holder's acceptance of this account's own request, which is in flight while it is CLAIMED.
        val msg = OwedPaid.fromSlice(in.body);
        assert (in.senderAddress == st.holder && msg.id == st.id && st.phase == OWED_CLAIMED) throw ERR_OWED_ACCOUNT;
        st.repair = null; st.phase = OWED_PAID; st.debt = null; st.claimer = null; st.kept = 0; contract.setData(st.toCell());
        return;
    }
    assert (op == OP_OWED_CLAIM || op == OP_OWED_CLAIM_TO) throw ERR_OWED_ACCOUNT;
    assert (st.phase == OWED_OPEN) throw ERR_JETTON_NOTHING_OWED;
    val (cells, bits, _) = (st.debt! as cell).calculateSizeStrict(256);
    assert (in.valueCoins >= owed_claim_floor(bits, cells)) throw ERR_JETTON_VALUE;
    var excessTo: address; var debt = st.debt!;
    if (op == OP_OWED_CLAIM) {
        excessTo = OwedClaim.fromSlice(in.body).excessTo;
    } else {
        // Only the recorded owner redirects its own payout; the request names the payee as the owner, and the
        // stored debt keeps the recorded owner, so a refusal reopens it unchanged.
        val claim = OwedClaimTo.fromSlice(in.body);
        var d = debt.load();
        assert (in.senderAddress == d.owner) throw ERR_OWED_ACCOUNT;
        d.owner = claim.payee; debt = d.toCell(); excessTo = claim.excessTo;
    }
    st.phase = OWED_CLAIMED; st.claimer = excessTo; st.kept = contract.getOriginalBalance() - in.valueCoins;
    contract.setData(st.toCell());
    // Everything travels, this account's rent included: the holder returns what its payout does not use
    // to excessTo. A refusal brings the value back, the rent stays and the debt reopens.
    createMessage({ bounce: BounceMode.Only256BitsOfBody, dest: st.holder, value: 0, body: OwedPay { id: st.id, excessTo, debt } })
        .send(SEND_MODE_CARRY_ALL_BALANCE);
}

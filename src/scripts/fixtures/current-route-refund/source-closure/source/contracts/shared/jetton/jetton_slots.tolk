tolk 1.5.0

// Shared wallet discovery, authenticated credits and owed debts, one account per debt (owed_account.tolk).
import "@gen/op/tep";
import "@stdlib/gas-payments"
import "@stdlib/exotic-cells"
import "tep74_codec"
import "jetton_quotes"
import "owed_types"
import "protected_credit"
import "@gen/owed_account_code"
import "tep89_codec"
import "../utils/rich_bounce"
import "../utils/error_codes"
import "@gen/op/jetton"
import "@gen/op/restricted_owed_claim_receipt"

const JETTON_MAX_COINS = (1 << 120) - 1

struct (0x44534357) DiscoverWallets { queryId: uint64 }
// The forward payload of every payout of a debt: the marker and, as its one reference, the forward payload
// the failed payout carried (an empty cell when it had none).
struct (0x4a434c52) OwedClaimReceipt { original: cell }
// Log of a debt opened: its account is owed_account_init(holder, id); reason 255 is never written.
struct (0x4a4f5743) OwedCredited { id: uint64; slot: uint8; owner: address; amount: coins; queryId: uint64; reason: uint8 }
struct JettonSlot {
    master: address
    wallet: address?
    walletGas: uint32
    walletGram: coins      // a floor in GRAM for wallets that do not price themselves in gas (0 = none)
    optional: bool
    budget: Cell<JettonWalletBudget>
}

struct JettonLedger {
    slots: map<uint8, JettonSlot>
    owed: map<uint8, coins>   // per slot, the debts opened and not yet paid
    debts: uint64             // id of the next debt account
    journal: uint256 = 0      // latest issuance or accepted dispatch, zero before the first debt
}

struct JettonTake {
    idx: uint8
    wallet: address
}

struct JettonCredit {
    slot: uint8
    queryId: uint64
    amount: coins
    from: address
    payloadOk: bool
    claimReceipt: bool
    payload: slice
}

struct JettonTransfer {
    queryId: uint64
    amount: coins
    destination: address
    excessTo: address
    forwardGram: coins
    forwardPayload: cell?
}

struct JettonBounce {
    kind: uint8           // 0 NONE, 1 TRANSFER, 2 BURN
    slot: uint8
    queryId: uint64
    amount: coins
    destination: address?
    excessTo: address?
    claimReceipt: bool
    payloadTag: uint32
    forwardGram: coins
    payload: cell?
    exitCode: int32
    bouncedByPhase: uint8
    originalLt: uint64
}

struct JettonRefund {
    forwardGram: coins
    payload: cell?
    payloadBits: uint16
    payloadCells: uint8
    plain: bool           // allow a refund without forward GRAM and payload when the full one is not affordable
    keep: coins           // GRAM that stays in the holder (tips)
    spent: coins          // GRAM the holder commits to optional +2 sends in this transaction
    bounceGas: uint32
    tailGas: uint32       // gas still to be used after the plan is computed
    owe: bool             // allow owing the refund when no refund is affordable
}

struct JettonRefundPlan {
    result: uint8         // 0 NOTHING, 1 REFUND, 2 REFUND_PLAIN, 3 OWED
    dst: address?
}

// ---- value quotes (run-time priced) ----

// What the holder needs from an OwedPay to pay this debt: its own compute and the payout leg, whose forward
// payload is the claim receipt around the debt's payload.
fun JettonLedger.owedPayValue(self, debt: OwedDebt, bounceGas: int, keep: coins): coins {
    val (cells, bits, _) = debt.payload.calculateSizeStrict(255);
    return calculateGasFee(BASECHAIN, JETTON_OWED_PAY_GAS) + keep + owed_paid_value()
        + self.legValue(debt.slot, max(jetton_notify_value(), debt.forward), bits + 32, cells + 1, bounceGas);
}

// What a claim sent to the debt's account must bring: the holder's need and the account's own floor (the
// account forwards its rent as well, which only adds to it).
fun JettonLedger.owedClaimValue(self, debt: cell, bounceGas: int, keep: coins): coins {
    val (cells, bits, _) = debt.calculateSizeStrict(256);
    return self.owedPayValue((debt as Cell<OwedDebt>).load(), bounceGas, keep) + owed_claim_floor(bits, cells);
}

// What a claim of any debt in `slot` brings at most when its forward is one notification and its payload at most
// one full cell: for a holder that drives claims of its own debts without reading them.
fun JettonLedger.owedClaimValueMax(self, slot: uint8, bounceGas: int): coins {
    return calculateGasFee(BASECHAIN, JETTON_OWED_PAY_GAS) + owed_paid_value() + self.legValue(slot, jetton_notify_value(), 1023 + 32, 2, bounceGas)
        + owed_claim_floor(OWED_DEBT_BITS + 1023, 2);
}

// prefixGas bounds work before refundPlan reads the counter; tailGas is additional.
fun JettonLedger.refundFloor(self, slot: uint8, r: JettonRefund, prefixGas: int): coins {
    return r.keep + r.spent + calculateGasFee(BASECHAIN, prefixGas + r.tailGas)
        + self.legValue(slot, r.forwardGram, r.payloadBits, r.payloadCells, r.bounceGas);
}

// ---- slots ----

// returns (slot index or -1, every non-optional slot READY)
fun JettonLedger.lookup(self, sender: address): (int, bool) {
    var found = -1;
    var all = true;
    var e = self.slots.findFirst();
    while (e.isFound) {
        val s = e.loadValue();
        if (s.wallet == null) { if (!s.optional) { all = false; } }
        else if (s.wallet == sender) { found = e.getKey(); }
        e = self.slots.iterateNext(e);
    }
    return (found, all);
}

fun JettonLedger.pendingCount(self): int {
    var n = 0;
    var e = self.slots.findFirst();
    while (e.isFound) {
        if (e.loadValue().wallet == null) { n += 1; }
        e = self.slots.iterateNext(e);
    }
    return n;
}

// std wc0, not this contract, not one of its slot wallets or masters
fun JettonLedger.canPay(self, a: address): bool {
    if (a.getWorkchain() != BASECHAIN || a == contract.getAddress()) { return false; }
    var e = self.slots.findFirst();
    while (e.isFound) {
        val s = e.loadValue();
        if (s.master == a) { return false; }
        if (s.wallet != null && s.wallet == a) { return false; }
        e = self.slots.iterateNext(e);
    }
    return true;
}

// Validate a swap's recipient and refund destination in one slot walk.
fun JettonLedger.canPayPair(self, a: address, b: address): bool {
    if (a.getWorkchain() != BASECHAIN || b.getWorkchain() != BASECHAIN
        || a == contract.getAddress() || b == contract.getAddress()) { return false; }
    var e = self.slots.findFirst();
    while (e.isFound) {
        val s = e.loadValue();
        if (s.master == a || s.master == b) { return false; }
        if (s.wallet != null && (s.wallet == a || s.wallet == b)) { return false; }
        e = self.slots.iterateNext(e);
    }
    return true;
}

fun JettonLedger.coreReady(self): bool {
    var e = self.slots.findFirst();
    while (e.isFound) {
        val s = e.loadValue();
        if (s.wallet == null && !s.optional) { return false; }
        e = self.slots.iterateNext(e);
    }
    return true;
}

fun JettonLedger.legValue(self, slot: uint8, forwardGram: coins, payloadBits: int, payloadCells: int, bounceGas: int): coins {
    val s = self.slots.mustGet(slot, ERR_JETTON_SLOT);
    return jetton_leg_value(s.walletGas, s.walletGram, s.budget.load(), forwardGram, payloadBits, payloadCells, bounceGas);
}

fun JettonLedger.discover(self) {
    val coreReady = self.coreReady();
    var e = self.slots.findFirst();
    while (e.isFound) {
        val s = e.loadValue();
        if (s.wallet == null && (!s.optional || coreReady)) {
            val body = tep89_provide_body(e.getKey() as uint64, contract.getAddress());
            createMessage({ bounce: BounceMode.Only256BitsOfBody, value: jetton_discover_value(s.walletGram), dest: s.master, body: body })
                .send(SEND_MODE_REGULAR);
        }
        e = self.slots.iterateNext(e);
    }
}

fun JettonLedger.checkTake(self, sender: address, body: slice): JettonTake? {
    val t = tep89_try_parse_take(body);
    if (t == null || t.queryId > 255 || t.owner != contract.getAddress()) { return null; }
    val r = self.slots.get(t.queryId as uint8);
    if (!r.isFound) { return null; }
    val s = r.loadValue();
    if (s.master != sender || s.wallet != null || (s.optional && !self.coreReady()) || !self.canPay(t.wallet)) { return null; }
    return { idx: t.queryId as uint8, wallet: t.wallet };
}

fun JettonLedger.commitTake(mutate self, t: JettonTake) {
    val r = self.slots.get(t.idx);
    if (!r.isFound) { return; }
    var s = r.loadValue();
    // Only an immediately checked take reaches this mutation. Repeating the
    // full-slot peer/core scans would charge the same authenticated reply twice.
    if (s.wallet != null) { return; }
    s.wallet = t.wallet;
    self.slots.set(t.idx, s);
}

// ---- notifications ----

fun jetton_parse_notification(slot: uint8, body: slice): JettonCredit? {
    val n = tep74_try_parse_notification(body);
    if (n == null) { return null; }
    val receipt = n.payloadOk && jetton_receipt_shape(n.payload);
    return { slot, queryId: n.queryId, amount: n.amount, from: n.from,
        payloadOk: n.payloadOk, claimReceipt: receipt, payload: n.payload };
}

fun JettonLedger.onNotification(self, sender: address, body: slice): JettonCredit? {
    val (slot, all) = self.lookup(sender);
    if (slot < 0 || !all) { return null; }
    val n = jetton_parse_notification(slot as uint8, body);
    if (n == null) { return null; }
    if (n.from == contract.getAddress() || n.amount == 0) { return null; }
    return n;
}

// ---- sends ----

fun tep74_transfer_body(t: JettonTransfer): builder {
    return tep74_transfer_body_from(t.queryId, t.amount, t.destination, t.excessTo, t.forwardGram, t.forwardPayload);
}

// private to jetton_slots.tolk and jetton_sweep.tolk (static gate)
fun jetton_send_raw(wallet: address, t: JettonTransfer, value: coins, mode: int) {
    createMessage({ bounce: BounceMode.RichBounce, value: value, dest: wallet, body: tep74_transfer_body(t) }).send(mode);
}

fun JettonLedger.sendTransfer(self, slot: uint8, t: JettonTransfer, value: coins, mode: int) {
    assert (self.canPay(t.destination) && jetton_is_payable(t.excessTo)) throw ERR_JETTON_DEST;
    val s = self.slots.mustGet(slot, ERR_JETTON_SLOT);
    assert (s.wallet != null) throw ERR_JETTON_SLOT;
    jetton_send_raw(s.wallet!, t, value, mode);
}

// ---- bounces ----

fun jetton_bounce_none(): JettonBounce {
    return { kind: 0, slot: 0, queryId: 0, amount: 0, destination: null, excessTo: null, claimReceipt: false, payloadTag: 0, forwardGram: 0, payload: null, exitCode: 0, bouncedByPhase: 0, originalLt: 0 };
}

fun JettonLedger.onBounce(self, sender: address, bouncedBody: slice): JettonBounce {
    val (slot, _) = self.lookup(sender);
    if (slot < 0 || !rich_bounce_is_canonical(bouncedBody)) { return jetton_bounce_none(); }
    val rich = RichBounceBody.fromSlice(bouncedBody);
    var (c, exotic) = rich.originalBody.beginParseSpecial();
    if (exotic || c.remainingBitsCount() < 96) { return jetton_bounce_none(); }
    val op = c.loadUint(32);
    val queryId = c.loadUint(64) as uint64;
    val amount = c.tryLoadCoins();
    if (amount == null) { return jetton_bounce_none(); }
    if (op == OP_TEP74_BURN) {
        var excessTo: address? = null;
        if (c.remainingBitsCount() >= 2 && c.preloadUint(2) == 0) { c.skipBits(2); }
        else {
            excessTo = c.tryLoadStdAddress();
            if (excessTo == null) { return jetton_bounce_none(); }
        }
        if (c.remainingBitsCount() != 1 || c.remainingRefsCount() != 0 || c.loadBool()) { return jetton_bounce_none(); }
        return { kind: 2, slot: slot as uint8, queryId, amount, destination: null, excessTo,
            claimReceipt: false, payloadTag: 0, forwardGram: 0, payload: null, exitCode: rich.exitCode, bouncedByPhase: rich.bouncedByPhase, originalLt: rich_bounce_original_lt(rich.originalInfo) };
    }
    if (op != OP_TEP74_TRANSFER) { return jetton_bounce_none(); }
    // The holder's own wallet returns the holder's own transfer: it is restored or owed whatever the
    // destination has become since (a destination that turned into a slot wallet still gets its debt).
    val destination = c.tryLoadStdAddress();
    val excessTo = c.tryLoadStdAddress();
    // A transfer to this holder itself is a sweep probe, which only the sweep's own decoder accepts.
    if (destination == null || excessTo == null || destination! == contract.getAddress()
        || c.remainingBitsCount() < 1 || c.loadBool()) { return jetton_bounce_none(); }
    val forwardGram = c.tryLoadCoins();
    if (forwardGram == null || c.remainingBitsCount() < 1) { return jetton_bounce_none(); }
    var tag = 0;
    var receipt = false;
    var payload: cell? = null;
    if (c.loadBool()) {
        if (c.remainingBitsCount() != 0 || c.remainingRefsCount() != 1) { return jetton_bounce_none(); }
        payload = c.loadRef();
        val (ps, exoticPayload) = payload!.beginParseSpecial();
        if (exoticPayload) { return jetton_bounce_none(); }
        if (ps.remainingBitsCount() >= 32) { tag = ps.preloadUint(32); }
        receipt = jetton_receipt_shape(ps);
    } else {
        if (c.remainingBitsCount() >= 32) { tag = c.preloadUint(32); }
        receipt = jetton_receipt_shape(c);
        if (receipt) { payload = beginCell().storeSlice(c).endCell(); }
    }
    return { kind: 1, slot: slot as uint8, queryId, amount, destination, excessTo,
        claimReceipt: receipt, payloadTag: tag as uint32, forwardGram, payload,
        exitCode: rich.exitCode, bouncedByPhase: rich.bouncedByPhase, originalLt: rich_bounce_original_lt(rich.originalInfo) };
}

// ---- owed ----

fun jetton_owed_account(id: uint64): AutoDeployAddress {
    return owed_account_init(contract.getAddress(), id, jetton_owed_account_code());
}

fun JettonLedger.owedTotal(self, slot: uint8): coins {
    val r = self.owed.get(slot);
    return r.isFound ? r.loadValue() : 0;
}

fun JettonLedger.owedCanCredit(self, slot: uint8, amount: coins): bool {
    return amount > 0 && self.slots.exists(slot) && self.owedTotal(slot) <= JETTON_MAX_COINS - amount;
}

// Opens one debt account for one failed payout of `amount` to `owner`, recording the payout's query id,
// forward value and forward payload. False (nothing done) only for a zero amount, an unknown slot, a
// total past the coin range or an owner off the basechain. The owner is otherwise taken as given: a
// destination that has since become one of this holder's slot wallets keeps its debt (no claim pays it).
// `atHand` is the value the handler has for the opening after its own gas and other sends. The opening sends
// the full rent when that covers it and never less than the five-year term (jetton_owed_account_value); only
// that term can come from this holder's own balance.
fun JettonLedger.owedCredit(mutate self, slot: uint8, owner: address, amount: coins, queryId: uint64,
    forward: coins, payload: cell?, reason: uint8, atHand: int): bool {
    if (!self.owedCanCredit(slot, amount) || owner.getWorkchain() != BASECHAIN || owner == contract.getAddress()) { return false; }
    val original = payload ?? createEmptyCell();
    val (cells, bits, _) = original.calculateSizeStrict(255);
    // The payout of a debt always notifies its owner, so the debt records the forward it will carry; a refused
    // payout then reopens the identical debt.
    self.owedOpen(OwedDebt { slot, owner, amount, queryId, forward: max(forward, jetton_notify_value()), payload: original },
        reason, jetton_owed_account_value(bits, cells, atHand), SEND_MODE_PAY_FEES_SEPARATELY);
    return true;
}

// Commit the entitlement in the same transaction that sends its opening. Its body and previous head
// can be reconstructed from the holder's transaction history even if neither delivery nor bounce ran.
fun JettonLedger.owedIssue(mutate self, debt: OwedDebt, reason: uint8): OwedOpen {
    self.owed.set(debt.slot, self.owedTotal(debt.slot) + debt.amount);
    val id = self.debts; self.debts += 1;
    val record = debt.toCell();
    self.journal = (OwedJournalEntry { id, prev: self.journal, debt: record }.toCell() as cell).hash();
    createExternalLogMessage({ dest: createAddressNone(), body: OwedCredited { id, slot: debt.slot, owner: debt.owner,
        amount: debt.amount, queryId: debt.queryId, reason } }).send(SEND_MODE_IGNORE_ERRORS);
    return { id, debt: record };
}
fun JettonLedger.owedOpen(mutate self, debt: OwedDebt, reason: uint8, value: coins, mode: int) {
    val body = self.owedIssue(debt, reason);
    createMessage({ bounce: BounceMode.Only256BitsOfBody, dest: jetton_owed_account(body.id), value, body }).send(mode);
}
// A debt whose opening carries no value. Such a message can neither deploy nor run the account, so it goes without
// the StateInit: its body alone records the debt in the holder's history, from which any sponsor repairs the account.
fun JettonLedger.owedDefer(mutate self, debt: OwedDebt, reason: uint8) {
    val body = self.owedIssue(debt, reason);
    createMessage({ bounce: BounceMode.NoBounce, dest: jetton_owed_account(body.id).calculateAddress(), value: 0, body })
        .send(SEND_MODE_PAY_FEES_SEPARATELY);
}

// Read-only barrier. FIFO orders earlier requests from this child before the snapshot. The caller
// supplies the entire round trip. A failed answer can be requested again without moving the journal.
fun JettonLedger.owedFund(self, sender: address, inValue: coins, body: slice) {
    val msg = OwedFund.fromSlice(body);
    var b = msg.tail;
    assert (msg.kind == 1) throw ERR_OWED_ACCOUNT;
    val id = b.loadUint(64) as uint64; val nonce = b.loadUint(64); val payer = b.loadAddress(); b.assertEnd();
    assert (id < self.debts && jetton_owed_account(id).addressMatches(sender)) throw ERR_OWED_ACCOUNT;
    assert (inValue >= calculateGasFee(BASECHAIN, 40000) + calculateForwardFee(BASECHAIN, 640, 0)) throw ERR_JETTON_VALUE;
    reserveGramsOnBalance(max(contract.getOriginalBalance() - inValue, 0), RESERVE_MODE_EXACT_AMOUNT);
    createMessage({ bounce: BounceMode.NoBounce, dest: sender, value: 0,
        body: beginCell().storeUint(OP_OWED_FUND, 32).storeUint(2, 2).storeUint(nonce, 64).storeUint(self.journal, 256).storeAddress(payer) })
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}

// A debt account's request. Pays the owner the request names exactly the debt from this holder's own wallet:
// the recorded owner, or the payee that owner named in a claim of its own (OwedClaimTo); the query id, the
// forward value (at least a notification) and, in the claim receipt, the forward payload of the failed
// payout; the GRAM excess goes to the claim's excessTo. The same transaction marks the account
// PAID (OwedPaid), so the account's phase tells a paid debt from one in flight. Throws (and the account
// reopens the debt) when the sender is not the account of that id or the value does not cover the payout.
// Returns the slot and the amount paid.
fun JettonLedger.owedPay(mutate self, sender: address, inValue: coins, body: slice, bounceGas: int, keep: coins): (uint8, coins) {
    val msg = OwedPay.fromSlice(body);
    assert (jetton_owed_account(msg.id).addressMatches(sender)) throw ERR_OWED_ACCOUNT;
    val debt = msg.debt.load();
    val s = self.slots.mustGet(debt.slot, ERR_JETTON_SLOT);
    assert (s.wallet != null && self.canPay(debt.owner) && jetton_is_payable(msg.excessTo)) throw ERR_JETTON_DEST;
    assert (inValue >= self.owedPayValue(debt, bounceGas, keep)) throw ERR_JETTON_VALUE;
    self.owed.set(debt.slot, self.owedTotal(debt.slot) - debt.amount);
    self.journal = (OwedJournalEntry { id: msg.id, prev: self.journal, debt: null }.toCell() as cell).hash();
    createMessage({ bounce: BounceMode.NoBounce, dest: sender, value: calculateGasFee(BASECHAIN, OWED_PAID_GAS), body: OwedPaid { id: msg.id } })
        .send(SEND_MODE_PAY_FEES_SEPARATELY);
    reserveGramsOnBalance(max(contract.getOriginalBalance() - inValue, 0) + keep, RESERVE_MODE_AT_MOST);
    jetton_send_raw(s.wallet!, { queryId: debt.queryId, amount: debt.amount, destination: debt.owner, excessTo: msg.excessTo,
        forwardGram: max(jetton_notify_value(), debt.forward), forwardPayload: OwedClaimReceipt { original: debt.payload }.toCell() }, 0,
        SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
    return (debt.slot, debt.amount);
}

// A receipt for a payout that was never a debt (a sweep or a release): the marker around an empty cell.
fun jetton_claim_receipt(): cell { return OwedClaimReceipt { original: createEmptyCell() }.toCell(); }

// The returned GRAM of a bounce goes on to excessTo; `keep` stays (never more than the bounce returned).
fun jetton_bounce_excess(excessTo: address?, queryId: uint64, inValue: coins, keep: coins) {
    reserveGramsOnBalance(max(contract.getOriginalBalance() - inValue, 0) + min(keep, inValue), RESERVE_MODE_AT_MOST);
    if (excessTo != null && excessTo! != contract.getAddress()) {
        createMessage({ bounce: BounceMode.NoBounce, value: 0, dest: excessTo!, body: beginCell().storeUint(OP_TEP74_EXCESSES, 32).storeUint(queryId, 64) })
            .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
    }
}

// The own wallet's refusal of a transfer: owe it again. A payout of a debt (claim receipt) is owed to its
// destination with the receipt's original payload, so the debt comes back identical under a new id; any
// other transfer is owed to `beneficiary` with the payload it carried. Returns 1 when owed, else 0.
fun JettonLedger.bounceToOwed(mutate self, b: JettonBounce, beneficiary: address, inValue: coins): int {
    if (b.kind != 1 || b.destination == null) { return 0; }
    val who = b.claimReceipt ? b.destination! : beneficiary;
    val payload = b.claimReceipt ? b.payload!.beginParse().preloadRef() : b.payload;
    val opened = self.owedCredit(b.slot, who, b.amount, b.queryId, b.forwardGram, payload, 3, jetton_owed_at_hand(inValue));
    jetton_bounce_excess(b.excessTo, b.queryId, inValue, 0);
    return opened ? 1 : 0;
}

// ---- refund or owe ----

// Pure. The holder may send its own optional (+2) messages between plan and apply; their cost is r.spent.
@inline_ref
fun JettonLedger.refundPlan(self, c: JettonCredit, to: address, inValue: coins, r: JettonRefund): JettonRefundPlan {
    if (c.claimReceipt) { return { result: 0, dst: null }; }
    var dst = to;
    if (!self.canPay(dst)) {
        dst = c.from;
        if (!self.canPay(dst)) { return { result: 0, dst: null }; }
    }
    val sr = self.slots.get(c.slot);
    if (!sr.isFound) { return { result: 0, dst: null }; }
    val s = sr.loadValue();
    if (s.wallet == null) { return { result: 0, dst: null }; }
    val g = calculateGasFee(BASECHAIN, getGasConsumedAtTheMoment() + r.tailGas);
    val base = r.keep + r.spent + g;
    if (inValue >= base + jetton_leg_value(s.walletGas, s.walletGram, s.budget.load(), r.forwardGram, r.payloadBits, r.payloadCells, r.bounceGas)) { return { result: 1, dst }; }
    if (r.plain && inValue >= base + jetton_leg_value(s.walletGas, s.walletGram, s.budget.load(), 0, 0, 0, r.bounceGas)) { return { result: 2, dst }; }
    if (r.owe && self.owedCanCredit(c.slot, c.amount) && inValue >= r.spent + g + jetton_owed_open_value(r.payloadBits, max(r.payloadCells, 1))) { return { result: 3, dst }; }
    return { result: 0, dst: null };
}

fun JettonLedger.refundApply(mutate self, c: JettonCredit, p: JettonRefundPlan, inValue: coins, r: JettonRefund, reason: uint8) {
    if (p.dst == null) { return; }
    val sr = self.slots.get(c.slot);
    if (!sr.isFound || sr.loadValue().wallet == null) { return; }
    if (p.result == 3) {
        // The debt records the refund it replaces: its query id, forward value and payload. The plan set the full
        // opening aside.
        self.owedCredit(c.slot, p.dst!, c.amount, c.queryId, r.forwardGram, r.payload, reason,
            jetton_owed_open_value(r.payloadBits, max(r.payloadCells, 1)));
    } else if ((p.result == 1 || p.result == 2) && self.canPay(p.dst!)) {
        reserveGramsOnBalance(max(contract.getOriginalBalance() - inValue, 0) + r.keep, RESERVE_MODE_AT_MOST);
        self.sendTransfer(c.slot, { queryId: c.queryId, amount: c.amount, destination: p.dst!, excessTo: p.dst!,
            forwardGram: p.result == 1 ? r.forwardGram : 0, forwardPayload: p.result == 1 ? r.payload : null }, 0, SEND_MODE_CARRY_ALL_BALANCE);
    }
}

fun JettonLedger.refundOrOwe(mutate self, c: JettonCredit, to: address, inValue: coins, r: JettonRefund, reason: uint8): uint8 {
    val p = self.refundPlan(c, to, inValue, r);
    self.refundApply(c, p, inValue, r, reason);
    return p.result;
}

fun JettonLedger.slotAdd(mutate self, i: uint8, master: address, walletGas: uint32, walletGram: coins, optional: bool, budget: Cell<JettonWalletBudget>) {
    assert (!self.slots.exists(i) && self.canPay(master) && walletGas >= 10000 && walletGas <= 500000
        && walletGram <= grams("0.5") && jetton_budget_valid(budget.load(), walletGas)) throw ERR_JETTON_SLOT;
    var count = 0;
    var pendingOptional = false;
    var e = self.slots.findFirst();
    while (e.isFound) {
        count += 1;
        val s = e.loadValue();
        if (s.optional && s.wallet == null) { pendingOptional = true; }
        e = self.slots.iterateNext(e);
    }
    assert (count < 16 && (optional || count == 0 || !self.coreReady())
        && (!optional || !pendingOptional)) throw ERR_JETTON_SLOT;
    self.slots.set(i, { master, wallet: null, walletGas, walletGram, optional, budget });
}

fun JettonLedger.minDiscover(self): coins {
    var value = calculateGasFee(BASECHAIN, JETTON_DSCW_GAS);
    val coreReady = self.coreReady();
    var e = self.slots.findFirst();
    while (e.isFound) {
        val s = e.loadValue();
        if (s.wallet == null && (!s.optional || coreReady)) { value += jetton_discover_value(s.walletGram); }
        e = self.slots.iterateNext(e);
    }
    return value;
}

fun JettonLedger.burnValue(self, slot: uint8, hubValue: coins, bounceGas: int): coins {
    val s = self.slots.mustGet(slot, ERR_JETTON_SLOT); val p = s.budget.load();
    // hubValue includes its own compute, rent and payouts. Count the profile's
    // baseline hub compute once; failed hub actions cannot commit those payouts.
    val extra = max(hubValue - calculateGasFee(BASECHAIN, p.burnWalletGas - p.senderGas), 0);
    return jetton_leg_value(p.burnWalletGas, s.walletGram, p, extra, 0, 0, bounceGas);
}

fun JettonLedger.sendBurn(self, slot: uint8, queryId: uint64, amount: coins, responseTo: address?, value: coins, mode: int) {
    assert (responseTo == null || jetton_is_payable(responseTo!)) throw ERR_JETTON_DEST;
    val s = self.slots.mustGet(slot, ERR_JETTON_SLOT);
    assert (s.wallet != null) throw ERR_JETTON_SLOT;
    createMessage({ bounce: BounceMode.RichBounce, value, dest: s.wallet!, body: tep74_burn_body(queryId, amount, responseTo) }).send(mode);
}

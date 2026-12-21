tolk 1.5.0
import "engine_types"
import "engine_state"
import "engine_math"
import "engine_commit"
import "native_budget"
import "engine_echo"
import "engine_messages"
import "insurance_fund"
import "controller"
import "fill_rule"
import "engine_listing"
import "../shared/jetton/jetton_slots"
import "../shared/jetton/jetton_quotes"
import "../shared/jetton/owed_types"
import "../shared/jetton/tep74_codec"
import "../shared/utils/error_codes"
import "../shared/risk/counterparty"
import "../shared/risk/change_box"
import "../shared/risk/settle"
import "../shared/oracle/evidence"
import "../shared/oracle/verdict"
import "../shared/platform_activity"
import "@stdlib/gas-payments"

// What a rejection at any step costs the order's escrow: the deposit leg, the rejection's processing and a release.
fun px_kept(ledger: JettonLedger): coins { return px_leg(ledger) + calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + px_rv_target_value(); }
// One completion round of a two-step entry: the historical query's oracle forward and forward fee, and the handler
// that reads its reply.
fun px_fill_round(): coins { return oracle_min_forward() + calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + calculateForwardFee(BASECHAIN, 2000, 4); }
// What a filled order's reservation leg carries: RiskVault's target quote (which covers the answer's handler), then
// the commit's event, its return to the owner and the activity notice.
fun px_rv_send(): coins { return px_rv_target_value() + calculateForwardFee(BASECHAIN, 2500, 4) + activity_pool_cost(); }
// An order's escrow from request to commit: a rejection at any step, the reservation leg and two completion rounds, so
// that the one retry of an uncovered window is paid for, and the return that keeps the retry's escrow. Completion is
// paid from it, never by the completer; what the order does not use returns to its owner when it ends.
fun px_entry_kept(ledger: JettonLedger): coins {
    return px_kept(ledger) + px_rv_send() + 2 * px_fill_round() + calculateForwardFee(BASECHAIN, 2000, 4);
}
// What an order's escrow keeps in the engine while its completion is out: a rejection at any step, so that the order
// itself pays the refund when that completion's reply is lost and PEXO expires it, as it does at every other step.
@noinline
fun px_fill_hold(ledger: JettonLedger): coins { return px_kept(ledger); }
fun px_commit_value(ledger: JettonLedger): coins { return px_commit_value_leg(ledger, px_leg(ledger)); }
fun px_commit_value_leg(ledger: JettonLedger, leg: coins): coins {
    return calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + leg + px_rv_settle_value(ledger) + calculateForwardFee(BASECHAIN, 5000, 8);
}
// Every committed customer action forwards one priced activity notice to the fee sink. Owners are
// basechain; a liquidation is the liquidator's risk action and has no gas left for a notice.
fun px_activity(peers: PxPeers, owner: address) { pool_send_activity(peers.feeSink, owner); }
// The request's handler and the accepting reply's, the escrow, and the current-price query with the pool's depths.
fun px_open_value(ledger: JettonLedger): coins {
    return calculateGasFee(BASECHAIN, PX_HANDLER_GAS * 2) + px_entry_kept(ledger) + oracle_depth_forward()
        + 4 * calculateForwardFee(BASECHAIN, 2000, 4);
}
// A discovered liquidation owes the owner's remainder instead of pushing a transfer, so one
// funded activity job covers it even at stressed prices. It pays the opening of the owner's debt account,
// which later ordinary activity claims (px_owed_deliver) and anyone may claim.
fun px_sweep_commit_value(ledger: JettonLedger): coins {
    return calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + px_rv_settle_value(ledger) + calculateForwardFee(BASECHAIN, 5000, 8)
        + jetton_owed_open_value(0, 1);
}
// A refresh reply carrying this much more than its own budget may discover and fund one liquidation.
fun px_sweep_value(ledger: JettonLedger): coins {
    return calculateGasFee(BASECHAIN, PX_SWEEP_GAS) + oracle_min_forward() + px_sweep_commit_value(ledger) + calculateForwardFee(BASECHAIN, 2000, 4);
}
// Visit one id per funded turn. Each pass descends from its starting debt count, so new debts
// cannot postpone older ones. A later pass retries any account that has reopened.
fun px_owed_deliver(mutate s: PxStorage, ledger: JettonLedger, payer: address, value: coins): bool {
    if (ledger.owedTotal(0) == 0 || value < ledger.owedClaimValueMax(0, PX_BOUNCE_GAS)) { return false; }
    val upper = s.owedCursor == 0 ? ledger.debts : s.owedCursor;
    val id = (upper - 1) as uint64;
    s.owedCursor = id; s.save(); px_reserve(value, 0);
    createMessage({ bounce: BounceMode.RichBounce, dest: jetton_owed_account(id).calculateAddress(), value: 0, body: OwedClaim { excessTo: payer } })
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
    return true;
}
// The liveness scan's re-evaluation of the position it is timing (risk.unsafeKey, sighted): its sighting ends when it
// is safe or gone (px_risk_scan, px_risk_gone), and a failure it records is logged. Returns the risk record and, when
// a liquidation can take the position now (liquidatable and not settling), its holder, generation and deficit
// (maintenance less equity). Only this re-evaluation can record a failure: a position the scan's span sights first
// is 0 s old, and the span's verdict on this one is the same.
@noinline
fun px_unsafe_tracked(b: PxBook, marketId: uint32, params: PxParams, index: int128, forced: coins, launchPool: bool,
    risk0: PxMarketRisk): (PxMarketRisk, PxHolder?, uint64, int) {
    val key = risk0.unsafeKey; val found = b.positions.get(key);
    val pos = found.isFound ? found.loadValue().load() : px_empty_position();
    if (pos.holder == null) { return (px_risk_gone(risk0, key), null, 0, 0); }
    val (funded, _, debt) = px_fund(pos, index);
    val unsafe = px_force_eligible(launchPool, params, funded, forced, debt);
    val risk = px_risk_scan(risk0, key, unsafe, blockchain.now());
    if (risk.failedAt != risk0.failedAt || risk.failure != risk0.failure) { px_risk_event(marketId, risk, risk.failure); }
    if (!unsafe || b.settlements.exists(key)) { return (risk, null, 0, 0); }
    return (risk, pos.holder!.load(), pos.gen,
        px_maintenance(params, funded.entryNotional, px_notional(funded.size, forced)) - funded.margin - px_pnl(funded, forced));
}
// One pass of the liveness scan (px_risk_scan) over the market's positions at the forced price: first the position
// the scan is timing, if any (px_unsafe_tracked); then at most `span` live positions from the market's persisted
// cursor `from`, wrapping once, of which the first liquidatable one is sighted when none is being timed. Of those a
// liquidation can take now (liquidatable and not settling) it returns the one furthest below maintenance, the
// largest deficit, with the cursor after the last key it evaluated and the risk record after the scan. Sweeps and
// admissions share the cursor, so every position is reached within ceil(PX_POSITION_CAP / PX_ADMIT_SPAN) scans of
// its market, and a sighted position is evaluated again at every scan: the sweep that follows a sighting liquidates
// it if it is still the worst. The loop carries only the first liquidatable key, not the risk record: passing that
// record through px_risk_scan for every position cost about 2,400 gas a position in stack exchanges.
fun px_unsafe(b: PxBook, marketId: uint32, params: PxParams, index: int128, forced: coins, from: uint256, launchPool: bool,
    risk0: PxMarketRisk, span: int): (PxHolder?, uint64, uint256, PxMarketRisk) {
    var risk = risk0; var worst: PxHolder? = null; var worstGen: uint64 = 0; var worstDeficit = 0;
    if (risk0.unsafeSince != 0) {
        (risk, worst, worstGen, worstDeficit) = px_unsafe_tracked(b, marketId, params, index, forced, launchPool, risk0);
    }
    var it = b.positions.findKeyGreaterOrEqual(from); var wrapped = false; var n = 0; var next = from;
    var sighted = false; var sight: uint256 = 0;
    while (n < span) {
        if (!it.isFound) { if (wrapped) { break; } wrapped = true; it = b.positions.findFirst(); continue; }
        val key = it.getKey(); if (wrapped && key >= from) { break; }
        next = key == 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff ? 0 : (key + 1) as uint256;
        val pos = it.loadValue().load();
        if (pos.holder != null) {
            val holder = pos.holder!.load();
            if (holder.marketId == marketId) {
                val (funded, _, debt) = px_fund(pos, index);
                if (px_force_eligible(launchPool, params, funded, forced, debt)) {
                    if (!sighted) { sighted = true; sight = key; }
                    if (!b.settlements.exists(key)) {
                        val deficit = px_maintenance(params, funded.entryNotional, px_notional(funded.size, forced)) - funded.margin - px_pnl(funded, forced);
                        if (worst == null || deficit > worstDeficit) { worst = holder; worstGen = pos.gen; worstDeficit = deficit; }
                    }
                }
            }
        }
        it = b.positions.iterateNext(it); n += 1;
    }
    if (sighted) { risk = px_risk_scan(risk, sight, true, blockchain.now()); }
    return (worst, worstGen, next, risk);
}
// Ordinary activity resends one journaled settlement, picked at random, exactly as a public RVRS would, naming
// this activity's payer. A duplicate of a delivery still in flight is answered as a replay and returns its value.
fun px_resend(b: PxBook, peers: PxPeers, ledger: JettonLedger, payer: address, value: coins, gas: int): bool {
    if (b.settleCount == 0 || value < calculateGasFee(BASECHAIN, gas) + px_rv_settle_value(ledger) + rv_settlement_surcharge(payer) + calculateForwardFee(BASECHAIN, 2000, 4)) { return false; }
    var it = b.settlements.findKeyGreaterOrEqual(random.uint256()); if (!it.isFound) { it = b.settlements.findFirst(); }
    px_reserve(value, 0);
    createMessage({bounce: BounceMode.RichBounce, dest: peers.riskVault, value: 0, body: rv_settle_delivery(it.loadValue().load().body, payer)})
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
    return true;
}
// After risk, one unit of unfinished work: a settlement resend or an owed delivery, in random order so that a
// settlement the vault keeps refusing cannot starve owed holders, nor the reverse. Either one ends the transaction.
fun px_resume(mutate s: PxStorage, b: PxBook, peers: PxPeers, ledger: JettonLedger, payer: address, value: coins, gas: int): bool {
    // Only settlements can return native change to this payer. Shared owed claims require a basechain sponsor.
    if (!jetton_is_payable(payer)) { return px_resend(b, peers, ledger, payer, value, gas); }
    val resendFirst = random.uint256() % 2 == 0;
    if (resendFirst && px_resend(b, peers, ledger, payer, value, gas)) { return true; }
    if (px_owed_deliver(mutate s, ledger, payer, value)) { return true; }
    return !resendFirst && px_resend(b, peers, ledger, payer, value, gas);
}
// What a pending order is due for at nowTs: 0 nothing yet; EXPIRE when its current-price reply, its completion's reply
// or its reservation's answer is past the request life (a refund in full; never while it can still commit); FILL once
// its fill second has passed; VOID when its window is beyond the ring's reach. An order whose escrow cannot pay a
// completion round and the reservation on top of `hold` (px_fill_hold), which stays in the engine while the completion
// is out, expires too: network prices rose under it, which is no fault of the order.
const PX_DUE_EXPIRE = 1;
const PX_DUE_FILL = 2;
const PX_DUE_VOID = 3;
fun px_due(p: PxPending, nowTs: int, hold: coins): int {
    if (p.reservation != null) { return nowTs > p.reservation!.load().servedAt + ORACLE_REQUEST_TTL ? PX_DUE_EXPIRE : 0; }
    if (p.fillAt == 0) { return nowTs >= p.requestedAt + ORACLE_REQUEST_TTL ? PX_DUE_EXPIRE : 0; }
    if (p.sentAt != 0) { return nowTs > p.sentAt + ORACLE_REQUEST_TTL ? PX_DUE_EXPIRE : 0; }
    if (nowTs < p.fillAt) { return 0; }
    if (nowTs > p.fillAt + PX_FILL_REACH) { return PX_DUE_VOID; }
    return p.kept < hold + px_fill_round() + px_rv_send() ? PX_DUE_EXPIRE : PX_DUE_FILL;
}
// The first of at most PX_EXPIRY_SCAN orders from a random start that is due for anything, and what it is due for.
fun px_overdue(b: PxBook, hold: coins): (uint256, PxPending?, int) {
    val start = random.uint256(); var it = b.pendings.findKeyGreaterOrEqual(start); var wrapped = false; var n = 0;
    while (n < PX_EXPIRY_SCAN) {
        if (!it.isFound) { if (wrapped) { return (0, null, 0); } wrapped = true; it = b.pendings.findFirst(); continue; }
        val key = it.getKey(); if (wrapped && key >= start) { return (0, null, 0); }
        val p = it.loadValue().load(); val due = px_due(p, blockchain.now(), hold);
        if (due != 0) { return (key, p, due); }
        it = b.pendings.iterateNext(it); n += 1;
    }
    return (0, null, 0);
}
fun px_margin_value(): coins { return calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + activity_pool_cost(); }
// A fund deposit only credits the fund and returns the rest of its attachment.
fun px_fund_value(): coins { return calculateGasFee(BASECHAIN, PX_HANDLER_GAS); }
fun px_exit_value(ledger: JettonLedger): coins {
    return calculateGasFee(BASECHAIN, 100000) + oracle_min_forward() + px_commit_value(ledger)
        + calculateForwardFee(BASECHAIN, 2000, 4);
}
// A targeted liquidation's quote also funds the liquidator's reward transfer and a pending increase's refusal event.
fun px_liquidate_value(ledger: JettonLedger): coins {
    return px_exit_value(ledger) + px_leg(ledger) + calculateForwardFee(BASECHAIN, 2500, 4);
}
fun px_refund(): JettonRefund {
    return {forwardGram: 0, payload: null, payloadBits: 0, payloadCells: 0, plain: true, keep: 0, spent: 0,
        bounceGas: PX_BOUNCE_GAS, tailGas: JETTON_REFUND_TAIL_GAS, owe: true};
}
fun px_echo(kind: int, marketId: uint32, owner: address): PxEcho {
    return {kind, marketId, sentAt: blockchain.now(), owner, payer: owner, nonce: 0, gen: 0, deadline: 0, size: 0, limit: 0};
}
// A current-price query. Only an admission (echo kind PENDING) asks for the pool's depths, which its depth limit
// reads; every other reply needs the price alone, so the pool walks no book for it.
fun px_query(pool: address, queryId: uint64, e: PxEcho, mode: int) {
    val echo = px_echo_cell(e);
    if (e.kind == PX_ECHO_PENDING) {
        createMessage({bounce: BounceMode.RichBounce, value: 0, dest: pool, body: OracleDepthQuery {queryId, at: 0, echo}}).send(mode);
    } else {
        createMessage({bounce: BounceMode.RichBounce, value: 0, dest: pool, body: OracleQuery {queryId, at: 0, echo}}).send(mode);
    }
}
fun px_request_status(s: PxStorage, b: PxBook, ledger: JettonLedger, owner: address, cmd: PxCommand, deposit: coins): int {
    val v = lazy b.venues.load(); val found = v.markets.get(cmd.marketId);
    if (!found.isFound || !ledger.canPay(owner) || !ledger.coreReady() || blockchain.now() > cmd.deadline) { return PX_BAD_TERMS; }
    val key = px_position_key(owner, cmd.marketId); val pos = b.position(key);
    if (cmd.kind == 1 ? pos.size != 0 : pos.size == 0 || pos.gen != cmd.gen) { return PX_STALE; }
    if (cmd.kind == 4) { return deposit > 0 ? PX_OK : PX_BAD_TERMS; }
    if (b.pendings.exists(key) || b.settlements.exists(key)) { return PX_BUSY; }
    if (cmd.kind == 1 || cmd.kind == 2) {
        if (s.gate.withdrawalsOnly) { return PX_BUSY; }
        if (cmd.size == 0 || cmd.size == -(1 << 127) || cmd.limit == 0 || (cmd.kind == 1 && deposit == 0)
            || (cmd.kind == 2 && (cmd.size > 0) != (pos.size > 0))) { return PX_BAD_TERMS; }
        // Opens name a ladder level and increases keep the position's; either must be within the market's ceiling.
        val ceiling = found.loadValue().load().params.load().ceiling;
        if (cmd.kind == 1 ? px_level_of(cmd.leverage) < 0 || px_level_of(cmd.leverage) > ceiling : pos.level > ceiling) { return PX_BAD_TERMS; }
    }
    if (cmd.kind == 3 && (cmd.amount == 0 || cmd.amount > pos.margin || deposit != 0)) { return PX_BAD_TERMS; }
    if (cmd.kind <= 2 && !b.has_admission_space(key)) { return PX_CAPACITY; }
    if (cmd.kind == 5 && (cmd.limit == 0 || (cmd.size != 0 && ((cmd.size > 0) != (pos.size > 0) || abs(cmd.size) > abs(pos.size))))) { return PX_BAD_TERMS; }
    return b.nextNonce < (1 << 64) - 2 ? PX_OK : PX_CAPACITY;
}
fun px_begin(mutate b: PxBook, ledger: JettonLedger, owner: address, cmd: PxCommand, deposit: coins): coins {
    val key = px_position_key(owner, cmd.marketId); val nonce = b.fresh_nonce();
    val kept = px_entry_kept(ledger);
    val terms = PxTerms {gen: cmd.kind == 1 ? nonce : cmd.gen, deadline: cmd.deadline, size: cmd.size, limit: cmd.limit,
        level: (cmd.kind == 1 ? px_level_of(cmd.leverage) : b.position(key).level) as uint8};
    b.add_pending(key, {owner, marketId: cmd.marketId, queryId: cmd.queryId, nonce, requestedAt: blockchain.now(), kind: cmd.kind,
        deposit, kept, terms: terms.toCell(), fillAt: 0, sentAt: 0, retried: false, notional: 0, reservation: null});
    return kept;
}
// The depth limit, at accept only (fill evidence is historical and carries no depth): one side's open interest and
// the market's accepted notional, this order's `added` included, may be at most 1/PX_DEPTH_SHARE of the T3 a trade
// must take out of the pool to move its price against that side (down for a long, up for a short) by the order's
// maintenance (px_maintenance_bps of the position after it), as the admission's depth query reports it. Accepted
// notional is not split by side, so it counts on both. Zero depth admits nothing, and so does a maintenance under the
// pool's 500 bps depth band, about which the pool reports nothing. Exits, margin, funding and liquidations never
// come here.
const PX_DEPTH_SHARE = 5;
fun px_depth_admits(e: Evidence, params: PxParams, totals: PxMarketTotals, size: int, entryNotional: int, added: int): bool {
    val long = size > 0; val side = px_oi_sum(long ? totals.long : totals.short) + totals.pending + added;
    return side * PX_DEPTH_SHARE <= oracle_depth_to_move(e, px_maintenance_bps(params, entryNotional), long);
}
// Plans a pending order at `price` and the funding index `index`, its position re-read. `admit` plans the acceptance: the
// deadline, the ceiling and the market's cap bind there only, because from then on the fill second is fixed and the
// order's place reserved. The limit binds at both: an order that could not fill at the price it is accepted on would
// only hold the budget, and the fill's price is the one traded at.
fun px_pending_plan(b: PxBook, peers: PxPeers, p: PxPending, index: int128, price: coins, forcedPrice: coins, admit: bool): PxPlan {
    val market = b.market(p.marketId); val terms = p.terms.load(); val old = b.position(px_position_key(p.owner, p.marketId));
    if ((admit && blockchain.now() > terms.deadline) || (p.kind == 1 ? old.size != 0 : old.size == 0 || old.gen != terms.gen)) { return px_refuse(old, PX_STALE); }
    return px_plan_open(market.params.load(), old, index, terms.size, p.deposit, price, forcedPrice,
        terms.limit, terms.level, b.fees().at(terms.level), terms.gen, peers.launchPools.exists(market.pool), admit);
}
// What a rejection sends: the deposit leg, any release, and its event and change.
fun px_reject_sends(leg: coins, release: bool): coins {
    return leg + (release ? px_rv_target_value() : 0 as coins) + calculateForwardFee(BASECHAIN, 2500, 4);
}
// Carries out a rejection its caller has funded; `leg` is zero for a record without a deposit to return.
// `returnUnused`: the attachment is the caller's, so the record's escrow pays what this rejection costs (the gas
// measured here, the deposit leg and any release) and the rest goes to its owner here; the caller returns the rest
// of the attachment. Charging the handler budget instead would hand the caller the part of it that was not used.
// `charge` (a void) stays with the insurance fund; the owner receives the rest of the deposit.
fun px_reject_funded(mutate b: PxBook, ledger: JettonLedger, peers: PxPeers, key: uint256, p: PxPending,
    release: bool, reason: int, returnUnused: bool, old: PxPosition, leg: coins, charge: coins) {
    val gasFrom = getGasConsumedAtTheMoment();
    b.drop_pending(key, p); b.fund += charge;
    if (release) {
        createMessage({bounce: BounceMode.RichBounce, value: px_rv_target_value(), dest: peers.riskVault,
            body: RvTarget {actionId: b.fresh_nonce(), bucketId: peers.riskBucketId, positionId: key,
                notional: old.entryNotional, reserved: old.counterparty.load().reserved, excessTo: p.owner}}).send(SEND_MODE_PAY_FEES_SEPARATELY);
    }
    px_pay(ledger, p.owner, p.deposit - charge, p.queryId, leg);
    var receipt = px_refuse(old, reason); receipt.fee = charge;
    px_event(8, reason, p.owner, p.marketId, p.queryId, receipt, old);
    if (returnUnused) {
        val unused = p.kept - px_reject_sends(leg, release) - calculateGasFee(BASECHAIN, getGasConsumedAtTheMoment() - gasFrom);
        if (unused > 0) { createMessage({bounce: BounceMode.NoBounce, value: unused, dest: p.owner, body: createEmptyCell()}).send(SEND_MODE_PAY_FEES_SEPARATELY); }
    }
}
// Rejects when the attachment and the record's escrow fund it; otherwise the record survives for a funded retry.
fun px_reject(mutate b: PxBook, ledger: JettonLedger, peers: PxPeers, key: uint256, p: PxPending,
    value: coins, release: bool, reason: int, returnUnused: bool, old: PxPosition, charge: coins): bool {
    val leg = p.deposit == charge ? 0 as coins : px_leg(ledger);
    if (value + p.kept < calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + px_reject_sends(leg, release) || (release && b.nextNonce == (1 << 64) - 1)) { return false; }
    px_reject_funded(mutate b, ledger, peers, key, p, release, reason, returnUnused, old, leg, charge);
    return true;
}
fun px_finish_reject(s0: PxStorage, b0: PxBook, ledger: JettonLedger, key: uint256, p: PxPending, value: coins, release: bool, reason: int, charge: coins) {
    var s = s0; var b = b0;
    if (px_reject(mutate b, ledger, s.peers.load(), key, p, value, release, reason, false, b.position(key), charge)) {
        s.book = b.toCell(); s.dispatch(p.deposit - charge); s.save(); px_reserve(value, -p.kept); px_return(p.owner);
    } else { s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(p.owner); }
}
// The void charge: the fee the order would have paid at its level on the notional it was accepted for, at most its deposit.
fun px_void_charge(b: PxBook, p: PxPending): coins {
    return min(p.notional * b.fees().at(p.terms.load().level) / PX_BPS, p.deposit) as coins;
}
// Sends an accepted order's completion: the pool's historical evidence for its fill second. The query carries the
// order's escrow above `hold` (px_due checked that it pays the round and the reservation), which pays the pool, the
// reply and the reservation; the caller reserves its own attachment less the returned amount, which has left with the
// query.
fun px_fill_send(mutate b: PxBook, key: uint256, p: PxPending, payer: address, hold: coins): coins {
    val sent = p.kept - hold;
    var next = p; next.sentAt = blockchain.now() as uint32; next.kept = hold;
    b.pendings.set(key, next.toCell()); b.nativeKept -= sent;
    val echo = PxEcho {kind: PX_ECHO_FILL, marketId: p.marketId, sentAt: blockchain.now(), owner: p.owner, payer, nonce: p.nonce,
        gen: 0, deadline: 0, size: 0, limit: 0};
    createMessage({bounce: BounceMode.RichBounce, value: sent, dest: b.market(p.marketId).pool,
        body: OracleQuery {queryId: p.queryId, at: p.fillAt as uint64, echo: px_echo_cell(echo)}}).send(SEND_MODE_REGULAR);
    return sent;
}
// Carries out what a due order is due for (px_due), paid from its escrow and the caller's attachment `value`: an expiry
// refunds it, a due fill sends its completion, a void returns its deposit less the charge. Returns the escrow released
// into this transaction's outgoing value, which the caller's one reserve subtracts, and the T3 it dispatched; the
// escrow is -1 when the attachment and the escrow cannot fund the refund, and the order then survives unchanged.
fun px_due_act(mutate b: PxBook, ledger: JettonLedger, peers: PxPeers, key: uint256, p: PxPending, due: int, value: coins, payer: address,
    hold: coins): (int, coins) {
    if (due == PX_DUE_FILL) { return (px_fill_send(mutate b, key, p, payer, hold), 0); }
    val charge = due == PX_DUE_VOID ? px_void_charge(b, p) : 0 as coins;
    if (!px_reject(mutate b, ledger, peers, key, p, value, p.reservation != null, due == PX_DUE_VOID ? PX_VOID : PX_STALE, true, b.position(key), charge)) {
        return (-1, 0);
    }
    // An accepted order that ends unfilled after the grace is a liveness failure of its market: voided because nobody
    // completed it, or expired because its completion's or its reservation's reply was lost or its escrow fell short.
    if (p.fillAt != 0 && blockchain.now() > p.fillAt + PX_FILL_GRACE) {
        var market = b.market(p.marketId); market.risk = px_risk_fail_logged(p.marketId, market.risk.load(), PX_FAIL_FILL, blockchain.now()).toCell(); b.put_market(p.marketId, market);
    }
    return (p.kept, p.deposit - charge);
}
// The liquidation plan of a forced-close reply, or its refusal reason.
fun px_liquidation_plan(b: PxBook, peers: PxPeers, market: PxMarket, params: PxParams, index: int128, echo: PxEcho, evidence: Evidence,
    valid: bool, key: uint256, old: PxPosition): PxPlan {
    var reason = PX_OK;
    if (!valid || !oracle_request_live(echo.sentAt, blockchain.now()) || !verdict_exit(evidence, blockchain.now())) { reason = PX_ORACLE; }
    if (old.size == 0 || old.gen != echo.gen) { reason = PX_STALE; }
    if (b.settlements.exists(key)) { reason = PX_BUSY; }
    return reason == PX_OK ? px_plan_liquidate(params, old, index, evidence.short as coins, peers.launchPools.exists(market.pool)) : px_refuse(old, reason);
}
// A liquidation discovered by activity, separate from the targeted path: it owes the owner's remainder instead of
// pushing a transfer, so one funded activity job covers it, and its liquidator's reward stays in the insurance fund.
// `market`, `params` and `index` are the reply's market after its observation, which this stores.
fun px_sweep_commit(s0: PxStorage, b0: PxBook, ledger0: JettonLedger, peers: PxPeers, market: PxMarket, params: PxParams, index: int128,
    echo: PxEcho, queryId: uint64, evidence: Evidence, valid: bool, value: coins, key: uint256) {
    var s = s0; var b = b0; var ledger = ledger0;
    val old = b.position(key);
    val plan = px_liquidation_plan(b, peers, market, params, index, echo, evidence, valid, key, old); var reason = plan.status;
    // A pending increase cannot shield its position: the liquidation removes it, as a targeted one does. Its deposit
    // joins the owner's remainder in one debt, so this commit still pushes no transfer, and the escrow the engine holds
    // for it returns (px_liquidate_commit).
    val found = b.pendings.get(key); var pending: PxPending? = null; if (found.isFound) { pending = found.loadValue().load(); }
    val owed = plan.payout + (pending == null ? 0 as coins : pending!.deposit);
    if (reason == PX_OK && owed > 0 && !ledger.owedCanCredit(0, owed)) { reason = PX_CAPACITY; }
    if (value < px_sweep_commit_value(ledger) + rv_settlement_surcharge(echo.payer) || b.nextNonce == (1 << 64) - 1) { reason = PX_FUNDING; }
    if (reason != PX_OK) {
        b.put_market(echo.marketId, market);
        s.book = b.toCell(); s.save(); px_reserve(value, 0); px_event(8, reason, echo.owner, echo.marketId, queryId, px_refuse(old, reason), old); px_return(echo.payer); return;
    }
    val (_, paid) = px_liquidation_commit(mutate b, peers, ledger, key, echo.owner, echo.payer, echo.marketId, market, params, queryId, old, plan, false,
        pending != null, pending == null ? 0 as coins : pending!.notional);
    val release = pending == null ? 0 as coins : px_liquidated_pending(mutate b, key, pending!, old);
    // Reason 6 is this event's kind: a liquidation remainder.
    // The commit's funding check set the full opening aside.
    if (owed > 0) { assert (ledger.owedCredit(0, echo.owner, owed, queryId, 0, null, 6, jetton_owed_open_value(0, 1))) throw ERR_JETTON_DEST; s.setLedger(ledger); }
    s.book = b.toCell(); s.save(); px_reserve(value, -release);
    px_liquidation_event(echo.owner, echo.marketId, queryId, plan, old, 0, paid); px_return(echo.payer);
}
// A liquidation anyone requested (PLIQ). One transfer returns a pending increase's deposit together with the owner's
// remainder. The order's native escrow returns as the engine holds it in every state of a two-step entry: whole before
// its completion and after its fill, only `hold` while its completion is out, whose reply then finds no order and
// returns the rest to the owner, as an outstanding acceptance reply or reservation answer returns its own value. The
// order's admission notional leaves in the liquidation's market update and the absolute settlement target, sent after any
// reservation, overrides it at RiskVault, so no later reply, PXFI or PEXO finds anything to pay. The liquidator's
// reward is a second transfer when the engine can pay that address and the attachment funds its leg
// (px_liquidate_value); otherwise it stays in the insurance fund.
fun px_liquidate_commit(s0: PxStorage, b0: PxBook, ledger: JettonLedger, peers: PxPeers, market: PxMarket, params: PxParams, index: int128,
    echo: PxEcho, queryId: uint64, evidence: Evidence, valid: bool, value: coins, key: uint256) {
    var s = s0; var b = b0;
    val old = b.position(key);
    val plan = px_liquidation_plan(b, peers, market, params, index, echo, evidence, valid, key, old); var reason = plan.status;
    val found = b.pendings.get(key); var pending: PxPending? = null; if (found.isFound) { pending = found.loadValue().load(); }
    val leg = px_leg(ledger);
    val base = px_commit_value_leg(ledger, leg) + rv_settlement_surcharge(echo.payer) + (pending == null ? 0 as coins : calculateForwardFee(BASECHAIN, 2500, 4));
    if (value < base || b.nextNonce == (1 << 64) - 1) { reason = PX_FUNDING; }
    if (reason != PX_OK) {
        b.put_market(echo.marketId, market);
        s.book = b.toCell(); s.save(); px_reserve(value, 0); px_event(8, reason, echo.owner, echo.marketId, queryId, px_refuse(old, reason), old); px_return(echo.payer); return;
    }
    val toPayer = plan.reward > 0 && value >= base + leg && ledger.canPay(echo.payer);
    val (reward, paid) = px_liquidation_commit(mutate b, peers, ledger, key, echo.owner, echo.payer, echo.marketId, market, params, queryId, old, plan, toPayer,
        pending != null, pending == null ? 0 as coins : pending!.notional);
    var release: coins = 0; var owed = plan.payout;
    if (pending != null) { release = px_liquidated_pending(mutate b, key, pending!, old); owed += pending!.deposit; }
    px_pay(ledger, echo.owner, owed, queryId, leg);
    px_pay(ledger, echo.payer, reward, queryId, leg);
    s.book = b.toCell(); s.dispatch(owed + reward); s.save(); px_reserve(value, -release);
    px_liquidation_event(echo.owner, echo.marketId, queryId, plan, old, reward, paid); px_return(echo.payer);
}
// The reply to a completion (echo kind FILL). Historical evidence for exactly the order's fill second fills it at that
// second's short window, adjusted for size, and the reservation follows at that price whatever the current price is. A
// first uncovered window moves the fill one window later and keeps the returned escrow for it; a second voids the order.
//
// An accepted order is a commitment by both sides. The controller's level, the open-interest caps, the position cap and
// the fund's target were checked at the acceptance and its share of each is held until the order ends, so nothing that
// happens to the controller, the caps or other orders in between refuses it here. A trader who has seen the window thus
// has no such refusal to bring about, which is why those that are left cost nothing (the void charge is for an uncovered
// window, and in px_due_act for an order nobody completed in reach):
//  - LIMIT, MARGIN, CAP (under the least notional), LIQUIDATABLE, FUNDING: the fill's price against the order's own
//    limit, deposit and position, which the trader fixed before the window. A limit gives up the fills beyond it, a
//    deposit with nothing to spare those whose price rose, an order of the least notional those whose price fell. The
//    margin stays required because the level does: a rise of the price would otherwise open a position above it.
//  - ORACLE, BUSY, FUNDING for the reply's value, STALE, CAPACITY for a full settlement journal: a late or malformed
//    reply, governance's pause, network prices, or the engine's own state. The protocol failed the order.
//  - CAPACITY on a listed market: the fill's notional exceeds what the order reserved and the listed cap has no room
//    for the excess. On a governance market the caps give way to that difference, a price move of one window. A lister
//    sets his own price: his order, accepted small on a large deposit, could fill at many times its notional.
// RiskVault can still refuse the reservation (CAP, px_target_answer) when its bucket's free capital is gone.
fun px_fill_reply(s0: PxStorage, b0: PxBook, ledger: JettonLedger, peers: PxPeers, market0: PxMarket, params: PxParams, echo: PxEcho,
    queryId: uint64, evidence: Evidence, valid: bool, value: coins, key: uint256) {
    var s = s0; var b = b0; var market = market0;
    val found = b.pendings.get(key);
    if (!found.isFound) { s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(echo.owner); return; }
    val p = found.loadValue().load();
    // Only the completion in flight matches: a duplicate, a replay or the reply to an earlier round fills nothing.
    if (p.nonce != echo.nonce || p.sentAt == 0 || p.sentAt != echo.sentAt || p.queryId != queryId || p.reservation != null) {
        s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(echo.owner); return;
    }
    val (answers, covered) = px_fill_evidence(evidence, p.fillAt);
    var reason = valid && answers && oracle_request_live(echo.sentAt, blockchain.now()) ? PX_OK : PX_ORACLE;
    if (reason == PX_OK && !covered && !p.retried) {
        var next = p; next.retried = true; next.fillAt += PX_FILL_RETRY; next.sentAt = 0;
        val keep = max(value - calculateGasFee(BASECHAIN, PX_HANDLER_GAS) - calculateForwardFee(BASECHAIN, 2000, 4), 0);
        next.kept = p.kept + keep; b.nativeKept += keep; b.pendings.set(key, next.toCell());
        px_fill_late(mutate b, mutate market, p, echo, reason);
        s.book = b.toCell(); s.save(); px_reserve(value, keep); px_return(p.owner); return;
    }
    if (reason == PX_OK && !covered) { reason = PX_VOID; }
    if (reason == PX_OK && (b.settlements.exists(key) || s.gate.withdrawalsOnly)) { reason = PX_BUSY; }
    // The position pays funding from this second: its price is fixed here, and the engine processes the fill here, while
    // `fillAt` may lie hours back. The market accrues to the same second, so later observations continue from the index
    // the position starts at, and the commit plans at the same index and so on the same margin.
    val price = evidence.short as coins; val funding = px_accrue(market.funding.load(), blockchain.now());
    val plan = reason == PX_OK ? px_pending_plan(b, peers, p, funding.index, price, price, false) : px_refuse(b.position(key), reason);
    if (plan.status != PX_OK) { reason = plan.status; }
    val excess = plan.notionalDelta - p.notional;
    if (reason == PX_OK && (!b.has_commit_space(key) || (p.marketId >= PX_LISTED_FIRST && excess > 0 && !b.venues.load().listed_admits(excess)))) { reason = PX_CAPACITY; }
    if (reason == PX_OK && value < calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + px_rv_send()) { reason = PX_FUNDING; }
    px_fill_late(mutate b, mutate market, p, echo, reason);
    if (reason != PX_OK) {
        px_finish_reject(s, b, ledger, key, p, value, false, reason, reason == PX_VOID ? px_void_charge(b, p) : 0); return;
    }
    val old = b.position(key);
    var filled = p; filled.notional = plan.notionalDelta as coins;
    filled.reservation = PxReservation {servedAt: evidence.servedAt, price, index: funding.index, basisNotional: old.entryNotional, basisReserved: old.counterparty.load().reserved,
        targetNotional: plan.position.entryNotional, targetReserved: plan.position.counterparty.load().reserved}.toCell();
    // The reservation leg carries its quote; the rest of the returned escrow stays with the order until it ends.
    val keep = value - calculateGasFee(BASECHAIN, PX_HANDLER_GAS) - px_rv_send();
    filled.kept = p.kept + keep; b.nativeKept += keep; b.pendings.set(key, filled.toCell());
    market.funding = funding.toCell();
    b.put_totals(p.marketId, market, plan.position.level, plan.position.size > 0, 0, excess, 0);
    s.book = b.toCell(); s.save(); px_reserve(value, keep);
    createMessage({bounce: BounceMode.RichBounce, value: 0, dest: peers.riskVault,
        body: RvTarget {actionId: p.nonce, bucketId: peers.riskBucketId, positionId: key,
            notional: plan.position.entryNotional, reserved: plan.position.counterparty.load().reserved, excessTo: p.owner}}).send(SEND_MODE_CARRY_ALL_BALANCE);
}
// A due fill not completed within PX_FILL_GRACE of its fill second is a liveness failure of the order's market: a
// completion that left after the grace, or a reply refused for the oracle after it, which ends the order unfilled as
// the expiry of a lost reply would.
fun px_fill_late(mutate b: PxBook, mutate market: PxMarket, p: PxPending, echo: PxEcho, reason: int) {
    if (echo.sentAt > p.fillAt + PX_FILL_GRACE || (reason == PX_ORACLE && blockchain.now() > p.fillAt + PX_FILL_GRACE)) {
        market.risk = px_risk_fail_logged(p.marketId, market.risk.load(), PX_FAIL_FILL, blockchain.now()).toCell(); b.put_market(p.marketId, market);
    }
}
fun px_oracle_result(sender: address, value: coins, body: slice) {
    assert (body.remainingBitsCount() == 96 && body.remainingRefsCount() == 2) throw 9039;
    val reply = OracleResult.fromSlice(body); val decoded = px_echo_decode(reply.echo);
    if (decoded == null) { val listing = px_list_echo_decode(reply.echo); assert (listing != null) throw 9039; px_list_reply(sender, value, reply, listing!); return; }
    val echo = decoded!;
    var s = PxStorage.load(); var b = s.book.load(); val v = lazy b.venues.load(); val entry = v.markets.get(echo.marketId);
    assert (entry.isFound) throw 9039;
    var market = entry.loadValue().load(); assert (market.pool == sender) throw 9039;
    var ledger = s.ledger(); val peers = s.peers.load();
    val (valid, evidence) = evidence_decode(reply.evidence);
    val params = market.params.load(); var funding = market.funding.load();
    if (valid) { funding = px_observe(funding, params, evidence, blockchain.now()); market.funding = funding.toCell(); }
    // Every reply from the market's pool is evidence for its controller: a sample of the price, or an unpriced reply.
    // Liquidation commits only report an unpriced reply (px_risk_on_reply). A completion's reply (FILL) answers a past
    // second by design and is neither: an uncovered window is the order's retry or void (px_fill_reply). A reply that
    // does not decode is unpriced, so every reply stores the market: its funding observation or its failure.
    val fill = echo.kind == PX_ECHO_FILL;
    val sample = (echo.kind != PX_ECHO_LIQUIDATE) & (echo.kind != PX_ECHO_SWEEP) & !fill;
    if (!fill) {
        val risk = px_risk_on_reply(market.risk, market.params, reply.evidence, blockchain.now(), sample, echo.marketId, b.fund, b.venues, market.totals);
        if (risk != null) { market.risk = risk; }
    }
    // A liquidation's reply stores the market once, with its commit (px_liquidation_commit) or its refusal.
    val liquidation = (echo.kind == PX_ECHO_LIQUIDATE) | (echo.kind == PX_ECHO_SWEEP);
    if (!liquidation) { b.put_market(echo.marketId, market); }
    val key = px_position_key(echo.owner, echo.marketId);
    if (echo.kind == PX_ECHO_PENDING) {
        val found = b.pendings.get(key);
        if (!found.isFound) { s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(echo.owner); return; }
        val p = found.loadValue().load();
        if (p.nonce != echo.nonce || p.requestedAt != echo.sentAt || p.queryId != reply.queryId || p.fillAt != 0 || p.reservation != null) {
            s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(echo.owner); return;
        }
        // A bounded pass of the liveness scan at the forced price (px_unsafe) comes first, so that a position left
        // unliquidated closes new risk even when no sweep runs, this admission included.
        if (valid && oracle_request_live(echo.sentAt, blockchain.now()) && verdict_exit(evidence, blockchain.now())) {
            val (_, _, cursor, scanned) = px_unsafe(b, echo.marketId, params, funding.index, evidence.short as coins, funding.sweepFrom,
                peers.launchPools.exists(market.pool), market.risk.load(), PX_ADMIT_SPAN);
            funding.sweepFrom = cursor; market.funding = funding.toCell(); market.risk = scanned.toCell(); b.put_market(echo.marketId, market);
        }
        // Accept: rule A, the order planned at the current price with its limit, the controller's level, a slot under the
        // position cap, the admission budget and the capacity rule, each with every accepted order counted. What is
        // checked here is reserved here and not asked again (px_fill_reply). Nothing trades at this price; the order
        // fills at the short window that ends PX_FILL_DELAY seconds after it.
        var reason = PX_OK;
        if (!valid || !oracle_request_live(echo.sentAt, blockchain.now()) || !verdict_admission(evidence, blockchain.now())) { reason = PX_ORACLE; }
        if (b.settlements.exists(key) || s.gate.withdrawalsOnly) { reason = PX_BUSY; }
        val plan = reason == PX_OK ? px_pending_plan(b, peers, p, funding.index, evidence.spot as coins, evidence.short as coins, true) : px_refuse(b.position(key), reason);
        if (plan.status != PX_OK) { reason = plan.status; }
        if (reason == PX_OK && p.terms.load().level > px_risk_allowed(market.risk.load(), params, blockchain.now())) { reason = PX_LEVEL; }
        val totals = market.totals.load();
        if (reason == PX_OK && ((p.kind == 1 && b.positionCount + b.venues.load().acceptedOpens >= PX_POSITION_CAP)
            || !b.budget_admits(p.marketId, totals, params, plan.notionalDelta) || !b.has_commit_space(key)
            || !px_depth_admits(evidence, params, totals, plan.position.size, plan.position.entryNotional, plan.notionalDelta)
            || !b.fund_admits(totals, params, plan.position.level, plan.position.size > 0, plan.notionalDelta))) { reason = PX_CAPACITY; }
        if (reason == PX_OK && value < calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + calculateForwardFee(BASECHAIN, 2500, 4)) { reason = PX_FUNDING; }
        if (reason != PX_OK) { px_finish_reject(s, b, ledger, key, p, value, false, reason, 0); return; }
        var accepted = p; accepted.fillAt = (evidence.servedAt + PX_FILL_DELAY) as uint32; accepted.notional = plan.notionalDelta as coins;
        b.pendings.set(key, accepted.toCell());
        b.put_totals(p.marketId, market, plan.position.level, plan.position.size > 0, 0, plan.notionalDelta, 0, p.kind == 1 ? 1 : 0);
        s.book = b.toCell(); s.save();
        px_reserve(value, 0); px_return(p.owner);
        return;
    }
    if (echo.kind == PX_ECHO_FILL) { px_fill_reply(s, b, ledger, peers, market, params, echo, reply.queryId, evidence, valid, value, key); return; }
    if (echo.kind == PX_ECHO_REFRESH) {
        var holder: PxHolder? = null; var gen: uint64 = 0;
        if (valid && value >= px_sweep_value(ledger) + rv_settlement_surcharge(echo.payer) && oracle_request_live(echo.sentAt, blockchain.now()) && verdict_exit(evidence, blockchain.now())) {
            var cursor: uint256 = 0; var risk = market.risk.load();
            (holder, gen, cursor, risk) = px_unsafe(b, echo.marketId, params, funding.index, evidence.short as coins, funding.sweepFrom, peers.launchPools.exists(market.pool), risk, PX_SWEEP_SPAN);
            funding.sweepFrom = cursor; market.funding = funding.toCell(); market.risk = risk.toCell(); b.put_market(echo.marketId, market);
        }
        s.book = b.toCell(); s.save();
        // A fresh query re-prices; the reply re-checks generation, lock and admission before commit.
        if (holder != null) {
            var next = px_echo(PX_ECHO_SWEEP, echo.marketId, holder!.owner); next.payer = echo.payer; next.gen = gen;
            px_reserve(value, 0); px_query(market.pool, reply.queryId, next, SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL); return;
        }
        random.initializeBy(blockchain.logicalTime());
        // Risk first; an action with nothing unsafe resumes one settlement or owed remainder instead.
        if (px_resume(mutate s, b, peers, ledger, echo.payer, value, PX_SWEEP_GAS)) { return; }
        px_reserve(value, 0); px_return(echo.payer); return;
    }
    if (echo.kind == PX_ECHO_SWEEP) { px_sweep_commit(s, b, ledger, peers, market, params, funding.index, echo, reply.queryId, evidence, valid, value, key); return; }
    // A pool that stopped pricing would hold its positions for good, and with them the shared caps. Once it has been
    // seen unpriced for PX_RECLAIM_IDLE with no priced reply in between, and still answers unpriced now, PLIQ settles the
    // position it names instead: a voluntary close in full at the market's last priced observation, which nobody can move
    // any more, for its owner and paid by the sender.
    val windDown = echo.kind == PX_ECHO_LIQUIDATE && valid && !oracle_priced(evidence, blockchain.now()) && oracle_fresh(evidence, blockchain.now())
        && px_unpriced_for(market.risk, PX_RECLAIM_IDLE);
    if (echo.kind == PX_ECHO_LIQUIDATE && !windDown) { px_liquidate_commit(s, b, ledger, peers, market, params, funding.index, echo, reply.queryId, evidence, valid, value, key); return; }
    if (windDown) { b.put_market(echo.marketId, market); }
    val old = b.position(key); var reason = PX_OK;
    if (!windDown && (!valid || !oracle_request_live(echo.sentAt, blockchain.now()) || !(echo.kind == PX_ECHO_REMOVE ? verdict_admission(evidence, blockchain.now()) : verdict_exit(evidence, blockchain.now())))) { reason = PX_ORACLE; }
    if (old.size == 0 || old.gen != echo.gen || (!windDown && blockchain.now() > echo.deadline)) { reason = PX_STALE; }
    if (b.settlements.exists(key) || b.pendings.exists(key)) { reason = PX_BUSY; }
    val kind = echo.kind == PX_ECHO_FUNDING ? 3 : 1;
    val launchPool = peers.launchPools.exists(market.pool);
    val forced = windDown ? market.risk.load().observedPrice : evidence.short as coins;
    val price = windDown ? forced : verdict_fill(evidence, echo.kind == PX_ECHO_REMOVE ? old.size > 0 : old.size < 0) as coins;
    val limit = windDown ? (old.size > 0 ? 1 : PX_COINS_LIMIT - 1) as coins : echo.limit;
    val plan = reason == PX_OK ? (echo.kind == PX_ECHO_REMOVE
        ? px_plan_remove(params, old, funding.index, echo.size as coins, price, forced, launchPool)
        : px_plan_close(params, old, funding.index, echo.size, price, forced, limit, kind, b.fees().at(old.level), launchPool)) : px_refuse(old, reason);
    if (plan.status != PX_OK) { reason = plan.status; }
    val leg = px_leg(ledger);
    if (value < px_commit_value_leg(ledger, leg) + rv_settlement_surcharge(echo.payer) + activity_pool_cost() || b.nextNonce == (1 << 64) - 1) { reason = PX_FUNDING; }
    if (reason != PX_OK) {
        s.book = b.toCell(); s.save(); px_reserve(value, 0); px_event(8, reason, echo.owner, echo.marketId, reply.queryId, px_refuse(old, reason), old); px_return(echo.payer); return;
    }
    px_close_commit(mutate b, peers, ledger, key, echo.owner, echo.payer, echo.marketId, reply.queryId, old, plan, leg);
    s.book = b.toCell(); s.dispatch(plan.payout); s.save(); px_reserve(value, 0);
    px_event(echo.kind == PX_ECHO_REMOVE ? 4 : kind == 3 ? 7 : 5, 0, echo.owner, echo.marketId, reply.queryId, plan, old);
    px_activity(peers, echo.owner); px_return(echo.payer);
}
fun px_target_answer(sender: address, value: coins, body: slice) {
    var s = PxStorage.load(); val peers = s.peers.load(); assert (sender == peers.riskVault) throw ERR_RISK_VAULT;
    val msg = RvTargetAnswer.fromSlice(body); var b = s.book.load(); val found = b.pendings.get(msg.positionId);
    // An answer that settles no pending admission (a release, a resync, or a reservation that a liquidation or an
    // expiry overtook) returns its value to the payer its target named.
    if (msg.bucketId != peers.riskBucketId || !found.isFound) { px_reserve(value, 0); px_return(msg.excessTo); return; }
    val p = found.loadValue().load(); if (p.nonce != msg.actionId || p.reservation == null) { px_reserve(value, 0); px_return(msg.excessTo); return; }
    val r = p.reservation!.load(); val old = b.position(msg.positionId); val ledger = s.ledger();
    var reason = PX_OK;
    if (msg.status != RV_TARGET_APPLIED || msg.notional != r.targetNotional || msg.reserved != r.targetReserved) { reason = PX_CAP; }
    if (s.gate.withdrawalsOnly || b.settlements.exists(msg.positionId)) { reason = PX_BUSY; }
    val late = blockchain.now() - r.servedAt > 60;
    if (late || old.entryNotional != r.basisNotional || old.counterparty.load().reserved != r.basisReserved) { reason = PX_STALE; }
    if (reason == PX_OK && !b.has_commit_space(msg.positionId)) { reason = PX_CAPACITY; }
    val plan = reason == PX_OK ? px_pending_plan(b, peers, p, r.index, r.price, r.price, false) : px_refuse(old, reason);
    if (plan.status != PX_OK) { reason = plan.status; }
    val market = b.market(p.marketId);
    // A refused plan keeps the old position, so only an accepted plan is compared with the reserved target.
    if (reason == PX_OK && (plan.position.entryNotional != r.targetNotional || plan.position.counterparty.load().reserved != r.targetReserved)) { reason = PX_CAP; }
    if (value < calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + calculateForwardFee(BASECHAIN, 2500, 4) + activity_pool_cost()) { reason = PX_FUNDING; }
    if (reason != PX_OK) {
        // An answer that outlived its reservation ends the order unfilled, as the expiry of a lost answer would.
        if (late && blockchain.now() > p.fillAt + PX_FILL_GRACE) {
            var failed = market; failed.risk = px_risk_fail_logged(p.marketId, market.risk.load(), PX_FAIL_FILL, blockchain.now()).toCell(); b.put_market(p.marketId, failed);
        }
        px_finish_reject(s, b, ledger, msg.positionId, p, value, msg.status == RV_TARGET_APPLIED, reason, 0);
        return;
    }
    var committed = plan; if (old.size == 0) { committed.position.holder = PxHolder { owner: p.owner, marketId: p.marketId }.toCell(); }
    b.drop_pending(msg.positionId, p); b.apply_plan(msg.positionId, old, committed, p.marketId);
    s.book = b.toCell(); s.save(); px_reserve(value, -p.kept); px_event(p.kind == 1 ? 1 : 2, 0, p.owner, p.marketId, p.queryId, plan, old);
    px_activity(peers, p.owner); px_return(p.owner);
}

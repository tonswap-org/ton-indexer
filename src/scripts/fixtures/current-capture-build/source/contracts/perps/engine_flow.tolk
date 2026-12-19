tolk 1.5.0
import "engine_types"
import "engine_state"
import "engine_math"
import "engine_commit"
import "native_budget"
import "engine_echo"
import "engine_messages"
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

fun px_kept(ledger: JettonLedger): coins { return px_leg(ledger) + calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + px_rv_target_value(); }
fun px_commit_value(ledger: JettonLedger): coins { return px_commit_value_leg(ledger, px_leg(ledger)); }
fun px_commit_value_leg(ledger: JettonLedger, leg: coins): coins {
    return calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + leg + px_rv_settle_value(ledger) + calculateForwardFee(BASECHAIN, 5000, 8);
}
// Every committed customer action forwards one priced activity notice to the fee sink. Owners are
// basechain; a liquidation is the liquidator's risk action and has no gas left for a notice.
fun px_activity(peers: PxPeers, owner: address) { pool_send_activity(peers.feeSink, owner); }
fun px_open_value(ledger: JettonLedger): coins {
    return calculateGasFee(BASECHAIN, PX_HANDLER_GAS * 2) + px_kept(ledger) + oracle_min_forward()
        + px_rv_target_value() + 4 * calculateForwardFee(BASECHAIN, 2000, 4) + activity_pool_cost();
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
// Evaluates at most PX_SWEEP_SPAN live positions from the market's persisted cursor, wrapping once,
// and returns the cursor after the last key it evaluated. Every position is reached within
// ceil(PX_POSITION_CAP / PX_SWEEP_SPAN) funded actions of its market.
fun px_unsafe(b: PxBook, marketId: uint32, params: PxParams, index: int128, forced: coins, from: uint256, launchPool: bool): (PxHolder?, uint64, uint256) {
    var it = b.positions.findKeyGreaterOrEqual(from); var wrapped = false; var n = 0; var next = from;
    while (n < PX_SWEEP_SPAN) {
        if (!it.isFound) { if (wrapped) { return (null, 0, next); } wrapped = true; it = b.positions.findFirst(); continue; }
        val key = it.getKey(); if (wrapped && key >= from) { return (null, 0, next); }
        next = key == 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff ? 0 : (key + 1) as uint256;
        val pos = it.loadValue().load();
        if (pos.holder != null) {
            val holder = pos.holder!.load();
            if (holder.marketId == marketId) {
                val (funded, _, debt) = px_fund(pos, index);
                if (px_force_eligible(launchPool, params, funded, forced, debt) && !b.settlements.exists(key)) { return (holder, pos.gen, next); }
            }
        }
        it = b.positions.iterateNext(it); n += 1;
    }
    return (null, 0, next);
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
fun px_overdue(b: PxBook): (uint256, PxPending?) {
    val start = random.uint256(); var it = b.pendings.findKeyGreaterOrEqual(start); var wrapped = false; var n = 0;
    while (n < PX_EXPIRY_SCAN) {
        if (!it.isFound) { if (wrapped) { return (0, null); } wrapped = true; it = b.pendings.findFirst(); continue; }
        val key = it.getKey(); if (wrapped && key >= start) { return (0, null); }
        val p = it.loadValue().load();
        // The same windows as PEXO: never overlap a still-committable reservation.
        if (blockchain.now() >= p.requestedAt + 60 && (p.reservation == null || blockchain.now() > p.reservation!.load().servedAt + 60)) { return (key, p); }
        it = b.pendings.iterateNext(it); n += 1;
    }
    return (0, null);
}
fun px_margin_value(): coins { return calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + activity_pool_cost(); }
fun px_exit_value(ledger: JettonLedger): coins {
    return calculateGasFee(BASECHAIN, 100000) + oracle_min_forward() + px_commit_value(ledger)
        + calculateForwardFee(BASECHAIN, 2000, 4);
}
fun px_refund(): JettonRefund {
    return {forwardGram: 0, payload: null, payloadBits: 0, payloadCells: 0, plain: true, keep: 0, spent: 0,
        bounceGas: PX_BOUNCE_GAS, tailGas: JETTON_REFUND_TAIL_GAS, owe: true};
}
fun px_echo(kind: int, marketId: uint32, owner: address): PxEcho {
    return {kind, marketId, sentAt: blockchain.now(), owner, payer: owner, nonce: 0, gen: 0, deadline: 0, size: 0, limit: 0};
}
fun px_query(pool: address, queryId: uint64, e: PxEcho, mode: int) {
    createMessage({bounce: BounceMode.RichBounce, value: 0, dest: pool,
        body: OracleQuery {queryId, at: 0, echo: px_echo_cell(e)}}).send(mode);
}
fun px_request_status(s: PxStorage, b: PxBook, ledger: JettonLedger, owner: address, cmd: PxCommand, deposit: coins): int {
    val found = b.venues.load().markets.get(cmd.marketId);
    if (!found.isFound || !ledger.canPay(owner) || !ledger.coreReady() || blockchain.now() > cmd.deadline) { return PX_BAD_TERMS; }
    val key = px_position_key(owner, cmd.marketId); val pos = b.position(key);
    if (cmd.kind == 1 ? pos.size != 0 : pos.size == 0 || pos.gen != cmd.gen) { return PX_STALE; }
    if (cmd.kind == 4) { return deposit > 0 ? PX_OK : PX_BAD_TERMS; }
    if (b.pendings.exists(key) || b.settlements.exists(key)) { return PX_BUSY; }
    if (cmd.kind == 1 || cmd.kind == 2) {
        if (s.gate.withdrawalsOnly) { return PX_BUSY; }
        if (cmd.size == 0 || cmd.size == -(1 << 127) || cmd.limit == 0 || (cmd.kind == 1 && deposit == 0)
            || (cmd.kind == 2 && (cmd.size > 0) != (pos.size > 0))) { return PX_BAD_TERMS; }
        if (cmd.kind == 1 && (cmd.leverage < 1 || cmd.leverage > found.loadValue().load().params.load().maxLeverageBps)) { return PX_BAD_TERMS; }
    }
    if (cmd.kind == 3 && (cmd.amount == 0 || cmd.amount > pos.margin || deposit != 0)) { return PX_BAD_TERMS; }
    if (cmd.kind <= 2 && !b.has_admission_space(key)) { return PX_CAPACITY; }
    if (cmd.kind == 5 && (cmd.limit == 0 || (cmd.size != 0 && ((cmd.size > 0) != (pos.size > 0) || abs(cmd.size) > abs(pos.size))))) { return PX_BAD_TERMS; }
    return b.nextNonce < (1 << 64) - 2 ? PX_OK : PX_CAPACITY;
}
fun px_begin(mutate b: PxBook, ledger: JettonLedger, owner: address, cmd: PxCommand, deposit: coins): coins {
    val key = px_position_key(owner, cmd.marketId); val market = b.market(cmd.marketId); val nonce = b.fresh_nonce();
    val kept = px_kept(ledger);
    val terms = PxTerms {gen: cmd.kind == 1 ? nonce : cmd.gen, deadline: cmd.deadline, size: cmd.size, limit: cmd.limit,
        leverage: cmd.kind == 1 ? cmd.leverage : market.params.load().maxLeverageBps};
    b.add_pending(key, {owner, marketId: cmd.marketId, queryId: cmd.queryId, nonce, requestedAt: blockchain.now(), kind: cmd.kind,
        deposit, kept, terms: terms.toCell(), reservation: null});
    return kept;
}
fun px_pending_plan(b: PxBook, peers: PxPeers, p: PxPending, price: coins, forcedPrice: coins): PxPlan {
    val market = b.market(p.marketId); val terms = p.terms.load(); val old = b.position(px_position_key(p.owner, p.marketId));
    if (blockchain.now() > terms.deadline || (p.kind == 1 ? old.size != 0 : old.size == 0 || old.gen != terms.gen)) { return px_refuse(old, PX_STALE); }
    return px_plan_open(market.params.load(), old, market.funding.load().index, terms.size, p.deposit, price, forcedPrice,
        terms.limit, terms.leverage, b.feeBps, terms.gen, peers.launchPools.exists(market.pool));
}
// What a rejection sends: the deposit leg, any release, and its event and change.
fun px_reject_sends(leg: coins, release: bool): coins {
    return leg + (release ? px_rv_target_value() : 0 as coins) + calculateForwardFee(BASECHAIN, 2500, 4);
}
// Carries out a rejection its caller has funded; `leg` is zero for a record without a deposit.
// `returnUnused`: the attachment is the caller's, so the record's escrow pays what this rejection costs (the gas
// measured here, the deposit leg and any release) and the rest goes to its owner here; the caller returns the rest
// of the attachment. Charging the handler budget instead would hand the caller the part of it that was not used.
fun px_reject_funded(mutate b: PxBook, ledger: JettonLedger, peers: PxPeers, key: uint256, p: PxPending,
    release: bool, reason: int, returnUnused: bool, old: PxPosition, leg: coins) {
    val gasFrom = getGasConsumedAtTheMoment();
    b.drop_pending(key, p);
    if (release) {
        createMessage({bounce: BounceMode.RichBounce, value: px_rv_target_value(), dest: peers.riskVault,
            body: RvTarget {actionId: b.fresh_nonce(), bucketId: peers.riskBucketId, positionId: key,
                notional: old.entryNotional, reserved: old.counterparty.load().reserved, excessTo: p.owner}}).send(SEND_MODE_PAY_FEES_SEPARATELY);
    }
    px_pay(ledger, p.owner, p.deposit, p.queryId, leg);
    px_event(8, reason, p.owner, p.marketId, p.queryId, px_refuse(old, reason), old);
    if (returnUnused) {
        val unused = p.kept - px_reject_sends(leg, release) - calculateGasFee(BASECHAIN, getGasConsumedAtTheMoment() - gasFrom);
        if (unused > 0) { createMessage({bounce: BounceMode.NoBounce, value: unused, dest: p.owner, body: createEmptyCell()}).send(SEND_MODE_PAY_FEES_SEPARATELY); }
    }
}
// Rejects when the attachment and the record's escrow fund it; otherwise the record survives for a funded retry.
fun px_reject(mutate b: PxBook, ledger: JettonLedger, peers: PxPeers, key: uint256, p: PxPending,
    value: coins, release: bool, reason: int, returnUnused: bool, old: PxPosition): bool {
    val leg = p.deposit == 0 ? 0 as coins : px_leg(ledger);
    if (value + p.kept < calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + px_reject_sends(leg, release) || (release && b.nextNonce == (1 << 64) - 1)) { return false; }
    px_reject_funded(mutate b, ledger, peers, key, p, release, reason, returnUnused, old, leg);
    return true;
}
fun px_finish_reject(s0: PxStorage, b0: PxBook, ledger: JettonLedger, key: uint256, p: PxPending, value: coins, release: bool, reason: int) {
    var s = s0; var b = b0;
    if (px_reject(mutate b, ledger, s.peers.load(), key, p, value, release, reason, false, b.position(key))) {
        s.book = b.toCell(); s.dispatch(p.deposit); s.save(); px_reserve(value, -p.kept); px_return(p.owner);
    } else { s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(p.owner); }
}
// Separate from the volunteer liquidation path, whose deepest commit has no gas to spare.
fun px_sweep_commit(s0: PxStorage, b0: PxBook, ledger0: JettonLedger, peers: PxPeers, market: PxMarket, echo: PxEcho,
    queryId: uint64, evidence: Evidence, valid: bool, value: coins, key: uint256) {
    var s = s0; var b = b0; var ledger = ledger0;
    val old = b.position(key); var reason = PX_OK;
    if (!valid || !oracle_request_live(echo.sentAt, blockchain.now()) || !verdict_exit(evidence, blockchain.now())) { reason = PX_ORACLE; }
    if (old.size == 0 || old.gen != echo.gen) { reason = PX_STALE; }
    if (b.settlements.exists(key)) { reason = PX_BUSY; }
    var plan = reason == PX_OK ? px_plan_close(market.params.load(), old, market.funding.load().index, 0,
        verdict_fill(evidence, old.size < 0) as coins, evidence.short as coins, 0, 2, b.feeBps, peers.launchPools.exists(market.pool)) : px_refuse(old, reason);
    if (plan.status != PX_OK) { reason = plan.status; }
    // A pending increase cannot shield its position: the liquidation removes it, as a targeted one does. Its deposit
    // joins the owner's remainder in one debt, so this commit still pushes no transfer, and its escrow returns whole.
    val pending = b.pendings.get(key); val remainder = plan.payout;
    val owed = remainder + (pending.isFound ? pending.loadValue().load().deposit : 0 as coins);
    if (reason == PX_OK && owed > 0 && !ledger.owedCanCredit(0, owed)) { reason = PX_CAPACITY; }
    if (value < px_sweep_commit_value(ledger) + rv_settlement_surcharge(echo.payer) || b.nextNonce == (1 << 64) - 1) { reason = PX_FUNDING; }
    if (reason != PX_OK) {
        s.book = b.toCell(); s.save(); px_reserve(value, 0); px_event(8, reason, echo.owner, echo.marketId, queryId, px_refuse(old, reason), old); px_return(echo.payer); return;
    }
    var release: coins = 0;
    if (pending.isFound) {
        val p = pending.loadValue().load(); b.drop_pending(key, p); release = p.kept;
        px_event(8, PX_LIQUIDATABLE, p.owner, p.marketId, p.queryId, px_refuse(old, PX_LIQUIDATABLE), old);
        createMessage({bounce: BounceMode.NoBounce, value: p.kept, dest: p.owner, body: createEmptyCell()}).send(SEND_MODE_IGNORE_ERRORS);
    }
    plan.payout = 0;
    px_close_commit(mutate b, peers, ledger, key, echo.owner, echo.payer, echo.marketId, queryId, old, plan, 0);
    // Reason 6 is this event's kind: a liquidation remainder.
    // The commit's funding check set the full opening aside.
    if (owed > 0) { assert (ledger.owedCredit(0, echo.owner, owed, queryId, 0, null, 6, jetton_owed_open_value(0, 1))) throw ERR_JETTON_DEST; s.setLedger(ledger); }
    s.book = b.toCell(); s.save(); px_reserve(value, -release);
    plan.payout = remainder; px_event(6, 0, echo.owner, echo.marketId, queryId, plan, old); px_return(echo.payer);
}
fun px_oracle_result(sender: address, value: coins, body: slice) {
    assert (body.remainingBitsCount() == 96 && body.remainingRefsCount() == 2) throw 9039;
    val reply = OracleResult.fromSlice(body); val decoded = px_echo_decode(reply.echo);
    assert (decoded != null) throw 9039; val echo = decoded!;
    var s = PxStorage.load(); var b = s.book.load(); val entry = b.venues.load().markets.get(echo.marketId);
    assert (entry.isFound) throw 9039;
    var market = entry.loadValue().load(); assert (market.pool == sender) throw 9039;
    var ledger = s.ledger(); val peers = s.peers.load();
    val (valid, evidence) = evidence_decode(reply.evidence);
    val params = market.params.load(); var funding = market.funding.load();
    if (valid) { funding = px_observe(funding, params, evidence, blockchain.now()); market.funding = funding.toCell(); b.put_market(echo.marketId, market); }
    val key = px_position_key(echo.owner, echo.marketId);
    if (echo.kind == PX_ECHO_PENDING) {
        val found = b.pendings.get(key);
        if (!found.isFound) { s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(echo.owner); return; }
        val p = found.loadValue().load();
        if (p.nonce != echo.nonce || p.requestedAt != echo.sentAt || p.queryId != reply.queryId || p.reservation != null) {
            s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(echo.owner); return;
        }
        var reason = PX_OK;
        if (!valid || !oracle_request_live(echo.sentAt, blockchain.now()) || !verdict_admission(evidence, blockchain.now())) { reason = PX_ORACLE; }
        if (b.settlements.exists(key) || s.gate.withdrawalsOnly) { reason = PX_BUSY; }
        val price = verdict_fill(evidence, p.terms.load().size > 0) as coins;
        val plan = reason == PX_OK ? px_pending_plan(b, peers, p, price, evidence.short as coins) : px_refuse(b.position(key), reason);
        if (plan.status != PX_OK) { reason = plan.status; }
        val totals = market.totals.load();
        if (totals.longOi + totals.shortOi + totals.pending + plan.notionalDelta > params.oiCap || !b.has_commit_space(key)) { reason = PX_CAPACITY; }
        if (value < calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + px_rv_target_value()
            + calculateForwardFee(BASECHAIN, 2500, 4) + activity_pool_cost()) { reason = PX_FUNDING; }
        if (reason != PX_OK) { px_finish_reject(s, b, ledger, key, p, value, false, reason); return; }
        var pending = p; val old = b.position(key);
        pending.reservation = PxReservation {servedAt: evidence.servedAt, oraclePrice: price, forcedPrice: evidence.short as coins, notional: plan.notionalDelta as coins,
            basisNotional: old.entryNotional, basisReserved: old.counterparty.load().reserved,
            targetNotional: plan.position.entryNotional, targetReserved: plan.position.counterparty.load().reserved}.toCell();
        b.pendings.set(key, pending.toCell()); var updated = market.totals.load(); updated.pending += plan.notionalDelta;
        market.totals = updated.toCell(); b.put_market(p.marketId, market); s.book = b.toCell(); s.save();
        createMessage({bounce: BounceMode.RichBounce, value: 0, dest: peers.riskVault,
            body: RvTarget {actionId: p.nonce, bucketId: peers.riskBucketId, positionId: key,
                notional: plan.position.entryNotional, reserved: plan.position.counterparty.load().reserved, excessTo: p.owner}}).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE);
        return;
    }
    if (echo.kind == PX_ECHO_REFRESH) {
        var holder: PxHolder? = null; var gen: uint64 = 0;
        if (valid && value >= px_sweep_value(ledger) + rv_settlement_surcharge(echo.payer) && oracle_request_live(echo.sentAt, blockchain.now()) && verdict_exit(evidence, blockchain.now())) {
            var cursor: uint256 = 0;
            (holder, gen, cursor) = px_unsafe(b, echo.marketId, params, funding.index, evidence.short as coins, funding.sweepFrom, peers.launchPools.exists(market.pool));
            funding.sweepFrom = cursor; market.funding = funding.toCell(); b.put_market(echo.marketId, market);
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
    if (echo.kind == PX_ECHO_SWEEP) { px_sweep_commit(s, b, ledger, peers, market, echo, reply.queryId, evidence, valid, value, key); return; }
    val old = b.position(key); var reason = PX_OK;
    if (!valid || !oracle_request_live(echo.sentAt, blockchain.now()) || !(echo.kind == PX_ECHO_REMOVE ? verdict_admission(evidence, blockchain.now()) : verdict_exit(evidence, blockchain.now()))) { reason = PX_ORACLE; }
    if (old.size == 0 || old.gen != echo.gen || (echo.kind != PX_ECHO_LIQUIDATE && blockchain.now() > echo.deadline)) { reason = PX_STALE; }
    if (b.settlements.exists(key) || (echo.kind != PX_ECHO_LIQUIDATE && b.pendings.exists(key))) { reason = PX_BUSY; }
    val kind = echo.kind == PX_ECHO_LIQUIDATE ? 2 : echo.kind == PX_ECHO_FUNDING ? 3 : 1;
    val launchPool = peers.launchPools.exists(market.pool);
    val plan = reason == PX_OK ? (echo.kind == PX_ECHO_REMOVE
        ? px_plan_remove(params, old, funding.index, echo.size as coins, verdict_fill(evidence, old.size > 0) as coins, evidence.short as coins, launchPool)
        : px_plan_close(params, old, funding.index, echo.size,
        verdict_fill(evidence, old.size < 0) as coins, evidence.short as coins, echo.limit, kind, b.feeBps, launchPool)) : px_refuse(old, reason);
    if (plan.status != PX_OK) { reason = plan.status; }
    var release: coins = 0; var dispatched = plan.payout; var pend: PxPending? = null;
    var extra: coins = 0; val leg = px_leg(ledger);
    if (echo.kind == PX_ECHO_LIQUIDATE) {
        val pending = b.pendings.get(key);
        if (pending.isFound) {
            val p = pending.loadValue().load(); pend = p;
            extra = max(calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + (p.deposit > 0 ? leg : 0 as coins)
                + calculateForwardFee(BASECHAIN, 2500, 4) - p.kept, 0);
        }
    }
    val notice = echo.kind == PX_ECHO_LIQUIDATE ? 0 as coins : activity_pool_cost();
    if (value < px_commit_value_leg(ledger, leg) + rv_settlement_surcharge(echo.payer) + extra + notice || b.nextNonce == (1 << 64) - 1) { reason = PX_FUNDING; }
    if (reason != PX_OK) {
        s.book = b.toCell(); s.save(); px_reserve(value, 0); px_event(8, reason, echo.owner, echo.marketId, reply.queryId, px_refuse(old, reason), old); px_return(echo.payer); return;
    }
    if (pend != null) {
        val p = pend!;
        // `extra` in the funding check above covers this rejection.
        px_reject_funded(mutate b, ledger, peers, key, p, false, PX_LIQUIDATABLE, true, old, p.deposit > 0 ? leg : 0);
        release = p.kept; dispatched += p.deposit;
    }
    px_close_commit(mutate b, peers, ledger, key, echo.owner, echo.payer, echo.marketId, reply.queryId, old, plan, leg);
    s.book = b.toCell(); s.dispatch(dispatched); s.save(); px_reserve(value, -release);
    px_event(echo.kind == PX_ECHO_REMOVE ? 4 : kind == 2 ? 6 : kind == 3 ? 7 : 5, 0, echo.owner, echo.marketId, reply.queryId, plan, old);
    if (notice > 0) { px_activity(peers, echo.owner); } px_return(echo.payer);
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
    if (blockchain.now() - r.servedAt > 60 || old.entryNotional != r.basisNotional || old.counterparty.load().reserved != r.basisReserved) { reason = PX_STALE; }
    if (!b.has_commit_space(msg.positionId) || (old.size == 0 && b.positionCount >= PX_POSITION_CAP)) { reason = PX_CAPACITY; }
    val plan = reason == PX_OK ? px_pending_plan(b, peers, p, r.oraclePrice, r.forcedPrice) : px_refuse(old, reason);
    if (plan.status != PX_OK) { reason = plan.status; }
    val market = b.market(p.marketId); val totals = market.totals.load();
    // A refused plan keeps the old position, so only an accepted plan is compared with the reserved target.
    if (reason == PX_OK && (totals.longOi + totals.shortOi + totals.pending > market.params.load().oiCap || plan.position.entryNotional != r.targetNotional || plan.position.counterparty.load().reserved != r.targetReserved)) { reason = PX_CAP; }
    if (value < calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + calculateForwardFee(BASECHAIN, 2500, 4) + activity_pool_cost()) { reason = PX_FUNDING; }
    if (reason != PX_OK) { px_finish_reject(s, b, ledger, msg.positionId, p, value, msg.status == RV_TARGET_APPLIED, reason); return; }
    var committed = plan; if (old.size == 0) { committed.position.holder = PxHolder { owner: p.owner, marketId: p.marketId }.toCell(); }
    b.drop_pending(msg.positionId, p); b.apply_plan(msg.positionId, old, committed, p.marketId);
    s.book = b.toCell(); s.save(); px_reserve(value, -p.kept); px_event(p.kind == 1 ? 1 : 2, 0, p.owner, p.marketId, p.queryId, plan, old);
    px_activity(peers, p.owner); px_return(p.owner);
}

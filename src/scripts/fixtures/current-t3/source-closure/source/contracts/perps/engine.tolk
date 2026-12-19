tolk 1.5.0
import "@gen/op/tep";
import "@gen/op/jetton"
import "@gen/op/oracle"
import "@gen/op/perps"
import "@gen/op/risk"
import "engine_types"
import "engine_state"
import "engine_math"
import "engine_commit"
import "native_budget"
import "engine_echo"
import "engine_messages"
import "engine_flow"
import "engine_recovery"
import "../shared/jetton/holder_recovery"
import "../t3/recovery_types"
import "../t3/receipt_tree"
import "@gen/op/t3"
import "../shared/governance/module_gate"
import "../shared/jetton/jetton_slots"
import "../shared/jetton/jetton_quotes"
import "../shared/jetton/owed_types"
import "../shared/jetton/tep74_codec"
import "../shared/jetton/tep89_codec"
import "../shared/jetton/jetton_sweep"
import "../shared/risk/counterparty"
import "../shared/risk/change_box"
import "../shared/risk/settle"
import "../shared/oracle/evidence"
import "../shared/utils/rich_bounce"
import "../shared/utils/error_codes"
import "../treasury/fee_router_quote"
import "../shared/platform_activity"
import "@stdlib/gas-payments"
import "@stdlib/exotic-cells"

fun px_is_peer(s: PxStorage, a: address): bool {
    val p = s.peers.load(); if (a == s.gate.governance || a == p.feeSink || a == p.riskVault || a == p.treasury) { return true; }
    var e = s.book.load().venues.load().markets.findFirst();
    while (e.isFound) { if (a == e.loadValue().load().pool) { return true; } e = s.book.load().venues.load().markets.iterateNext(e); }
    return false;
}
fun px_collection_forward(ledger: JettonLedger,op:int): coins {
    if (op == OP_HOLDER_FEE_SWEEP || op == OP_PX_COLLECT_FEE) { return fee_router_min_forward(); }
    val handling = ledger.refundFloor(0, px_refund(), 40000);
    return op == OP_PX_FLUSH ? handling + activity_pool_cost() : handling;
}
fun px_min_value(ledger: JettonLedger, op: int): coins {
    if (op == OP_DISCOVER_WALLETS) { return ledger.minDiscover() + calculateForwardFee(BASECHAIN, 1000, 2); }
    if (op == OP_PX_INCREASE) { return px_open_value(ledger); }
    if (op == OP_PX_REMOVE_MARGIN || op == OP_PX_CLOSE || op == OP_PX_CLAIM_FUNDING) { return px_exit_value(ledger) + activity_pool_cost(); }
    if (op == OP_PERPS_LIQUIDATE) { return px_exit_value(ledger); }
    if (op == OP_PERPS_REFRESH || op == OP_PERPS_ACTIVITY) { return calculateGasFee(BASECHAIN, 200000) + oracle_min_forward() + calculateForwardFee(BASECHAIN, 2000, 4); }
    if (op == OP_PX_RESYNC) { return calculateGasFee(BASECHAIN, 100000) + px_rv_target_value() + calculateForwardFee(BASECHAIN, 2000, 4); }
    if (op == OP_SETTLE_RETRY) { return calculateGasFee(BASECHAIN, 100000) + px_rv_settle_value(ledger) + calculateForwardFee(BASECHAIN, 2000, 4); }
    if (op == OP_PX_FLUSH || op == OP_HOLDER_FEE_SWEEP || op == OP_PX_COLLECT_LOSS || op == OP_PX_COLLECT_FEE) {
        val forward = px_collection_forward(ledger,op);
        val bits = op == OP_HOLDER_FEE_SWEEP ? 48 : 315;
        return calculateGasFee(BASECHAIN,100000) + ledger.legValue(0,forward,bits,1,PX_BOUNCE_GAS)
            + calculateForwardFee(BASECHAIN,1000,2);
    }
    if (op == OP_OWED_PAY || op == OP_OWED_FUND) { return 0; } // the ledger checks a payout's or a funded opening's value
    if (op == OP_SWEEP_PROBE) { return ledger.jetton_min_sweep(0, PX_BOUNCE_GAS); }
    return calculateGasFee(BASECHAIN, PX_HANDLER_GAS) + calculateForwardFee(BASECHAIN, 2000, 4);
}
fun on_credit_perps(sender: address, value: coins, body: slice) {
    var s = PxStorage.load(); var ledger = s.ledger(); var sweeps = s.sweeps.load();
    val protection = s.jetton.load().recovery.get(0);
    val ingress = JettonSweeps.onNotification(mutate sweeps, ledger, sender, body, protection != null ? protection! as cell : null);
    assert (ingress.kind != 0 || protection == null) throw ERR_JETTON_RECOVERY;
    if (ingress.dirty) { s.sweeps = sweeps.toCell(); }
    if (ingress.kind != 1 || ingress.credit!.claimReceipt) {
        if (ingress.kind == 2) { if (jetton_sweep_pay(mutate ledger, ingress, s.peers.load().treasury, value, 0, null) != 0) { s.dispatch(ingress.pay); } s.setLedger(ledger); s.save(); }
        else { if (ingress.dirty) { s.save(); } if (ingress.kind == 1) { jetton_bounce_excess(ingress.credit!.from, ingress.credit!.queryId, value, 0); } }
        return;
    }
    val credit = ingress.credit!; s.handled(credit.amount); val command = credit.payloadOk ? px_command_decode(credit.payload) : null;
    var b = s.book.load(); var reason = PX_BAD_TERMS;
    if (command != null && (command.kind == 1 || command.kind == 2 || command.kind == 4)) {
        reason = px_request_status(s, b, ledger, credit.from, command!, credit.amount);
        val minimum = command.kind == 4 ? px_margin_value() : px_open_value(ledger);
        if (value < minimum) { reason = PX_FUNDING; }
    }
    if (reason != PX_OK) {
        val result = ledger.refundOrOwe(credit, credit.from, value, px_refund(), reason as uint8);
        assert (result != 0 || protection == null) throw ERR_JETTON_RECOVERY;
        if (result == 1 || result == 2) { s.dispatch(credit.amount); }
        s.setLedger(ledger); s.save(); return;
    }
    val cmd = command!; val key = px_position_key(credit.from, cmd.marketId);
    if (cmd.kind == 4) {
        val old = b.position(key); var plan = px_refuse(old, PX_OK); plan.position.margin += credit.amount;
        b.apply_plan(key, old, plan, cmd.marketId); s.book = b.toCell(); s.save();
        px_reserve(value, 0); px_event(3, 0, credit.from, cmd.marketId, cmd.queryId, plan, old);
        px_activity(s.peers.load(), credit.from); px_return(credit.from); return;
    }
    val kept = px_begin(mutate b, ledger, credit.from, cmd, credit.amount); val p = b.pendings.mustGet(key, 9032).load();
    s.book = b.toCell(); s.save(); px_reserve(value, kept);
    var echo = px_echo(PX_ECHO_PENDING, cmd.marketId, credit.from); echo.nonce = p.nonce;
    px_query(b.market(cmd.marketId).pool, cmd.queryId, echo, SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}
fun px_settled(sender: address, value: coins, body: slice) {
    var s = PxStorage.load(); val peers = s.peers.load();
    assert (sender == peers.riskVault) throw ERR_RISK_VAULT;
    px_reserve(value, 0);
    val msg = RvSettled.fromSlice(body); var b = s.book.load(); val found = b.settlements.get(msg.positionId);
    if (msg.bucketId != peers.riskBucketId || !found.isFound) { px_return(msg.excessTo); return; }
    val record = found.loadValue().load(); val expected = record.body.load(); if (msg.actionId != expected.actionId) { px_return(msg.excessTo); return; }
    b.drop_settlement(msg.positionId); s.book = b.toCell(); s.save();
    val old = b.position(msg.positionId); var event = px_refuse(old, 0); event.lpPayout = msg.paid;
    px_event(9, 0, expected.recipient, record.marketId, record.queryId, event, old);
    if (!msg.applied) { px_event(11, 0, expected.recipient, record.marketId, record.queryId, event, old); }
    // The vault's record was this settlement's receipt. A key with no position and no admission left is idle, so its
    // record goes now and its deposit returns to the trader: idle keys cannot fill the vault's table.
    else if (!b.positions.exists(msg.positionId) && !b.pendings.exists(msg.positionId)) {
        createMessage({bounce: BounceMode.RichBounce, dest: peers.riskVault, value: px_rv_collect_value(),
            body: RvCollect {queryId: record.queryId, bucketId: peers.riskBucketId, positionId: msg.positionId, excessTo: expected.recipient}})
            .send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_IGNORE_ERRORS);
    }
    px_return(msg.excessTo);
}
fun on_bounce_perps(sender: address, value: coins, body: slice) {
    var s = PxStorage.load(); var ledger = s.ledger();
    var sweeps = s.sweeps.load();
    val result = JettonSweeps.onBounce(mutate sweeps, ledger, sender, body);
    if (result.dirty) { s.sweeps = sweeps.toCell(); }
    val bounced = result.b;
    if (result.probe || bounced.kind == 1) {
        if (result.probe) { if (result.dirty) { s.save(); } jetton_bounce_excess(bounced.excessTo, bounced.queryId, value, 0); return; }
        px_source_failure(mutate s, mutate ledger, jetton_bounce_failure(bounced), value);
        s.restored(bounced.amount); s.setLedger(ledger); s.save(); return;
    }
    if (result.dirty) { s.save(); }
    if (!rich_bounce_is_canonical(body)) { return; }
    val rich = RichBounceBody.fromSlice(body); var (original, exotic) = rich.originalBody.beginParseSpecial();
    if (exotic || original.remainingBitsCount() < 32) { return; } val op = original.preloadUint(32); var b = s.book.load();
    if (op == OP_ORACLE_QUERY && original.remainingBitsCount() == 160 && original.remainingRefsCount() == 1) {
        val query = OracleQuery.fromSlice(original); val decoded = px_echo_decode(query.echo); if (decoded == null) { return; } val echo = decoded!;
        val found = b.venues.load().markets.get(echo.marketId); if (!found.isFound || found.loadValue().load().pool != sender) { return; }
        if (echo.kind != PX_ECHO_PENDING) { px_reserve(value, 0); px_return(echo.payer); return; }
        val key = px_position_key(echo.owner, echo.marketId); val pending = b.pendings.get(key);
        if (pending.isFound) {
            val p = pending.loadValue().load();
            if (p.nonce == echo.nonce && p.queryId == query.queryId && p.requestedAt == echo.sentAt && p.reservation == null) {
                px_finish_reject(s, b, ledger, key, p, value, false, PX_ORACLE); return;
            }
        }
        px_reserve(value, 0); px_return(echo.payer); return;
    }
    // A claim px_owed_deliver sent whose account refused it (the debt was paid or is not open): its value goes back.
    if (op == OP_OWED_CLAIM && original.remainingBitsCount() == 32 + 267 && original.remainingRefsCount() == 0) {
        val claim = OwedClaim.fromSlice(original); px_reserve(value, 0); px_return(claim.excessTo); return;
    }
    if (op == OP_RV_SETTLE && sender == s.peers.load().riskVault && original.remainingRefsCount() == 1) {
        // A bounce returns this attempt's value and never changes the journal.
        val excessTo = original.loadRef() as Cell<address>;
        px_reserve(value, 0); px_return(excessTo.load()); return;
    }
    if (op == OP_RV_COLLECT && sender == s.peers.load().riskVault) {
        val refused = RvCollect.fromSlice(original); px_reserve(value, 0); px_return(refused.excessTo); return;
    }
    if (op == OP_RV_TARGET && sender == s.peers.load().riskVault && original.remainingBitsCount() >= 643 && original.remainingRefsCount() == 0) {
        original.skipBits(32); val nonce = original.loadUint(64); val bucket = original.loadUint(16); val key = original.loadUint(256);
        val notional = original.tryLoadCoins(); val reserved = original.tryLoadCoins();
        if (notional == null || reserved == null || original.remainingBitsCount() != 267 || bucket != s.peers.load().riskBucketId) { return; }
        val excessTo = original.loadAddress(); val found = b.pendings.get(key);
        if (found.isFound) {
            val p = found.loadValue().load();
            if (p.nonce == nonce && p.reservation != null && p.reservation!.load().targetNotional == notional && p.reservation!.load().targetReserved == reserved) {
                px_finish_reject(s, b, ledger, key, p, value, false, PX_CAP); return;
            }
        }
        // A bounced release or resync, or a reservation that a liquidation or an expiry overtook, returns to its payer.
        // A bounced release (or the owner's resync) of the key's current target may leave the vault holding more
        // than the position: it becomes a journaled settlement with no payout, which ordinary activity and RVRS
        // deliver and which keeps the key busy until the vault confirms it. The row is admitted like every other
        // settlement row: a live position with no settlement gives up its own exit capacity for it, as a close does;
        // a key with no position needs journal space, and without it the bounce only returns its value (anyone's
        // PXRS sends the key's target again).
        val pos = b.position(key); var marketId: uint32 = 0;
        if (notional == pos.entryNotional && reserved == pos.counterparty.load().reserved && !b.settlements.exists(key)
            && (b.positions.exists(key) || b.has_commit_space(key)) && b.nextNonce != (1 << 64) - 1) {
            var id: uint32 = 1;
            while (id <= 4) { if (px_position_key(excessTo, id) == key) { marketId = id; } id += 1; }
        }
        if (marketId != 0) {
            val body = RvSettle {actionId: b.fresh_nonce(), bucketId: bucket, positionId: key, payout: 0, notional, reserved, recipient: excessTo}.toCell();
            b.add_settlement(key, PxSettlement {marketId, queryId: 0, gen: pos.gen, body});
            s.book = b.toCell(); s.save();
        }
        px_reserve(value, 0); px_return(excessTo); return;
    }
}
fun handle_perps(sender: address, value: coins, body: slice) {
    val op = body.preloadUint(32); var s = PxStorage.load(); var b = s.book.load(); var ledger = s.ledger(); val peers = s.peers.load();
    var minimum = px_min_value(ledger, op);
    if (op == OP_SETTLE_RETRY || op == OP_PERPS_LIQUIDATE) { minimum += rv_settlement_surcharge(sender); }
    assert (value >= minimum) throw 9030;
    if (gate_handle(mutate s.gate, sender, body)) { s.save(); px_reserve(value, 0); px_return(sender); return; }
    if (op == OP_DISCOVER_WALLETS) { val msg = DiscoverWallets.fromSlice(body); px_reserve(value, 0); ledger.discover(); px_return(sender); return; }
    if (op == OP_OWED_PAY) { val (_, amount) = ledger.owedPay(sender, value, body, PX_BOUNCE_GAS, 0); s.dispatch(amount); s.setLedger(ledger); s.save(); return; }
    if (op == OP_OWED_FUND) { ledger.owedFund(sender, value, body); return; }
    if (op == OP_SWEEP_ALLOW) { gate_require_governance(s.gate, sender); val msg = SweepAllow.fromSlice(body); var sweeps = s.sweeps.load(); sweeps.allow(ledger, msg.slot, msg.amount); s.sweeps = sweeps.toCell(); s.save(); px_reserve(value, 0); px_return(sender); return; }
    if (op == OP_SWEEP_PROBE) { val msg = SweepProbe.fromSlice(body); var sweeps = s.sweeps.load(); sweeps.probe(ledger, msg.slot, s.liabilities(), sender, value, PX_BOUNCE_GAS, s.jetton.load().recovery.reconciliation(msg.slot)); s.sweeps = sweeps.toCell(); s.save(); return; }
    if (op == OP_PX_CONFIG) { gate_require_governance(s.gate, sender); val msg = PxConfig.fromSlice(body); assert (msg.feeBps <= 1000) throw 9031; b.feeBps = msg.feeBps; s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(sender); return; }
    if (op == OP_PX_MARKET || op == OP_PX_MARKET_UPDATE) {
        gate_require_governance(s.gate, sender); var marketId: uint32 = 0; var pool = sender; var params = PxParams {depthUnit: 0, oiCap: 0, impactAlpha: 0, impactBeta: 0, maxLeverageBps: 0, maintenanceBps: 0, fundingCapBps: 0};
        if (op == OP_PX_MARKET) { val msg = PxMarketRegister.fromSlice(body); marketId = msg.marketId; pool = msg.pool; params = msg.params.load(); }
        else { val msg = PxMarketUpdate.fromSlice(body); marketId = msg.marketId; params = msg.params.load(); }
        val old = b.venues.load().markets.get(marketId);
        assert (marketId >= 1 && marketId <= 4 && px_params_valid(params) && (op == OP_PX_MARKET ? !old.isFound && ledger.canPay(pool) && !px_is_peer(s, pool) : old.isFound)) throw 9032;
        var cap = params.oiCap; var entries = b.venues.load().markets.findFirst(); while (entries.isFound) { if (entries.getKey() != marketId) { cap += entries.loadValue().load().params.load().oiCap; } entries = b.venues.load().markets.iterateNext(entries); } assert (cap <= 22500000000) throw 9033;
        val market = old.isFound ? old.loadValue().load() : PxMarket {pool, params: params.toCell(), totals: PxMarketTotals {longOi: 0, shortOi: 0, pending: 0}.toCell(), funding: PxFunding {index: 0, remainder: 0, rate: 0, accruedAt: 0, observedAt: 0, validUntil: 0, sweepFrom: 0}.toCell()};
        var updated = market; updated.params = params.toCell(); b.put_market(marketId, updated); s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(sender); return;
    }
    if (op == OP_PX_FLUSH || op == OP_HOLDER_FEE_SWEEP || op == OP_PX_COLLECT_LOSS || op == OP_PX_COLLECT_FEE) {
        val automatic = op == OP_PX_COLLECT_LOSS || op == OP_PX_COLLECT_FEE;
        val fees = op == OP_HOLDER_FEE_SWEEP || op == OP_PX_COLLECT_FEE;
        assert (body.remainingBitsCount() == 96 && body.remainingRefsCount() == 0) throw 9034;
        var fields = body; fields.loadUint(32); val queryId = fields.loadUint(64);
        if (automatic) { assert(sender.getWorkchain() == BASECHAIN) throw 9034; }
        val amount = fees ? b.feesAccrued : b.lossPending;
        if (amount < (fees ? 1000000000 : 1) || !ledger.coreReady()) {
            assert(automatic) throw 9034;
            px_reserve(value,0); px_return(sender); return;
        }
        val recipient = fees ? peers.feeSink : peers.riskVault;
        val bucket = fees ? (0 as uint16) : peers.riskBucketId;
        val payer = activity_refund(sender,peers.feeSink);
        var payload = beginCell().storeUint(OP_HOLDER_FEE_SWEEP,32).endCell();
        if (automatic) { payload = PxCollection {bucketId:bucket,payer}.toCell(); }
        else if (!fees) { payload = RvDeposit {bucketId:peers.riskBucketId,payer:beginCell().storeAddress(payer).endCell().beginParse()}.toCell(); }
        if (fees) { b.feesAccrued=0; } else { b.lossPending=0; }
        s.book=b.toCell(); s.dispatch(amount); s.save(); px_reserve(value,0);
        ledger.sendTransfer(0,{queryId,amount,destination:recipient,excessTo:sender,
            forwardGram:px_collection_forward(ledger,op),forwardPayload:payload},0,
            SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        return;
    }
    if (op == OP_PERPS_EXPIRE_OPEN) { val msg = PerpsExpireOpen.fromSlice(body); val key = px_position_key(msg.owner, msg.marketId); val p = b.pendings.mustGet(key, 9035).load();
        assert (blockchain.now() >= p.requestedAt + 60 && (p.reservation == null || blockchain.now() > p.reservation!.load().servedAt + 60)) throw 9035;
        // As for PXAC: the record's unused escrow goes to its owner and the rest of the attachment back to the sender.
        var spent: coins = 0;
        if (px_reject(mutate b, ledger, peers, key, p, value, p.reservation != null, PX_STALE, true, b.position(key))) { s.book = b.toCell(); s.dispatch(p.deposit); s.save(); spent = p.kept; }
        px_reserve(value, -spent); px_return(sender); return; }
    if (op == OP_SETTLE_RETRY) { val msg = SettleRetry.fromSlice(body); val exact = b.settlements.mustGet(msg.positionId, 9036).load().body;
        createMessage({bounce: BounceMode.RichBounce, dest: peers.riskVault, value: 0, body: rv_settle_delivery(exact, sender)}).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL); return; }
    if (op == OP_PX_RESYNC) { val msg = PxResync.fromSlice(body); val key = px_position_key(msg.owner, msg.marketId); assert (!b.pendings.exists(key) && !b.settlements.exists(key)) throw 9037; val pos = b.position(key);
        val target = RvTarget {actionId: b.fresh_nonce(), bucketId: peers.riskBucketId, positionId: key, notional: pos.entryNotional, reserved: pos.counterparty.load().reserved, excessTo: sender}; s.book = b.toCell(); s.save();
        createMessage({bounce: BounceMode.RichBounce, dest: peers.riskVault, value: 0, body: target}).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL); return; }
    if (op == OP_PX_COLLECT_RECORD) { val msg = PxCollectRecord.fromSlice(body);
        // RiskVault's record of this key is the receipt a settlement retry needs; it may go only when no admission,
        // position or settlement of the key remains. Later messages to the vault follow this one in order.
        assert (!b.pendings.exists(msg.positionId) && !b.positions.exists(msg.positionId) && !b.settlements.exists(msg.positionId)) throw 9037;
        createMessage({bounce: BounceMode.RichBounce, dest: peers.riskVault, value: 0, body: RvCollect {queryId: msg.queryId, bucketId: peers.riskBucketId, positionId: msg.positionId, excessTo: sender}})
            .send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL); return; }
    if (op == OP_PERPS_ACTIVITY) {
        val msg = PerpsActivity.fromSlice(body);
        val market = b.market(msg.marketId);
        val totals = market.totals.load();
        // One overdue pending admission expires per notice; its own kept budget funds the refund.
        var release: int = 0;
        if (b.pendingCount > 0) {
            random.initializeBy(blockchain.logicalTime());
            val (key, overdue) = px_overdue(b);
            if (overdue != null) {
                val p = overdue!;
                if (px_reject(mutate b, ledger, peers, key, p, value, p.reservation != null, PX_STALE, true, b.position(key))) {
                    s.book = b.toCell(); s.dispatch(p.deposit); s.save(); release = p.kept;
                }
            }
        }
        if (totals.longOi + totals.shortOi == 0) {
            // An idle market still resumes one settlement or owed remainder when this notice can fund it.
            if (release == 0) { random.initializeBy(blockchain.logicalTime()); if (px_resume(mutate s, b, peers, ledger, sender, value, PX_HANDLER_GAS)) { return; } }
            px_reserve(value, -release); px_return(sender); return;
        }
        px_reserve(value, -release);
        var echo = px_echo(PX_ECHO_REFRESH, msg.marketId, sender);
        echo.payer = sender;
        px_query(market.pool, msg.queryId, echo, SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        return;
    }
    if (op == OP_PERPS_REFRESH || op == OP_PERPS_LIQUIDATE) {
        var marketId: uint32 = 0; var owner = sender; if (op == OP_PERPS_REFRESH) { val msg = PerpsRefresh.fromSlice(body); marketId = msg.marketId; } else { val msg = PerpsLiquidate.fromSlice(body); marketId = msg.marketId; owner = msg.owner; }
        val market = b.market(marketId); var echo = px_echo(op == OP_PERPS_REFRESH ? PX_ECHO_REFRESH : PX_ECHO_LIQUIDATE, marketId, owner); echo.payer = sender;
        if (op == OP_PERPS_LIQUIDATE) { val key = px_position_key(owner, marketId); val pos = b.position(key); assert (pos.size != 0 && !b.settlements.exists(key)) throw 9038; echo.gen = pos.gen; }
        var head = body; head.skipBits(32); px_query(market.pool, head.loadUint(64), echo, SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL); return;
    }
    val decoded = px_command_decode(body); assert (decoded != null) throw 9039; val cmd = decoded!;
    assert ((cmd.kind == 2 || cmd.kind == 3 || cmd.kind == 5 || cmd.kind == 6) && px_request_status(s, b, ledger, sender, cmd, 0) == PX_OK) throw 9039;
    if (cmd.kind <= 2) {
        val kept = px_begin(mutate b, ledger, sender, cmd, 0); val p = b.pendings.mustGet(px_position_key(sender, cmd.marketId), 9032).load();
        s.book = b.toCell(); s.save(); px_reserve(value, kept); var echo = px_echo(PX_ECHO_PENDING, cmd.marketId, sender); echo.nonce = p.nonce;
        px_query(b.market(cmd.marketId).pool, cmd.queryId, echo, SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL); return;
    }
    var echo = px_echo(cmd.kind == 3 ? PX_ECHO_REMOVE : cmd.kind == 5 ? PX_ECHO_EXIT : PX_ECHO_FUNDING, cmd.marketId, sender); echo.gen = cmd.gen; echo.deadline = cmd.deadline; echo.size = cmd.kind == 3 ? cmd.amount as int128 : cmd.size; echo.limit = cmd.limit;
    px_query(b.market(cmd.marketId).pool, cmd.queryId, echo, SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
fun onInternalMessage(in: InMessage) {
    if (in.body.isEmpty()) { return; } if (in.body.remainingBitsCount() < 32) { throw 9039; } val op = in.body.preloadUint(32);
    if (op == OP_T3_NOTIFICATION_CERTIFICATE || op == OP_T3_FAILURE_CERTIFICATE) { px_recovery_accept(in.senderAddress, in.valueCoins, in.body); return; }
    if (op == OP_JETTON_RECOVERY_CLAIM) { px_recovery_claim(in.senderAddress, in.valueCoins, in.body); return; }
    if (op == OP_TEP74_TRANSFER_NOTIFICATION) { on_credit_perps(in.senderAddress, in.valueCoins, in.body); return; }
    if (op == OP_TEP74_EXCESSES) { return; }
    if (op == OP_TEP89_TAKE_WALLET_ADDRESS) { var s = PxStorage.load(); var ledger = s.ledger(); val take = ledger.checkTake(in.senderAddress, in.body); if (take == null || px_is_peer(s, take.wallet)) { return; } ledger.commitTake(take); s.setLedger(ledger); s.save(); return; }
    if (oracle_is_result(in.body)) { px_oracle_result(in.senderAddress, in.valueCoins, in.body); return; }
    if (op == OP_RV_TARGET_ANSWER) { px_target_answer(in.senderAddress, in.valueCoins, in.body); return; }
    if (op == OP_RV_SETTLED) { px_settled(in.senderAddress, in.valueCoins, in.body); return; }
    handle_perps(in.senderAddress, in.valueCoins, in.body);
}
fun onBouncedMessage(in: InMessageBounced) { on_bounce_perps(in.senderAddress, in.valueCoins, in.bouncedBody); }
get fun get_state(): cell { return contract.getData(); }
get fun get_min_value(op: uint32): coins { return px_min_value(PxStorage.load().ledger(), op); }
// PXAC attachment that also funds one liquidation discovered on its refresh reply.
get fun get_activity_budget(): coins {
    val ledger = PxStorage.load().ledger();
    return px_min_value(ledger, OP_PERPS_ACTIVITY) + max(px_sweep_value(ledger), ledger.owedClaimValueMax(0, PX_BOUNCE_GAS));
}
get fun get_min_forward(op: uint32, slot: uint8): coins {
    val ledger = PxStorage.load().ledger(); return max(op == OP_PX_ADD_MARGIN ? px_margin_value() : px_open_value(ledger), ledger.refundFloor(slot, px_refund(), 100000));
}
get fun get_position(owner: address, marketId: uint32): PxPosition { return PxStorage.load().book.load().position(px_position_key(owner, marketId)); }
get fun get_pending_open(owner: address, marketId: uint32): cell? { val p = PxStorage.load().book.load().pendings.get(px_position_key(owner, marketId)); return p.isFound ? p.loadValue() : null; }
get fun get_pending_settle(key: uint256): cell? { val p = PxStorage.load().book.load().settlements.get(key); return p.isFound ? p.loadValue() : null; }
get fun get_jetton_slots(): map<uint8, JettonSlot> { return PxStorage.load().ledger().slots; }
get fun get_owed_total(slot: uint8): coins { return PxStorage.load().ledger().owedTotal(slot); }
get fun get_owed_next(): int { return PxStorage.load().ledger().debts; }
get fun get_owed_journal(): int { return PxStorage.load().ledger().journal; }
get fun get_owed_address(id: uint64): address { return jetton_owed_account(id).calculateAddress(); }
get fun get_owed_claim_value(debt: cell): coins { return PxStorage.load().ledger().owedClaimValue(debt, PX_BOUNCE_GAS, 0); }
get fun get_jetton_liabilities(slot: uint8): coins { return slot == 0 ? PxStorage.load().liabilities() : 0; }
get fun get_unattributed_surplus(slot: uint8, balance: coins, protectedCredits: int?, acceptedTransfers: int?): (int, int, int) { val due = get_jetton_liabilities(slot) + PxStorage.load().jetton.load().recovery.excluded(slot, protectedCredits, acceptedTransfers); return (due, max(balance - due, 0), max(due - balance, 0)); }
get fun get_sweep(slot: uint8): SweepSlot { return PxStorage.load().sweeps.load().get(slot); }
get fun get_min_sweep(slot: uint8): coins { return PxStorage.load().ledger().jetton_min_sweep(slot, PX_BOUNCE_GAS); }
get fun get_gate(): (address, bool) { val g = PxStorage.load().gate; return (g.governance, g.withdrawalsOnly); }
get fun get_peers(): (address, address, address, int) {
    val p = PxStorage.load().peers.load();
    return (p.feeSink, p.riskVault, p.treasury, p.riskBucketId);
}
get fun get_markets(): map<uint32, Cell<PxMarket>> { return PxStorage.load().book.load().venues.load().markets; }
get fun get_market(marketId: uint32): cell? {
    val m = PxStorage.load().book.load().venues.load().markets.get(marketId); return m.isFound ? m.loadValue() : null;
}
get fun get_risk_target(owner: address, marketId: uint32): (coins, coins, bool, bool) {
    val b = PxStorage.load().book.load(); val key = px_position_key(owner, marketId); val p = b.position(key);
    return (p.entryNotional, p.counterparty.load().reserved, b.pendings.exists(key), b.settlements.exists(key));
}
get fun get_ledger(): (coins, coins, coins, coins, coins, coins, coins) {
    val s = PxStorage.load(); val b = s.book.load(); return (b.marginLiability, b.pendingDeposits,
        b.feesAccrued, b.lossPending, b.collectedLossHeld, s.ledger().owedTotal(0), b.nativeKept);
}
get fun get_exposure_cap(): (coins, coins, coins, coins) {
    val b = PxStorage.load().book.load(); var cap: coins = 0; var used: coins = 0; var pending: coins = 0;
    var m = b.venues.load().markets.findFirst();
    while (m.isFound) { val market = m.loadValue().load(); val totals = market.totals.load();
        cap += market.params.load().oiCap; used += totals.longOi + totals.shortOi; pending += totals.pending;
        m = b.venues.load().markets.iterateNext(m);
    }
    return (cap, 22500000000, used, pending);
}
get fun get_capacity(owner: address, marketId: uint32): (int, int, int, int, int, bool) {
    val b = PxStorage.load().book.load(); val key = px_position_key(owner, marketId); val (p, s) = b.prefix_counts(key);
    return (b.positionCount, b.pendingCount, b.settleCount, p, s, b.has_admission_space(key));
}
get fun get_request_check(owner: address, body: cell, deposit: coins): int {
    var (slice, exotic) = body.beginParseSpecial(); if (exotic) { return PX_BAD_TERMS; }
    val cmd = px_command_decode(slice); if (cmd == null) { return PX_BAD_TERMS; }
    val s = PxStorage.load(); return px_request_status(s, s.book.load(), s.ledger(), owner, cmd!, deposit);
}
get fun get_rent_runway(): (coins, coins) {
    val s = PxStorage.load(); val b = s.book.load();
    // Bounds include code, four markets, recovery frontier and the complete prefix dictionary.
    // Record counts include both phases and history retained after a full close.
    return (max(contract.getOriginalBalance() - b.nativeKept, 0), calculateStorageFee(BASECHAIN, 31536000,
        500000 + 3000 * b.pendingCount + 1600 * b.settleCount + 1500 * b.positionCount,
        2000 + 5 * b.pendingCount + 4 * b.settleCount + 4 * b.positionCount));
}

get fun get_recovery(slot: uint8): Cell<JettonRecovery>? { return PxStorage.load().jetton.load().recovery.get(slot); }
get fun get_min_recovery(certificate: cell): coins {
    var body = certificate.beginParse(); body.loadUint(32); val config = body.loadRef() as Cell<ProofConfig>; body.loadRef(); val code = body.loadRef();
    val evidence = jetton_recovery_authenticate(PxStorage.load().ledger(), 0, t3_proof_address(config, code), certificate.beginParse());
    return jetton_receipt_value(T3Receipt { key:evidence.key, payload:evidence.item.toCell() }.toCell());
}
get fun get_min_recovery_claim(receipt: Cell<T3Receipt>): coins {
    return calculateGasFee(0, JETTON_RECEIPT_GAS) + jetton_recovery_open_value(JettonRecoveryItem.fromCell(receipt.load().payload));
}

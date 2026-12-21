tolk 1.5.0
import "@gen/op/tep";
import "@gen/op/jetton"
import "@gen/op/oracle"
import "@gen/op/perps"
import "@gen/op/risk"
import "@gen/op/dlmm"
import "@stdlib/lisp-lists"
import "engine_types"
import "engine_state"
import "engine_math"
import "engine_commit"
import "native_budget"
import "engine_echo"
import "engine_messages"
import "engine_flow"
import "engine_recovery"
import "insurance_fund"
import "fill_rule"
import "controller"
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
import "../shared/risk/exposure_cap"
import "../shared/oracle/evidence"
import "../shared/utils/rich_bounce"
import "../shared/utils/error_codes"
import "../treasury/fee_router_quote"
import "../shared/platform_activity"
import "../shared/dex/pool_check"
import "engine_listing"
import "@stdlib/gas-payments"
import "@stdlib/exotic-cells"

// The engine's peers and every market's pool, which its index of pools answers without visiting markets. With
// `governed`, only the pools the index gives to a governance market.
fun px_is_peer(s: PxStorage, a: address, governed: bool = false): bool {
    val p = s.peers.load(); if (a == s.gate.governance || a == p.feeSink || a == p.riskVault || a == p.treasury) { return true; }
    val v = lazy s.book.load().venues.load(); val found = v.pools.get(a);
    return found.isFound && (!governed || found.loadValue() < PX_LISTED_FIRST);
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
    if (op == OP_PERPS_LIQUIDATE) { return px_liquidate_value(ledger); }
    if (op == OP_PERPS_REFRESH || op == OP_PERPS_ACTIVITY) { return calculateGasFee(BASECHAIN, 200000) + oracle_min_forward() + calculateForwardFee(BASECHAIN, 2000, 4); }
    if (op == OP_PX_LIST) { return px_list_value(); }
    if (op == OP_PX_RECLAIM) { return calculateGasFee(BASECHAIN, PX_LIST_GAS) + calculateForwardFee(BASECHAIN, 1000, 2); }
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
    // Anyone may add T3 to the insurance fund; nothing can take it out.
    val deposit = credit.payloadOk ? px_fund_deposit_decode(credit.payload) : null;
    if (deposit != null && credit.amount > 0) { reason = value < px_fund_value() ? PX_FUNDING : PX_OK; }
    if (deposit != null && reason == PX_OK) {
        b.fund += credit.amount; s.book = b.toCell(); s.save(); px_reserve(value, 0);
        var receipt = px_refuse(px_empty_position(), PX_OK); receipt.fee = credit.amount;
        px_event(12, 0, credit.from, 0, deposit!.queryId, receipt, receipt.position); px_return(credit.from); return;
    }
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
    // A query (OQRY) or an admission's depth query (OQDP): one layout.
    if ((op == OP_ORACLE_QUERY || op == OP_ORACLE_DEPTH_QUERY) && original.remainingBitsCount() == ORACLE_QUERY_BITS && original.remainingRefsCount() == 1) {
        original.skipBits(32); val query = OracleQuery {queryId: original.loadUint(64), at: original.loadUint(64), echo: original.loadRef()};
        val decoded = px_echo_decode(query.echo); if (decoded == null) { return; } val echo = decoded!;
        val v = lazy b.venues.load(); val found = v.markets.get(echo.marketId); if (!found.isFound || found.loadValue().load().pool != sender) { return; }
        if (echo.kind != PX_ECHO_PENDING && echo.kind != PX_ECHO_FILL) { px_reserve(value, 0); px_return(echo.payer); return; }
        val key = px_position_key(echo.owner, echo.marketId); val pending = b.pendings.get(key);
        if (pending.isFound) {
            val p = pending.loadValue().load();
            // A refused current-price query, or a refused completion, which carried the order's escrow: a refund in full.
            if (p.nonce == echo.nonce && p.queryId == query.queryId && p.reservation == null
                && (echo.kind == PX_ECHO_PENDING ? p.requestedAt == echo.sentAt && p.fillAt == 0 : p.sentAt != 0 && p.sentAt == echo.sentAt)) {
                px_finish_reject(s, b, ledger, key, p, value, false, PX_ORACLE, 0); return;
            }
        }
        // A completion's value was its order's escrow.
        px_reserve(value, 0); px_return(echo.kind == PX_ECHO_FILL ? echo.owner : echo.payer); return;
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
                px_finish_reject(s, b, ledger, key, p, value, false, PX_CAP, 0); return;
            }
        }
        // A bounced release or resync, or a reservation that a liquidation or an expiry overtook, returns to its payer.
        // A bounced release (or the owner's resync) of the key's current target may leave the vault holding more
        // than the position: it becomes a journaled settlement with no payout, which ordinary activity and RVRS
        // deliver and which keeps the key busy until the vault confirms it. The row is admitted like every other
        // settlement row: a live position with no settlement gives up its own exit capacity for it, as a close does;
        // a key with no position needs journal space, and without it the bounce only returns its value (anyone's
        // PXRS sends the key's target again).
        // The journal row needs the key's owner as its recipient. A live position names its holder, who must be the
        // target's payer; a key without a position was released by an order's refusal or resynced by PXRS, and both
        // name the key's owner as the payer of such a target. Such a row records market 0: none survives to name.
        val pos = b.position(key); var owned = pos.size == 0; var marketId: uint32 = 0;
        if (!owned) { val holder = pos.holder!.load(); owned = holder.owner == excessTo; marketId = holder.marketId; }
        if (owned && notional == pos.entryNotional && reserved == pos.counterparty.load().reserved && !b.settlements.exists(key)
            && (b.positions.exists(key) || b.has_commit_space(key)) && b.nextNonce != (1 << 64) - 1) {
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
    if (op == OP_PX_CONFIG) { gate_require_governance(s.gate, sender); val msg = PxConfig.fromSlice(body);
        assert (msg.fees.valid() && (msg.listing == null || px_listing_valid(msg.listing!.load()))) throw 9031;
        var venues = b.venues.load();
        // New listing terms, or terms set after listing was closed, start the count of the listed markets' losses again; a
        // message that only changes the fees repeats the terms and leaves the count.
        val previous = venues.settings.load().listing;
        if (msg.listing != null && (previous == null || previous!.hash() != msg.listing!.hash())) { venues.listedNetLoss = 0; }
        venues.settings = PxSettings {fees: msg.fees, listing: msg.listing}.toCell(); b.venues = venues.toCell();
        s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(sender); return; }
    if (op == OP_PX_MARKET || op == OP_PX_MARKET_UPDATE) {
        gate_require_governance(s.gate, sender); var marketId: uint32 = 0; var pool = sender; var paramsCell: Cell<PxParams>;
        if (op == OP_PX_MARKET) { val msg = PxMarketRegister.fromSlice(body); marketId = msg.marketId; pool = msg.pool; paramsCell = msg.params; }
        else { val msg = PxMarketUpdate.fromSlice(body); marketId = msg.marketId; paramsCell = msg.params; }
        val params = paramsCell.load(); var venues = b.venues.load();
        val old = venues.markets.get(marketId);
        // Governance numbers its markets below PX_LISTED_FIRST; it may update a listed market's parameters. It may also
        // register a pool someone listed: the index of pools then names governance's market, the listed one trades on until
        // it is reclaimed, and nobody can list the pool again while either exists.
        assert (px_params_valid(params) && (op == OP_PX_MARKET
            ? marketId >= 1 && marketId < PX_LISTED_FIRST && !old.isFound && venues.count < PX_MARKET_CAP && ledger.canPay(pool) && !px_is_peer(s, pool, true)
            : old.isFound)) throw 9032;
        // A launch pool forces a close only for unpaid funding, so no price move liquidates there: it stays at 1x.
        assert (params.ceiling == 0 || !peers.launchPools.exists(old.isFound ? old.loadValue().load().pool : pool)) throw 9032;
        var market = old.isFound ? old.loadValue().load() : px_new_market(pool, paramsCell);
        // A lower ceiling binds the next request and drops the allowed level at once; a raise, which passed the
        // governance timelock like every PXUM, leaves the controller to climb one level a day.
        var risk = market.risk.load();
        if (risk.allowed > params.ceiling) { risk.allowed = params.ceiling; risk.allowedBy = PX_LIMIT_CEILING; risk.droppedAt = blockchain.now(); market.risk = risk.toCell(); }
        // New parameters move the market's share of the fund's target.
        val totals = market.totals.load();
        venues.fundTarget = (venues.fundTarget - px_market_target(totals, market.params.load()) + px_market_target(totals, params)) as coins;
        if (!old.isFound) { venues.pools.set(pool, marketId); venues.count += 1; }
        market.params = paramsCell; venues.markets.set(marketId, market.toCell()); b.venues = venues.toCell();
        s.book = b.toCell(); s.save(); px_reserve(value, 0); px_return(sender); return;
    }
    if (op == OP_PX_LIST) {
        // Refusals the engine can decide now bounce the request: listing closed, slots full, a launch pool (those stay
        // governance's, at 1x) and a pool that already has a market. The pool's current evidence decides next
        // (px_list_reply), then the factory (px_listed), which authenticates the pool. The pool is not authenticated
        // yet, so the query cannot bounce into the engine: a lister who names an address that does not answer loses
        // the value.
        val msg = PxList.fromSlice(body); val venues = b.venues.load();
        assert (venues.settings.load().listing != null && venues.count < PX_MARKET_CAP && venues.listed < (1 << 32) - PX_LISTED_FIRST - 1
            && msg.pool.getWorkchain() == BASECHAIN && !peers.launchPools.exists(msg.pool) && ledger.canPay(msg.pool) && !px_is_peer(s, msg.pool)) throw 9041;
        px_reserve(value, 0);
        createMessage({bounce: BounceMode.NoBounce, value: 0, dest: msg.pool, body: OracleQuery {queryId: msg.queryId, at: 0,
            echo: px_list_echo_cell({sentAt: blockchain.now(), lister: sender, xMaster: msg.xMaster, xDecimals: msg.xDecimals})}})
            .send(SEND_MODE_CARRY_ALL_BALANCE);
        return;
    }
    if (op == OP_PX_RECLAIM) {
        // Slot squatting: a listed market with no open interest and no accepted order for PX_RECLAIM_IDLE, and no
        // order, gives its slot back. Nothing is refunded; its pool may be listed again.
        val msg = PxReclaim.fromSlice(body); var venues = b.venues.load(); val found = venues.markets.get(msg.marketId);
        assert (msg.marketId >= PX_LISTED_FIRST && found.isFound) throw 9042;
        val market = found.loadValue().load(); val totals = market.totals.load();
        assert (totals.open() == 0 && totals.pending == 0 && totals.orders == 0 && blockchain.now() >= totals.activeAt + PX_RECLAIM_IDLE) throw 9042;
        venues.markets.delete(msg.marketId); venues.count -= 1;
        // The pool's index entry names this market, or the one governance registered on the same pool since; that one stays.
        if (venues.pools.mustGet(market.pool) >= PX_LISTED_FIRST) { venues.pools.delete(market.pool); }
        b.venues = venues.toCell();
        s.book = b.toCell(); s.save(); px_reserve(value, 0);
        px_log(PX_EVENT_RECLAIM, 0, sender, msg.marketId, msg.queryId, beginCell().storeAddress(market.pool).storeUint(totals.activeAt, 32).endCell());
        px_return(sender); return;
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
    if (op == OP_PERPS_EXPIRE_OPEN || op == OP_PX_FILL) {
        var fields = body; fields.skipBits(32 + 64); val owner = fields.loadAddress(); val marketId = fields.loadUint(32); fields.assertEnd();
        val key = px_position_key(owner, marketId); val p = b.pendings.mustGet(key, 9035).load(); val hold = px_fill_hold(ledger); val due = px_due(p, blockchain.now(), hold);
        // PXFI completes a due fill, or voids one past the ring's reach. PEXO expires an order whose reply is lost or
        // whose escrow no longer pays its completion and, from PX_FILL_EXPIRY after its fill second, does what PXFI does:
        // an accepted order that can still be completed is never refunded instead.
        val completes = due == PX_DUE_FILL || due == PX_DUE_VOID;
        assert (op == OP_PX_FILL ? completes : due == PX_DUE_EXPIRE || (completes && blockchain.now() >= p.fillAt + PX_FILL_EXPIRY)) throw 9035;
        // As for PXAC: the order's escrow pays its own refund or completion; its unused part goes to its owner and the
        // rest of the attachment back to the sender.
        val (released, dispatched) = px_due_act(mutate b, ledger, peers, key, p, due, value, sender, hold);
        if (released >= 0) { s.book = b.toCell(); s.dispatch(dispatched); s.save(); }
        px_reserve(value, -max(released, 0)); px_return(sender); return; }
    if (op == OP_SETTLE_RETRY) { val msg = SettleRetry.fromSlice(body); val exact = b.settlements.mustGet(msg.positionId, 9036).load().body;
        createMessage({bounce: BounceMode.RichBounce, dest: peers.riskVault, value: 0, body: rv_settle_delivery(exact, sender)}).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL); return; }
    if (op == OP_PX_RESYNC) { val msg = PxResync.fromSlice(body); val key = px_position_key(msg.owner, msg.marketId); assert (!b.pendings.exists(key) && !b.settlements.exists(key)) throw 9037; val pos = b.position(key);
        // A key without a position names its owner as the payer: its zero target retires the vault's record, whose
        // deposit and the change then go to the owner, and its bounce needs the owner (on_bounce_perps).
        val target = RvTarget {actionId: b.fresh_nonce(), bucketId: peers.riskBucketId, positionId: key, notional: pos.entryNotional, reserved: pos.counterparty.load().reserved,
            excessTo: pos.size == 0 ? msg.owner : sender}; s.book = b.toCell(); s.save();
        createMessage({bounce: BounceMode.RichBounce, dest: peers.riskVault, value: 0, body: target}).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL); return; }
    if (op == OP_PX_COLLECT_RECORD) { val msg = PxCollectRecord.fromSlice(body);
        // RiskVault's record of this key is the receipt a settlement retry needs; it may go only when no admission,
        // position or settlement of the key remains. Later messages to the vault follow this one in order.
        assert (!b.pendings.exists(msg.positionId) && !b.positions.exists(msg.positionId) && !b.settlements.exists(msg.positionId)) throw 9037;
        createMessage({bounce: BounceMode.RichBounce, dest: peers.riskVault, value: 0, body: RvCollect {queryId: msg.queryId, bucketId: peers.riskBucketId, positionId: msg.positionId, excessTo: sender}})
            .send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL); return; }
    if (op == OP_PERPS_ACTIVITY) {
        val msg = PerpsActivity.fromSlice(body);
        // One due order per notice: an overdue one expires, a due fill is completed, one past reach voids. Its own
        // escrow pays for it.
        var release: int = 0;
        if (b.pendingCount > 0) {
            random.initializeBy(blockchain.logicalTime());
            val hold = px_fill_hold(ledger); val (key, overdue, due) = px_overdue(b, hold);
            if (overdue != null) {
                val (released, dispatched) = px_due_act(mutate b, ledger, peers, key, overdue!, due, value, sender, hold);
                if (released >= 0) { s.book = b.toCell(); s.dispatch(dispatched); s.save(); release = released; }
            }
        }
        // A rotating notice samples the market after the one the last such notice sampled, so one recurring job covers
        // the governance markets and another the listed ones, without a job per market. With no market to sample
        // (nothing listed yet) the notice has done its work and the rest returns.
        var marketId = msg.marketId;
        if (marketId == PX_ROTATE_GOVERNED || marketId == PX_ROTATE_LISTED) {
            var book = s.book.load(); var venues = book.venues.load();
            marketId = venues.rotate(marketId == PX_ROTATE_LISTED);
            if (marketId == 0) { px_reserve(value, -release); px_return(sender); return; }
            book.venues = venues.toCell(); s.book = book.toCell(); s.save();
        }
        val market = b.market(marketId);
        // Every market's pool is queried, an idle one's too: its reply is the controller's sample, so that a new market
        // climbs and an idle one's price speed stays current. With no position to sweep the reply resumes one
        // settlement or owed remainder when the notice funds it.
        px_reserve(value, -release);
        var echo = px_echo(PX_ECHO_REFRESH, marketId, sender);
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
    // The owner's next message for a key whose fill is due completes that fill instead, paid from its escrow; the
    // message's own action waits for the commit, and its attachment returns.
    val own = b.pendings.get(px_position_key(sender, cmd.marketId));
    if (own.isFound) {
        val p = own.loadValue().load(); val hold = px_fill_hold(ledger); val due = px_due(p, blockchain.now(), hold);
        if (due == PX_DUE_FILL || due == PX_DUE_VOID) {
            val (released, dispatched) = px_due_act(mutate b, ledger, peers, px_position_key(sender, cmd.marketId), p, due, value, sender, hold);
            assert (released >= 0) throw 9039;
            s.book = b.toCell(); s.dispatch(dispatched); s.save(); px_reserve(value, -released); px_return(sender); return;
        }
    }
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
    if (op == OP_FACTORY_POOL_CHECKED) { px_listed(in.senderAddress, in.valueCoins, in.body); return; }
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
    val ledger = PxStorage.load().ledger();
    return max(op == OP_PX_ADD_MARGIN ? px_margin_value() : op == OP_PX_FUND_DEPOSIT ? px_fund_value() : px_open_value(ledger), ledger.refundFloor(slot, px_refund(), 100000));
}
get fun get_position(owner: address, marketId: uint32): PxPosition { return PxStorage.load().book.load().position(px_position_key(owner, marketId)); }
get fun get_pending_open(owner: address, marketId: uint32): cell? { val p = PxStorage.load().book.load().pendings.get(px_position_key(owner, marketId)); return p.isFound ? p.loadValue() : null; }
// A two-step order's fill second (0 until accepted) and what it is due for now: 0 nothing, 1 expiry (PEXO or
// PXAC), 2 completion (PXFI, PXAC or the owner's next message), 3 void; -1 when the key has no order.
get fun get_entry(owner: address, marketId: uint32): (int, int) {
    val p = PxStorage.load().book.load().pendings.get(px_position_key(owner, marketId));
    if (!p.isFound) { return (0, -1); }
    val order = p.loadValue().load(); return (order.fillAt, px_due(order, blockchain.now(), px_fill_hold(PxStorage.load().ledger())));
}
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
// One page of the markets, from the first id at or above `from`, at most `limit` (capped at PX_MARKETS_PAGE), in id
// order: each market's [id, pool, ceiling], and the id to ask for next (0 after the last market).
const PX_MARKETS_PAGE = 128;
get fun get_markets(from: uint32, limit: int): (lisp_list<[int, address, int]>, int) {
    val markets = PxStorage.load().book.load().venues.load().markets; var rows: lisp_list<[int, address, int]> = [];
    var it = markets.findKeyGreaterOrEqual(from); var n = 0; val most = min(limit, PX_MARKETS_PAGE);
    while (it.isFound & (n < most)) {
        val market = lazy it.loadValue().load(); val params = lazy market.params.load();
        rows.prependHead([it.getKey(), market.pool, params.ceiling]);
        it = markets.iterateNext(it); n += 1;
    }
    return (rows.calculateReversed(), it.isFound ? it.getKey() : 0);
}
get fun get_market(marketId: uint32): cell? {
    val m = PxStorage.load().book.load().venues.load().markets.get(marketId); return m.isFound ? m.loadValue() : null;
}
get fun get_risk_target(owner: address, marketId: uint32): (coins, coins, bool, bool) {
    val b = PxStorage.load().book.load(); val key = px_position_key(owner, marketId); val p = b.position(key);
    return (p.entryNotional, p.counterparty.load().reserved, b.pendings.exists(key), b.settlements.exists(key));
}
get fun get_ledger(): (coins, coins, coins, coins, coins, coins, coins, coins) {
    val s = PxStorage.load(); val b = s.book.load(); return (b.marginLiability, b.pendingDeposits,
        b.feesAccrued, b.lossPending, b.collectedLossHeld, s.ledger().owedTotal(0), b.nativeKept, b.fund);
}
// The insurance fund's balance and its target summed over markets.
get fun get_fund(): (coins, int) { val b = PxStorage.load().book.load(); return (b.fund, b.fund_target()); }
// One market's share of the fund's target and its cumulative draw.
get fun get_market_fund(marketId: uint32): (int, coins) {
    val market = PxStorage.load().book.load().market(marketId);
    return (px_market_target(market.totals.load(), market.params.load()), market.risk.load().draw);
}
// Pending admission notional, then committed long and short notional, each by ladder level from 1x up.
get fun get_open_interest(marketId: uint32): (coins, int, int, int, int, int, int, int, int, int, int) {
    val t = PxStorage.load().book.load().market(marketId).totals.load();
    return (t.pending, px_oi_at(t.long, 0), px_oi_at(t.long, 1), px_oi_at(t.long, 2), px_oi_at(t.long, 3), px_oi_at(t.long, 4),
        px_oi_at(t.short, 0), px_oi_at(t.short, 1), px_oi_at(t.short, 2), px_oi_at(t.short, 3), px_oi_at(t.short, 4));
}
get fun get_fees(): PxFeeTable { return PxStorage.load().book.load().fees(); }
// The market's ceiling, the controller's stored allowed level and the limit that set it, as ladder indices.
get fun get_leverage(marketId: uint32): (int, int, int) {
    val market = PxStorage.load().book.load().market(marketId); val risk = market.risk.load();
    return (market.params.load().ceiling, risk.allowed, risk.allowedBy);
}
get fun get_market_risk(marketId: uint32): PxMarketRisk { return PxStorage.load().book.load().market(marketId).risk.load(); }
// The controller now: the level a new position or increase may take (-1 while the liveness gate is closed), the
// limit that sets it (PX_LIMIT_*), the price-speed level, when the gate reopens (0 when open) and the largest
// variance at which the price-speed limit allows 10x (-1 when none), in the units of the stored variances.
get fun get_leverage_now(marketId: uint32): (int, int, int, int, int) {
    val market = PxStorage.load().book.load().market(marketId); val risk = market.risk.load(); val params = market.params.load();
    val (level, limit) = px_risk_level(risk, params, blockchain.now());
    return (level, limit, px_risk_speed(risk, params), px_risk_closed(risk, blockchain.now()) ? risk.failedAt + PX_RISK_CLOSED : 0, px_risk_calm(params));
}
// A position at `price`, with funding accrued to now, as px_unsafe and the liquidation plan evaluate it: its equity, its
// maintenance requirement (with the size add-on), its liquidation price (px_liquidation_price; 0 on a launch pool,
// where only unpaid funding forces a close), and whether a liquidation may take it at that price (px_force_eligible,
// which adds unpaid funding and the counterparty's limits to the margin rule). Zeros for a missing position.
get fun get_liquidation(owner: address, marketId: int, price: int): (int, int, int, bool) {
    if (marketId < 0 || marketId >= (1 << 32) || price < 0 || price >= PX_COINS_LIMIT) { return (0, 0, 0, false); }
    val s = PxStorage.load(); val b = s.book.load();
    val pos = b.position(px_position_key(owner, marketId as uint32));
    if (pos.size == 0) { return (0, 0, 0, false); }
    val market = b.market(marketId as uint32); val params = market.params.load();
    val launchPool = s.peers.load().launchPools.exists(market.pool);
    val (funded, _, debt) = px_fund(pos, px_accrue(market.funding.load(), blockchain.now()).index);
    return (funded.margin + px_pnl(funded, price as coins), px_maintenance(params, funded.entryNotional, px_notional(funded.size, price)),
        launchPool ? 0 : px_liquidation_price(params, funded), px_force_eligible(launchPool, params, funded, price as coins, debt));
}
// The engine-wide admission budget (each market's oiCap binds within it), its first-release ceiling, open interest and
// accepted notional over all markets.
get fun get_exposure_cap(): (coins, coins, coins, coins) {
    val v = PxStorage.load().book.load().venues.load();
    return (FIRST_RELEASE_PERPS_GLOBAL_OI_CAP, FIRST_RELEASE_PERPS_GLOBAL_OI_CAP, v.open, v.pending);
}
// Listing: its terms (null while closed), the non-refundable fee, the markets held and their cap, the next listed id,
// the listed markets' open interest and accepted notional, and their net loss to RiskVault since the terms were set: the
// terms' cap bounds the last two together.
get fun get_listing(): (Cell<PxListing>?, coins, int, int, int, coins, coins) {
    val v = PxStorage.load().book.load().venues.load();
    return (v.settings.load().listing, px_list_fee(), v.count, PX_MARKET_CAP, PX_LISTED_FIRST + v.listed, v.listedOi, v.listedNetLoss);
}
get fun get_market_id(pool: address): int { val found = PxStorage.load().book.load().venues.load().pools.get(pool); return found.isFound ? found.loadValue() : 0; }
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
    val s = PxStorage.load(); val b = s.book.load(); val markets = b.venues.load().count;
    // Bounds include code, recovery frontier and the complete prefix dictionary, then each market's record as a
    // listing rents it. Record counts include both phases and history retained after a full close.
    return (max(contract.getOriginalBalance() - b.nativeKept, 0), calculateStorageFee(BASECHAIN, 31536000,
        500000 + 3000 * b.pendingCount + 1600 * b.settleCount + 1500 * b.positionCount + PX_MARKET_RECORD_BITS * markets,
        2000 + 5 * b.pendingCount + 4 * b.settleCount + 4 * b.positionCount + PX_MARKET_RECORD_CELLS * markets));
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

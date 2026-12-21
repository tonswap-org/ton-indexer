tolk 1.5.0
import "@gen/op/perps"

import "engine_state"
import "engine_types"
import "insurance_fund"
import "controller"
import "../shared/jetton/jetton_slots"
import "../shared/risk/change_box"
import "../shared/risk/settle"
import "../shared/risk/counterparty"
import "@stdlib/gas-payments"

import "native_budget"

fun px_reserve(value: coins, delta: int) {
    reserveGramsOnBalance(max(contract.getOriginalBalance() - value + delta, 0), RESERVE_MODE_AT_MOST);
}
fun px_return(to: address) {
    createMessage({bounce: BounceMode.NoBounce, value: 0, dest: to, body: createEmptyCell()})
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}
fun px_pay(ledger: JettonLedger, owner: address, amount: coins, queryId: uint64, leg: coins) {
    if (amount > 0) { ledger.sendTransfer(0, {queryId, amount, destination: owner, excessTo: owner,
        forwardGram: 0, forwardPayload: null}, leg, SEND_MODE_PAY_FEES_SEPARATELY); }
}
fun px_log(kind: int, reason: int, owner: address, marketId: uint32, queryId: uint64, detail: cell) {
    createExternalLogMessage({dest: createAddressNone(), body: beginCell().storeUint(OP_PX_EVENT, 32)
        .storeUint(kind, 8).storeUint(reason, 16).storeAddress(owner).storeUint(marketId, 32)
        .storeUint(queryId, 64).storeRef(detail).endCell()}).send(SEND_MODE_IGNORE_ERRORS);
}
fun px_event(kind: int, reason: int, owner: address, marketId: uint32, queryId: uint64, plan: PxPlan, old: PxPosition) {
    px_log(kind, reason, owner, marketId, queryId, beginCell().storeInt(plan.position.size, 128).storeCoins(plan.fillPrice)
        .storeInt(plan.position.margin - old.margin, 128).storeCoins(plan.fee)
        .storeCoins(plan.lpPayout).storeCoins(plan.unpaidLoss).endCell());
}
// A liquidation's event (kind 6). After the common head (size after, forced price, margin change) it carries the
// penalty where a close carries its fee, then the vault's payout, the unpaid loss, the reward paid to the liquidator
// (zero when it stayed in the insurance fund), what the fund paid toward the unpaid loss, and the overshoot in bps.
// The fund received the penalty less that reward and less that payment.
fun px_liquidation_event(owner: address, marketId: uint32, queryId: uint64, plan: PxPlan, old: PxPosition, reward: coins, paid: coins) {
    px_log(6, 0, owner, marketId, queryId, beginCell().storeInt(plan.position.size, 128).storeCoins(plan.fillPrice)
        .storeInt(plan.position.margin - old.margin, 128).storeCoins(plan.penalty)
        .storeCoins(plan.lpPayout).storeCoins(plan.unpaidLoss).storeCoins(reward).storeCoins(paid)
        .storeUint(plan.overshoot, 16).endCell());
}
// Economic effects are applied once, before any action. A failed required send
// rolls these effects back; retries always use the exact stored economic terms.
fun px_close_commit(mutate b: PxBook, peers: PxPeers, ledger: JettonLedger,
    key: uint256, owner: address, payer: address, marketId: uint32, queryId: uint64, old: PxPosition, plan: PxPlan, leg: coins, booked: bool = false) {
    b.apply_plan(key, old, plan, marketId, booked);
    val next = plan.position.counterparty.load();
    val prior = old.counterparty.load();
    if (plan.lpPayout > 0 || old.entryNotional != plan.position.entryNotional || prior.reserved != next.reserved) {
        val body = RvSettle {actionId: b.fresh_nonce(), bucketId: peers.riskBucketId,
            positionId: key, payout: plan.lpPayout, notional: plan.position.entryNotional,
            reserved: next.reserved, recipient: owner}.toCell();
        b.add_settlement(key, PxSettlement {marketId, queryId, gen: old.gen, body});
        createMessage({bounce: BounceMode.RichBounce, value: px_rv_settle_value(ledger) + rv_settlement_surcharge(payer), dest: peers.riskVault, body: rv_settle_delivery(body, payer)})
            .send(SEND_MODE_PAY_FEES_SEPARATELY);
    }
    px_pay(ledger, owner, plan.payout, queryId, leg);
}
// Removes the key's pending increase that a liquidation overtook, in any state of its two-step entry: a LIQUIDATABLE
// rejection event and the native escrow the engine holds for it back to its owner, which the caller's reserve lets
// leave. Its deposit is the caller's to return and its admission notional left with px_liquidation_commit's market
// update. Returns the escrow released.
fun px_liquidated_pending(mutate b: PxBook, key: uint256, p: PxPending, old: PxPosition): coins {
    b.drop_pending_record(key, p);
    px_event(8, PX_LIQUIDATABLE, p.owner, p.marketId, p.queryId, px_refuse(old, PX_LIQUIDATABLE), old);
    createMessage({bounce: BounceMode.NoBounce, value: p.kept, dest: p.owner, body: createEmptyCell()}).send(SEND_MODE_IGNORE_ERRORS);
    return p.kept;
}
// Commits a liquidation (px_plan_liquidate) and the insurance fund's side of it. The penalty goes to the fund. A loss
// beyond the margin (there is then no penalty) is paid first: the fund moves it into lossPending, which the next loss
// flush delivers to RiskVault's bucket, up to its balance and to the market's remaining draw, its px_draw_limit
// before this close less what the market drew since its last reset. A payment this limit cuts short is a liveness
// failure of the market. Then, when `toPayer`, the liquidator's reward comes out of the fund: the penalty covers it
// first and the fund pays what the equity could not, up to its balance; otherwise the reward stays in the fund. The
// owner's remainder (`plan.payout`) is the caller's to deliver. Returns the reward to transfer and the fund's payment.
// `market` and `params` are market `marketId` as the reply observed it, not yet stored: this stores it.
fun px_liquidation_commit(mutate b: PxBook, peers: PxPeers, ledger: JettonLedger, key: uint256, owner: address, payer: address,
    marketId: uint32, market0: PxMarket, params: PxParams, queryId: uint64, old: PxPosition, plan: PxPlan, toPayer: bool,
    overtaken: bool, overtakenNotional: coins): (coins, coins) {
    var market = market0; var risk = market.risk.load();
    val target = px_draw_limit(market.totals.load(), params);
    b.fund += plan.penalty;
    val covered = min(plan.unpaidLoss, b.fund);
    val paid = min(covered, max(target - risk.draw, 0)) as coins;
    b.fund -= paid; b.lossPending += paid; risk.draw += paid;
    val reward = (toPayer ? min(plan.reward, b.fund) : 0) as coins;
    b.fund -= reward;
    val nowTs = blockchain.now();
    if (paid < covered) { risk = px_risk_fail_logged(marketId, risk, PX_FAIL_DRAW, nowTs); }
    market.risk = px_risk_liquidated(risk, key, plan.overshoot, plan.unpaidLoss > 0, nowTs).toCell();
    // The position's notional leaves the level and side it was opened at, an overtaken order (its record removed by
    // px_liquidated_pending) leaves the market's order count and its admission notional the pending total, and a listed
    // market's payout or loss moves the listed markets' net loss, in the same write.
    b.put_totals(marketId, market, old.level, old.size > 0, plan.notionalDelta, overtaken ? -overtakenNotional : 0, overtaken ? -1 : 0, 0, plan.lpPayout - plan.loss);
    var applied = plan; applied.payout = 0;
    px_close_commit(mutate b, peers, ledger, key, owner, payer, marketId, queryId, old, applied, 0, true);
    return (reward, paid);
}

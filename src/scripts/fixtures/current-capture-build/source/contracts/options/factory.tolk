tolk 1.5.0
import "@stdlib/gas-payments";
import "./option_limits";
import "./option_messages";
import "./child_budget";
import "../generated/op/options";
import "../shared/governance/module_gate";
import "../shared/risk/exposure_cap";
import "../shared/oracle/verdict";
import "./factory_types";
import "./factory_math";
import "./factory_budget";
import "./child_types";
import "../shared/platform_activity";
import "../shared/utils/error_codes";

// SCMT bounds: a new series locks at least its notional and at most ten times it.
const OPTION_MIN_COLLATERAL_BPS = 10000;
const OPTION_MAX_COLLATERAL_BPS = 100000;

fun of_reserve(value: coins,keep: coins) {
    reserveGramsOnBalance(max(contract.getOriginalBalance()-value,0)+keep,RESERVE_MODE_EXACT_AMOUNT);
}
fun of_send(dest: address,body: cell) {
    createMessage({bounce:BounceMode.Only256BitsOfBody,dest:dest,value:0,body})
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
fun of_change(dest: address) {
    createMessage({bounce:BounceMode.NoBounce,dest:dest,value:0}).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}
fun of_commit(dest: address,id: uint64,kind: uint8,seriesId: uint64,net: coins,fee: coins,lock: coins,expiry: uint32,payer: address) {
    of_send(dest,OvCommit{intentId:id,kind,seriesId,net,fee,lock,expiry,payer}.toCell());
}
fun of_reject(dest: address,id: uint64,reason: int,payer: address) {of_send(dest,OvReject{intentId:id,reason:reason as uint16,payer}.toCell());}
fun of_child(code: cell,id: uint64): AutoDeployAddress {
    val data=option_initial_child_data(contract.getAddress(),id);
    return {stateInit:{code,data}};
}
fun of_child_config(msg: OsCreate, activity: slice): cell {
    val p=msg.pools.load();
    if(msg.kind==OPTION_KIND_SHOUT){return OxShoutCfg{writer:msg.writer,pool:p.base,expiry:msg.expiry,
        cooldownSeconds:300,floorWindowSeconds:600,maxNotional:msg.maxNotional,strikeBps:msg.strikeBps,
        collateralMultiplierBps:msg.collateralMultiplierBps,
        activity:activity.isEmpty()?createEmptySlice():beginCell().storeRef(beginCell().storeSlice(activity).endCell()).endCell().beginParse()}.toCell();}
    return OxOutperfCfg{writer:msg.writer,basePool:p.base,quotePool:p.quote!,expiry:msg.expiry,
        maxNotional:msg.maxNotional,collateralMultiplierBps:msg.collateralMultiplierBps}.toCell();
}
const OF_DUE_SETTLED = 1 << 96;
@inline
fun of_due_key(id: uint64,s: FactorySeries): int {
    // An unsettled child still needs to release its pool checkpoint, even after purge.
    if(s.terminal!=0 && (s.purged || s.openNotional+s.pendingNotional==0)){return -1;}
    val terms=lazy s.terms.load();
    return (s.terminal!=0?OF_DUE_SETTLED:0) | (max(s.dueAt,terms.expiry)<<64) | id;
}
fun of_reindex(mutate due: map<uint97,bool>,oldKey: int,key: int) {
    if(key!=oldKey){
        if(oldKey>=0){due.delete(oldKey);}
        if(key>=0){due.set(key,true);}
    }
}
fun of_store(mutate st: FactoryStorage,policy: FactoryPolicy,id: uint64,s: FactorySeries) {
    st.policy=policy.toCell();st.series.set(id,s);st.save();
}
// Progress makes the series eligible now and clears its backoff.
fun of_due_reset(mutate s: FactorySeries) {
    s.dueTries=0;s.dueAt=blockchain.now();
}
// One bounded step per call: settle the earliest eligible unsettled series, else pay up to three positions of
// the earliest eligible settled one. The stepped series moves behind every other due series and backs off
// while it makes no progress. Every message carries its exact quote and the caller receives the remainder.
// A payout step that only passed released positions, with positions left to scan, is progress through the list:
// it does not count as a try, so a holder behind many early exercises is reached without any backoff.
fun of_due(mutate st: FactoryStorage,payer: address,value: coins,tick: uint64) {
    var policy=st.policy.load();val local=of_due_local();
    assert(value>=local+min(of_due_settle(),of_due_pay())) throw ERR_OPTIONS_CONFIG;
    val now=blockchain.now();var entry=policy.due.findFirst();
    val settle=entry.isFound && entry.getKey()<OF_DUE_SETTLED && (entry.getKey()>>64)<=now;
    if(!settle){entry=policy.due.findKeyGreaterOrEqual(OF_DUE_SETTLED);}
    if(!entry.isFound || ((entry.getKey()>>64) & 0xffffffff)>now){of_change(payer);return;}
    val id=(entry.getKey() & 0xffffffffffffffff) as uint64;var s=st.series.mustGet(id);val t=s.terms.load();
    var counted=true;
    if(settle){
        assert(value>=local+of_due_settle()) throw ERR_OPTIONS_CONFIG;
        createMessage({bounce:BounceMode.Only256BitsOfBody,dest:t.child,value:child_min_value(t.kind,OP_OX_DUE_SETTLE),
            body:OxDueSettle{queryId:tick,payer}}).send(SEND_MODE_PAY_FEES_SEPARATELY);
    }else{
        val limit=min(OPTION_DUE_POSITIONS,(value-local)/of_due_pay());assert(limit>0) throw ERR_OPTIONS_CONFIG;
        var cursor=s.dueCursor;var sent=0;var scanned=0;
        while(sent<limit && scanned<OPTION_DUE_SCAN){
            val next=s.positions.findKeyGreater(cursor);
            if(!next.isFound){cursor=0;break;}
            cursor=next.getKey();scanned+=1;
            if(!next.loadValue().released){
                createMessage({bounce:BounceMode.Only256BitsOfBody,dest:t.child,value:child_min_value(t.kind,OP_OX_SETTLE_Q),
                    body:OxSettleQ{tokenId:cursor,caller:payer,minPayout:0}}).send(SEND_MODE_PAY_FEES_SEPARATELY);
                sent+=1;
            }
        }
        s.dueCursor=cursor;counted=sent>0 || cursor==0;
    }
    if(counted){s.dueTries=min(s.dueTries+1,255);s.dueAt=now+of_due_backoff(s.dueTries);}else{s.dueAt=now;}
    of_reindex(mutate policy.due,entry.getKey(),of_due_key(id,s));
    of_store(mutate st,policy,id,s);of_change(payer);
}
fun of_terminal(mutate st: FactoryStorage,sender: address,msg: OxTerminal) {
    val found=st.series.get(msg.seriesId);if(!found.isFound){return;}var s=found.loadValue();
    if(sender!=s.terms.load().child || msg.state==0 || msg.state==3){return;}
    var policy=st.policy.load();val oldKey=of_due_key(msg.seriesId,s);of_due_reset(mutate s);
    if(s.terminal==0){s.terminal=msg.state;}
    of_reindex(mutate policy.due,oldKey,of_due_key(msg.seriesId,s));of_store(mutate st,policy,msg.seriesId,s);
    of_change(msg.caller);
}
// payer is the cancellation's sender; null when the admission's own value answers, which the buyer paid.
fun of_buy_reject(mutate st: FactoryStorage,tokenId: uint64,reason: int,payer: address?) {
    val found=st.pending.get(tokenId);if(!found.isFound){return;}
    val p=found.loadValue();var s=st.series.mustGet(p.seriesId);var policy=st.policy.load();
    if(s.terminal!=0 && s.pendingNotional+s.openNotional==p.notional){policy.due.delete(of_due_key(p.seriesId,s));}
    of_release_pending(mutate policy,mutate s,p,false);st.pending.delete(tokenId);
    of_store(mutate st,policy,p.seriesId,s);
    of_reject(st.peers.load().vault,tokenId,reason,payer==null?p.buyer:payer!);
}
fun of_create(mutate st: FactoryStorage,sender: address,value: coins,body: slice) {
    val peers=st.peers.load();assert(peers.manager!=null && sender==peers.manager!) throw ERR_GOVERNANCE_UNAUTHORIZED;
    val msg=OsCreate.fromSlice(body);var policy=st.policy.load();val old=st.series.get(msg.seriesId);
    assert(value>=of_min_value(OP_OS_CREATE)) throw ERR_OPTIONS_CONFIG;
    val code=msg.kind==OPTION_KIND_SHOUT?peers.shoutCode:peers.outperfCode;
    val child=of_child(code,msg.seriesId);
    if(old.isFound){assert(old.loadValue().terms.load().creation.hash()==body.toCell().hash()) throw ERR_OPTIONS_CONFIG;}
    else{
        val pools=msg.pools.load();val minCollateral=msg.kind==OPTION_KIND_SHOUT?policy.shoutCollateral:policy.outperfCollateral;
        assert(msg.seriesId>0 && (msg.kind==1 || msg.kind==2) && blockchain.now()<msg.expiry-OPTION_BUY_CUTOFF
            && msg.expiry<=blockchain.now()+OPTION_MAX_TENOR && msg.maxNotional>=OPTION_MIN_NOTIONAL
            && msg.maxNotional<=OPTION_MAX_NOTIONAL && msg.collateralMultiplierBps>0
            && msg.collateralMultiplierBps>=minCollateral && msg.premiumBps>0 && msg.strikeBps>0
            && policy.seriesCount<OPTION_MAX_SERIES && option_basechain(msg.writer)
            && msg.writer!=st.gate.governance && msg.writer!=contract.getAddress() && msg.writer!=sender
            && option_basechain(pools.base) && (msg.kind!=2 || (pools.quote!=null
                && option_basechain(pools.quote!) && pools.quote!=pools.base))) throw ERR_OPTIONS_CONFIG;
        val terms=FactoryTerms{writer:msg.writer,child:child.calculateAddress(),kind:msg.kind,expiry:msg.expiry,
            maxNotional:msg.maxNotional,premiumBps:msg.premiumBps,collateralBps:msg.collateralMultiplierBps,
            requiredReserve:of_ceil_bps(msg.maxNotional,msg.collateralMultiplierBps),creation:msg.toCell()};
        val s=FactorySeries{terms:terms.toCell(),funded:0,fundIntent:0,withdrawnBacking:0,locked:0,pendingLock:0,
            pendingNotional:0,openNotional:0,purged:false,recordCount:0,terminal:0,dueAt:0,dueCursor:0,dueTries:0,positions:createEmptyMap()};
        policy.seriesCount+=1;policy.due.set(of_due_key(msg.seriesId,s),true);
        of_store(mutate st,policy,msg.seriesId,s);reserveGramsOnBalance(option_series_rent(),RESERVE_MODE_EXACT_AMOUNT);
    }
    createMessage({bounce:BounceMode.Only256BitsOfBody,dest:child,value:0,body:of_child_config(msg, peers.activity)})
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
fun of_admit(mutate st: FactoryStorage,msg: OvAdmit,value: coins) {
    val vault=st.peers.load().vault;val found=st.series.get(msg.seriesId);
    if(!found.isFound || msg.intentId==0 || (msg.kind!=1 && msg.kind!=2)){of_reject(vault,msg.intentId,1,msg.from);return;}
    var s=found.loadValue();val t=s.terms.load();var policy=st.policy.load();
    if(msg.kind==1 && s.fundIntent==msg.intentId && msg.from==t.writer && msg.amount==t.requiredReserve){
        of_commit(vault,msg.intentId,1,msg.seriesId,0,0,0,t.expiry,msg.from);return;
    }
    val committed=s.positions.get(msg.intentId);
    if(msg.kind==2 && committed.isFound){
        val p=committed.loadValue();
        assert(p.buyer==msg.from && p.notional==msg.notional && p.net+p.fee==msg.amount) throw ERR_OPTIONS_CONFIG;
        of_commit(vault,msg.intentId,2,msg.seriesId,p.net,p.fee,p.lock,t.expiry,msg.from);return;
    }
    val pending=st.pending.get(msg.intentId);
    if(pending.isFound){
        val p=pending.loadValue();assert(msg.kind==2 && p.seriesId==msg.seriesId && p.buyer==msg.from
            && p.notional==msg.notional && p.net+p.fee==msg.amount) throw ERR_OPTIONS_CONFIG;
        of_send(t.child,OxBuy{tokenId:msg.intentId,owner:p.buyer,notional:p.notional,net:p.net,lock:p.lock}.toCell());return;
    }
    if(st.gate.withdrawalsOnly || s.purged){of_reject(vault,msg.intentId,2,msg.from);return;}
    if(msg.kind==1){
        if(s.fundIntent!=0 || msg.from!=t.writer || msg.amount!=t.requiredReserve
            || blockchain.now()>=t.expiry-OPTION_BUY_CUTOFF){of_reject(vault,msg.intentId,3,msg.from);return;}
        s.fundIntent=msg.intentId;s.funded=msg.amount;policy.fundedTotal+=msg.amount;
        policy.bumpActive=of_bump(policy,of_utilisation(policy.lockedTotal,policy.fundedTotal));
        of_store(mutate st,policy,msg.seriesId,s);of_commit(vault,msg.intentId,1,msg.seriesId,0,0,0,t.expiry,msg.from);return;
    }
    val q=of_quote(policy,s,msg.notional);
    if(q.status!=0 || q.net+q.fee!=msg.amount){of_reject(vault,msg.intentId,q.status==0?8:q.status,msg.from);return;}
    if(value<of_local_value()+child_min_value(t.kind,OP_OX_BUY)+of_record_rent()){of_reject(vault,msg.intentId,5,msg.from);return;}
    val p=PendingBuy{seriesId:msg.seriesId,buyer:msg.from,notional:msg.notional,net:q.net,fee:q.fee,lock:q.lock};
    policy.cap=cap_add(policy.cap,msg.notional);policy.pendingNotional+=msg.notional;policy.lockedTotal+=q.lock;
    policy.recordCount+=1;policy.bumpActive=q.bump;s.recordCount+=1;s.pendingLock+=q.lock;s.pendingNotional+=msg.notional;
    st.pending.set(msg.intentId,p);of_store(mutate st,policy,msg.seriesId,s);reserveGramsOnBalance(of_record_rent(),RESERVE_MODE_EXACT_AMOUNT);
    of_send(t.child,OxBuy{tokenId:msg.intentId,owner:msg.from,notional:msg.notional,net:q.net,lock:q.lock}.toCell());
}
fun of_buy_answer(mutate st: FactoryStorage,sender: address,seriesId: uint64,tokenId: uint64,accepted: bool,reason: int) {
    val found=st.series.get(seriesId);if(!found.isFound){return;}var s=found.loadValue();val t=s.terms.load();
    if(sender!=t.child){return;}val pending=st.pending.get(tokenId);
    if(!pending.isFound || pending.loadValue().seriesId!=seriesId){
        // A duplicate ACK must never erase an already committed child's outcome.
        if(accepted && !s.positions.exists(tokenId) && !s.purged){of_send(sender,OxBuyAbort{tokenId}.toCell());}return;
    }
    if(!accepted){of_buy_reject(mutate st,tokenId,reason,null);return;}
    val p=pending.loadValue();var policy=st.policy.load();of_release_pending(mutate policy,mutate s,p,true);
    s.positions.set(tokenId,FactoryPosition{buyer:p.buyer,notional:p.notional,net:p.net,fee:p.fee,lock:p.lock,released:false});
    st.pending.delete(tokenId);of_store(mutate st,policy,seriesId,s);
    of_commit(st.peers.load().vault,tokenId,2,seriesId,p.net,p.fee,p.lock,t.expiry,p.buyer);
}
fun of_cancel(mutate st: FactoryStorage,msg: OvCancel) {
    val vault=st.peers.load().vault;val found=st.series.get(msg.seriesId);
    if(!found.isFound){of_reject(vault,msg.intentId,1,msg.payer);return;}val s=found.loadValue();val t=s.terms.load();
    val pending=st.pending.get(msg.intentId);
    if(pending.isFound && msg.kind==2 && pending.loadValue().seriesId==msg.seriesId){of_buy_reject(mutate st,msg.intentId,5,msg.payer);return;}
    val p=s.positions.get(msg.intentId);
    if(msg.kind==2 && !s.purged && p.isFound){val v=p.loadValue();of_commit(vault,msg.intentId,2,msg.seriesId,v.net,v.fee,v.lock,t.expiry,msg.payer);return;}
    if(msg.kind==1 && s.fundIntent==msg.intentId){of_commit(vault,msg.intentId,1,msg.seriesId,0,0,0,t.expiry,msg.payer);return;}
    of_reject(vault,msg.intentId,1,msg.payer);
}
// Only the vault sends a purge, and only while it holds no unresolved buy of the series. A series not yet purgeable
// stays as it is; the payer gets the change either way.
fun of_purge(mutate st: FactoryStorage,msg: OfPurge) {
    val found=st.series.get(msg.seriesId);
    if(found.isFound){
        var s=found.loadValue();
        if(!s.purged && blockchain.now()>=s.terms.load().expiry+OPTION_BUY_CUTOFF+2592000 && s.openNotional==0 && s.pendingLock==0){
            var p=st.policy.load();p.recordCount-=s.recordCount;s.recordCount=0;s.positions=createEmptyMap();s.purged=true;of_store(mutate st,p,msg.seriesId,s);
        }
    }
    of_change(msg.payer);
}
fun of_settle(mutate st: FactoryStorage,sender: address,msg: OxSettleR) {
    val found=st.series.get(msg.seriesId);if(!found.isFound){return;}var s=found.loadValue();val t=lazy s.terms.load();
    if(sender!=t.child){return;}if(msg.status==0){of_change(msg.caller);return;}
    if(msg.status>2){return;}val foundPosition=s.positions.get(msg.tokenId);var payout=msg.payout;
    if(!s.purged){
        if(!foundPosition.isFound){of_change(msg.caller);return;}var p=foundPosition.loadValue();
        if(msg.holder!=p.buyer){return;}payout=min(payout,p.lock);
        if(!p.released){
            var policy=st.policy.load();val oldKey=of_due_key(msg.seriesId,s);of_due_reset(mutate s);
            p.released=true;policy.cap=cap_sub(policy.cap,p.notional);
            policy.lockedTotal-=p.lock;s.locked-=p.lock;s.openNotional-=p.notional;
            if(msg.status==1){s.funded-=payout;policy.fundedTotal-=payout;}
            policy.bumpActive=of_bump(policy,of_utilisation(policy.lockedTotal,policy.fundedTotal));
            s.positions.set(msg.tokenId,p);of_reindex(mutate policy.due,oldKey,of_due_key(msg.seriesId,s));
            of_store(mutate st,policy,msg.seriesId,s);
        }
    }
    if(msg.status==1){of_send(st.peers.load().vault,OvSettle{seriesId:msg.seriesId,tokenId:msg.tokenId,holder:msg.holder,payout,caller:msg.caller}.toCell());}
    else{of_send(st.peers.load().vault,VoidRefund{queryId:msg.tokenId,seriesId:msg.seriesId,tokenId:msg.tokenId,holder:msg.holder,caller:msg.caller}.toCell());}
}
fun onBouncedMessage(in: InMessageBounced) {
    var body=in.bouncedBody;if(body.remainingBitsCount()<128 || body.loadUint(32)!=0xffffffff
        || body.loadUint(32)!=OP_OX_BUY){return;}val id=body.loadUint(64);var st=FactoryStorage.load();val p=st.pending.get(id);
    if(!p.isFound || st.series.mustGet(p.loadValue().seriesId).terms.load().child!=in.senderAddress){return;}
    of_reserve(in.valueCoins,0);of_buy_reject(mutate st,id,5,null);
}
fun onInternalMessage(in: InMessage) {
    if(in.body.isEmpty()){return;}assert(in.body.remainingBitsCount()>=32) throw ERR_OPTIONS_CONFIG;
    var st=FactoryStorage.load();val op=in.body.preloadUint(32);val peers=lazy st.peers.load();of_reserve(in.valueCoins,0);
    if(gate_handle(mutate st.gate,in.senderAddress,in.body)){st.save();of_change(in.senderAddress);return;}
    if(op==OP_OS_CREATE){of_create(mutate st,in.senderAddress,in.valueCoins,in.body);return;}
    if(op==OP_OV_ADMIT || op==OP_OV_CANCEL || op==OP_OPTION_WITHDRAW_REQUEST || op==OP_OF_PURGE){
        assert(in.senderAddress==peers.vault) throw ERR_GOVERNANCE_UNAUTHORIZED;
        if(op==OP_OV_ADMIT){of_admit(mutate st,OvAdmit.fromSlice(in.body),in.valueCoins);return;}
        if(op==OP_OV_CANCEL){of_cancel(mutate st,OvCancel.fromSlice(in.body));return;}
        if(op==OP_OF_PURGE){of_purge(mutate st,OfPurge.fromSlice(in.body));return;}
        val msg=OptionWithdrawRequest.fromSlice(in.body);var s=st.series.mustGet(msg.seriesId);var policy=st.policy.load();
        assert(blockchain.now()>=s.terms.load().expiry && s.fundIntent!=0) throw ERR_OPTIONS_CONFIG;
        if(msg.cumulativeBacking>s.withdrawnBacking){val delta=msg.cumulativeBacking-s.withdrawnBacking;
            assert(s.funded>=s.locked+s.pendingLock+delta) throw ERR_OPTIONS_CONFIG;
            s.funded-=delta;policy.fundedTotal-=delta;s.withdrawnBacking=msg.cumulativeBacking;
            policy.bumpActive=of_bump(policy,of_utilisation(policy.lockedTotal,policy.fundedTotal));of_store(mutate st,policy,msg.seriesId,s);
        }
        of_send(peers.vault,OptionWithdrawAck{seriesId:msg.seriesId,cumulativeBacking:s.withdrawnBacking,payer:msg.payer}.toCell());return;
    }
    if(op==OP_OX_BUY_OK){val msg=OxBuyOk.fromSlice(in.body);of_buy_answer(mutate st,in.senderAddress,msg.seriesId,msg.tokenId,true,0);return;}
    if(op==OP_OX_BUY_NO){val msg=OxBuyNo.fromSlice(in.body);of_buy_answer(mutate st,in.senderAddress,msg.seriesId,msg.tokenId,false,msg.reason);return;}
    if(op==OP_OX_SETTLE_R){of_settle(mutate st,in.senderAddress,OxSettleR.fromSlice(in.body));return;}
    if(op==OP_OX_TERMINAL){of_terminal(mutate st,in.senderAddress,OxTerminal.fromSlice(in.body));return;}
    if(op==OP_OF_DUE){val msg=OfDue.fromSlice(in.body);of_due(mutate st,in.senderAddress,in.valueCoins,msg.tick);return;}
    if(op==OP_FACTORY_EXERCISE || op==OP_OF_EXERCISE){
        var id:uint64=0;var token:uint64=0;var minimum:coins=0;
        if(op==OP_FACTORY_EXERCISE){val msg=FactoryExercise.fromSlice(in.body);id=msg.seriesId;token=msg.tokenId;}
        else{val msg=OfExercise.fromSlice(in.body);id=msg.seriesId;token=msg.tokenId;minimum=msg.minPayout;assert(minimum>0) throw ERR_OPTIONS_CONFIG;}
        val s=st.series.mustGet(id);val t=s.terms.load();assert(in.valueCoins>=of_min_value(op)
            && (op==OP_FACTORY_EXERCISE || blockchain.now()<t.expiry)) throw ERR_OPTIONS_CONFIG;
        of_send(t.child,OxSettleQ{tokenId:token,caller:in.senderAddress,minPayout:minimum}.toCell());return;
    }
    gate_require_governance(st.gate,in.senderAddress);assert(in.valueCoins>=of_min_value(op)) throw ERR_OPTIONS_CONFIG;
    var policy=st.policy.load();
    if(op==OP_OF_CONFIG){val msg=OfConfig.fromSlice(in.body);var next=peers;
        assert(option_basechain(msg.manager) && (peers.manager==null || peers.manager==msg.manager)
            && msg.manager!=contract.getAddress()) throw ERR_OPTIONS_CONFIG;next.manager=msg.manager;st.peers=next.toCell();
    }else if(op==OP_OF_FEE){val msg=OfFee.fromSlice(in.body);assert(msg.protocolFeeBps<=10000) throw ERR_OPTIONS_CONFIG;policy.protocolFeeBps=msg.protocolFeeBps;
    }else if(op==OP_OPTION_SET_CAP){val msg=OptionSetCap.fromSlice(in.body);val(next,ok)=cap_set(policy.cap,OPTIONS_AGGREGATE_NOTIONAL_CEILING,msg.cap);
        assert(ok) throw ERR_OPTIONS_CONFIG;policy.cap=next;
    }else if(op==OP_SET_UTILISATION_GUARD){val msg=SetUtilisationGuard.fromSlice(in.body);
        assert(msg.bumpActivateBps>0 && msg.bumpActivateBps<=10000 && msg.bumpDeactivateBps<msg.bumpActivateBps
            && msg.pauseThresholdBps>msg.bumpActivateBps && msg.pauseThresholdBps<=10000 && msg.bumpPercentBps<=20000) throw ERR_OPTIONS_CONFIG;
        policy.bumpActivate=msg.bumpActivateBps;policy.bumpDeactivate=msg.bumpDeactivateBps;policy.pauseThreshold=msg.pauseThresholdBps;policy.bumpPercent=msg.bumpPercentBps;
        policy.bumpActive=of_bump(policy,of_utilisation(policy.lockedTotal,policy.fundedTotal));
    }else if(op==OP_SET_COLLATERAL_MULTIPLIER){val msg=SetCollateralMultiplier.fromSlice(in.body);assert((msg.optionKind==1 || msg.optionKind==2)
            && msg.multiplierBps>=OPTION_MIN_COLLATERAL_BPS && msg.multiplierBps<=OPTION_MAX_COLLATERAL_BPS) throw ERR_OPTIONS_CONFIG;
        if(msg.optionKind==1){policy.shoutCollateral=msg.multiplierBps;}else{policy.outperfCollateral=msg.multiplierBps;}
    }else{throw ERR_OPTIONS_CONFIG;}
    st.policy=policy.toCell();st.save();of_change(in.senderAddress);
}
get fun get_min_value(op: int): coins {return of_min_value(op);}
get fun get_activity_relay(): address? { return platform_activity_peer(FactoryStorage.load().peers.load().activity); }
get fun get_factory(): (address,bool,cell,cell) {val s=FactoryStorage.load();return(s.gate.governance,s.gate.withdrawalsOnly,s.peers,s.policy);}
get fun series_info(id: uint64): cell? {val s=FactoryStorage.load().series.get(id);return s.isFound?s.loadValue().toCell():null;}
get fun position_info(id: uint64,tokenId: uint64): cell? {
    val s=FactoryStorage.load().series.get(id);if(!s.isFound){return null;}val p=s.loadValue().positions.get(tokenId);return p.isFound?p.loadValue().toCell():null;
}
get fun get_pending_buy(id: uint64): cell? {val p=FactoryStorage.load().pending.get(id);return p.isFound?p.loadValue().toCell():null;}
get fun get_exposure_cap(scope: int): (coins,coins,coins,coins) {assert(scope==0) throw ERR_OPTIONS_CONFIG;val p=FactoryStorage.load().policy.load();return(p.cap.used,p.pendingNotional,p.cap.operatingCap,OPTIONS_AGGREGATE_NOTIONAL_CEILING);}
get fun buy_quote(id: uint64,notional: coins): (int,coins,coins,coins,int,bool) {
    val st=FactoryStorage.load();val s=st.series.get(id);if(!s.isFound || st.gate.withdrawalsOnly){return(1,0,0,0,0,false);}
    val q=of_quote(st.policy.load(),s.loadValue(),notional);return(q.status,q.net,q.fee,q.lock,q.utilisation,q.bump);
}
get fun get_rent_runway(): (coins,coins) {val p=FactoryStorage.load().policy.load();return(contract.getOriginalBalance(),
    calculateStorageFee(BASECHAIN,31536000,300000+p.seriesCount*5000+p.recordCount*2400,512+p.seriesCount*12+p.recordCount*8));}
get fun get_capacity(): (int,int) {return(OPTION_MAX_SERIES,OPTION_MAX_FACTORY_RECORDS);}
get fun get_due(): map<uint97,bool> {return FactoryStorage.load().policy.load().due;}

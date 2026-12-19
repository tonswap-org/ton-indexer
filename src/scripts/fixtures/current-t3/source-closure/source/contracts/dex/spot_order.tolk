tolk 1.5.0

import "@gen/op/tep";
import "./spot_order_messages";
import "@stdlib/gas-payments";
import "@gen/op/orders";
import "@gen/op/dex";
import "../shared/dex/swap_payload";
import "../shared/jetton/tep74_codec";
import "../shared/jetton/jetton_quotes";
import "../shared/jetton/jetton_slots";
import "../shared/jetton/tep89_codec";
import "@gen/op/jetton";
import "@gen/op/t3";

fun OrderStorage.load(): OrderStorage { return OrderStorage.fromCell(contract.getData()); }
fun OrderStorage.save(mutate self,b: OrderBody){ self.body=b.toCell(); contract.setData(self.toCell()); }
fun order_pass(to: address,funds: coins,body: cell){
    // An automated attempt is its own keeper: returned transport stays as execution budget.
    if(to==contract.getAddress()){return;}
    reserveGramsOnBalance(max(contract.getOriginalBalance()-funds,0),RESERVE_MODE_EXACT_AMOUNT);
    createMessage({bounce:BounceMode.NoBounce,dest:to,value:0,body}).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}
// A closed order keeps the balance it held before, which close left at its reserve and any late refund's budget.
// Other value that reaches it goes on to the owner. The owner's own value stays, so nothing can ping-pong.
fun order_closed_pass(st: OrderStorage,sender: address,value: coins,body: cell){
    if(sender!=st.owner){order_pass(st.owner,value,body);}
}
fun order_late_need(n: OrderNums): coins {
    return ORDER_CLOSED_RESERVE+jetton_leg_value(n.walletGas,n.walletGram,n.walletBudget.load(),0,0,0,ORDER_CLOSED_BOUNCE_GAS)
        +order_refund_forward()+calculateForwardFee(BASECHAIN,1000,1);
}
fun order_send_late(st: OrderStorage,wallet: address,amount: coins){
    reserveGramsOnBalance(ORDER_CLOSED_RESERVE,RESERVE_MODE_EXACT_AMOUNT);
    createMessage({bounce:BounceMode.Only256BitsOfBody,dest:wallet,value:0,
        body:tep74_transfer_body_from(0,amount,st.owner,st.owner,0,null)})
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
// No refund can follow for the attempt away at close, so its late-refund budget goes to the owner.
fun order_release(st: OrderStorage){
    reserveGramsOnBalance(ORDER_CLOSED_RESERVE,RESERVE_MODE_AT_MOST);
    createMessage({bounce:BounceMode.NoBounce,dest:st.owner,value:0,body:createEmptyCell()}).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}
@inline_ref
fun order_close(mutate st: OrderStorage,mutate b: OrderBody,nums: Cell<OrderNums>,peers: OrderPeers,reason: int,payer: address,reward: coins,payerBody: cell){
    val n=lazy OrderNums.fromCell(nums);
    val away=b.state==ORDER_EXECUTING && !b.refundSeen ? order_slice(n.amountIn,n.slices,b.executedSlices) : (0 as coins);
    val refund=n.amountIn-order_sold(n.amountIn,n.slices,b.executedSlices)-away;
    assert (refund == 0 || peers.inputWallet != null) throw ERR_ORDER_SLOT;
    val leg=refund>0?jetton_leg_value(n.walletGas,n.walletGram,n.walletBudget.load(),0,0,0,ORDER_CLOSED_BOUNCE_GAS):(0 as coins);
    val queued=b.queuedKey;
    b.state=ORDER_CLOSED; b.closeReason=reason as uint2; b.queuedKey=0; st.save(b);
    if(refund>0){
        createMessage({bounce:BounceMode.Only256BitsOfBody,dest:peers.inputWallet!,value:leg,
            body:tep74_transfer_body_from(0,refund,st.owner,st.owner,0,null)})
            .send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
    }
    if(order_queued(queued)){
        createMessage({bounce:BounceMode.NoBounce,dest:st.factory,value:order_due_value(),
            body:order_due(st,0,queued,0,0,st.owner)})
            .send(SEND_MODE_REGULAR | SEND_MODE_IGNORE_ERRORS);
    }
    val notice=OrderClosed{reason:reason as uint8,executedSlices:b.executedSlices,refund,away}.toCell();
    reserveGramsOnBalance(ORDER_CLOSED_RESERVE,RESERVE_MODE_AT_MOST);
    if(payer!=st.owner && payer!=contract.getAddress()){
        // Mode 64 returns this transaction's unspent inbound value and the earned reward.
        createMessage({bounce:BounceMode.NoBounce,dest:payer,value:reward,body:payerBody})
            .send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
    }
    // Protect the earned reward first. Rent on the waiting order has its own allocation.
    if(away>0){reserveGramsOnBalance(order_leg(n,0,0,0,ORDER_CLOSED_BOUNCE_GAS)+order_late_refund_fees(),RESERVE_MODE_AT_MOST);}
    createMessage({bounce:BounceMode.NoBounce,dest:st.owner,value:0,body:notice}).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}
@inline_ref
fun order_finish_refund(mutate st: OrderStorage,mutate b: OrderBody,value: coins){
    val peers=b.peers.load(); val t=lazy OrderTerms.fromCell(b.terms);
    if(b.refusal==0 || !b.refundSeen){st.save(b);order_pass(peers.keeper!,value,createEmptyCell());return;}
    b.state=ORDER_ACTIVE; b.attemptAt=blockchain.now(); order_miss(mutate b,peers);
    val reply=KeeperPaid{execId:b.execId,status:b.refusal as uint8,tip:0}.toCell();
    if(b.cancelRequested){order_close(mutate st,mutate b,t.nums,peers,ORDER_CANCELLED,peers.keeper!,0,reply);}
    else{st.save(b);order_pass(peers.keeper!,value,reply);}
}
fun order_miss(mutate b: OrderBody,peers: OrderPeers){
    if(peers.keeper!=null && peers.keeper! == contract.getAddress() && b.misses<ORDER_AUTO_BACKOFF_MAX){b.misses+=1;}
}
fun order_due(st: OrderStorage,queryId: uint64,was: int,next: int,paid: coins,payer: address): cell {
    return OrderDue{queryId,was:was as uint64,next:next as uint32,paid,payer,owner:st.owner,nonce:st.nonce}.toCell();
}
fun order_dispatch(mutate st: OrderStorage,mutate b: OrderBody,mutate peers: OrderPeers,t: OrderTerms,n: OrderNums,keeper: address,forwardGram: coins,leg: coins){
    b.execId+=1;b.attemptAt=blockchain.now();b.state=ORDER_EXECUTING;b.refundSeen=false;b.refundKind=0;b.refusal=0;
    peers.prevKeeper=peers.keeper;peers.keeper=keeper;b.peers=peers.toCell();st.save(b);
    val amount=order_slice(n.amountIn,n.slices,b.executedSlices);
    val payload=Swap{minOut:(amount*n.minOutTotal+n.amountIn-1)/n.amountIn,deadline:n.expiresAt,recipient:t.recipient,
        refundTo:contract.getAddress(),notifyOrigin:true,fwdGram:0,refundFwdGram:order_refund_forward(),fwdPayload:null}.toCell();
    createMessage({bounce:BounceMode.Only256BitsOfBody,dest:peers.inputWallet!,value:leg,
        body:tep74_transfer_body_from(ORDER_EXEC_DOMAIN | b.execId,amount,t.pool,keeper,forwardGram,payload)})
        .send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
fun order_ready_at(n: OrderNums,b: OrderBody,backoff: bool): int {
    val schedule=b.executedSlices==0?(n.startAt as int):b.lastExecutedAt+n.interval;
    return max(schedule,b.execId==0?0:b.attemptAt+(backoff?ORDER_ATTEMPT_GAP<<b.misses:ORDER_ATTEMPT_GAP));
}
// The factory only names this order, its row and the payer. Every decision uses this order's own terms,
// state and balance. An automated attempt has exactly the manual eligibility, minimum output and pool, with
// this order as keeper. Attempts and intermediate pokes never spend below the floor, which reserves the
// closing refund and one final poke. An order that cannot fund an attempt or a poke keeps its row at expiry,
// where the next ordinary activity closes it and refunds the input. A lost reply leaves the row leased, so
// it is poked again later and the stale key cannot move it.
fun order_poke(mutate st: OrderStorage,mutate b: OrderBody,sender: address,value: coins,body: slice){
    val msg=OrderPoke.fromSlice(body);assert(sender==st.factory) throw ERR_ORDER_AUTH;
    val t=b.terms.load();val n=t.nums.load();var peers=b.peers.load();
    val now=blockchain.now();val before=contract.getOriginalBalance()-value;
    val charge=order_poke_charge();val floor=order_close_balance(n,b,true)+charge;val cost=min(msg.cost,charge) as coins;
    var paid=before>=floor+cost?cost:(0 as coins);
    var next=0;var dispatch=false;
    // A row under another seq comes from a repeated creation and is removed.
    if(order_auto(n,st.factory) && b.state!=ORDER_CLOSED && order_queued(b.queuedKey) && order_seq(msg.key)==order_seq(b.queuedKey)){
        val stuckAt=b.attemptAt+ORDER_STUCK_TIMEOUT;
        val awaitingWallet = peers.inputWallet == null && now >= n.expiresAt;
        if (awaitingWallet) {
            // Original funding can arrive before the discovery reply. Preserve both the refund and its gas.
            if (!b.cancelRequested) { b.closeReason = ORDER_EXPIRED; }
            b.cancelRequested = true;
            paid = 0;
        }
        if(!awaitingWallet && now>=n.expiresAt && (b.state==ORDER_ACTIVE || now>=stuckAt)){
            // The input refund comes first; the payer is repaid from what the reserve has left.
            paid=min(cost,max(before-order_refund_need(n,b,b.state==ORDER_EXECUTING),0)) as coins;b.queuedKey=0;
            order_close(mutate st,mutate b,t.nums,peers,ORDER_EXPIRED,st.factory,paid,order_due(st,msg.queryId,msg.key,0,paid,msg.payer));
            return;
        }
        if(b.state==ORDER_EXECUTING){next=now<stuckAt?min(now+ORDER_AUTO_RETRY,stuckAt):n.expiresAt;}
        else if(peers.inputWallet==null){
            next=now+ORDER_AUTO_RETRY;
            val discovery = jetton_discover_value(n.walletGram);
            if (now >= max(n.startAt,b.attemptAt) + ORDER_AUTO_RETRY
                    && before >= floor + cost + discovery + calculateForwardFee(BASECHAIN,1000,2)) {
                // A funded ordinary action can retry a lost TEP-89 request without spending the refund reserve.
                b.attemptAt = now;
                createMessage({bounce:BounceMode.Only256BitsOfBody,dest:t.inputMaster,value:discovery,
                    body:tep89_provide_body(0,contract.getAddress())}).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
            }
        }
        else{
            val at=order_ready_at(n,b,true);
            if(now<at){next=at;}
            else if(paid>0 && b.execId<4294967295 && before>=floor+cost+order_auto_dispatch(n)){
                dispatch=true;next=now+max(n.interval,ORDER_ATTEMPT_GAP<<b.misses);
            }else{next=n.expiresAt;}
        }
        // Unpaid, only the next unavoidable step stays scheduled.
        if(paid==0 && !awaitingWallet){next=b.state==ORDER_EXECUTING && now<stuckAt?stuckAt:n.expiresAt;}
        if(next>n.expiresAt && now<n.expiresAt){next=n.expiresAt;}
        b.queuedKey=(next<<32)|order_seq(msg.key);
    }
    if(dispatch){val fwd=order_forward_floor(n);order_dispatch(mutate st,mutate b,mutate peers,t,n,contract.getAddress(),fwd,order_leg(n,fwd,972,1,ORDER_BOUNCE_GAS));}
    else{st.save(b);}
    createMessage({bounce:BounceMode.Only256BitsOfBody,dest:st.factory,value:paid,
        body:order_due(st,msg.queryId,msg.key,next,paid,msg.payer)})
        .send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS);
}
// The configured pool's refund of this order's attempt execId for exactly amount: sent directly, or as the payout of
// the debt that refund became, whose claim receipt wraps the refund's own result (the ledger accepts a receipt only
// as the marker and one reference). Only that pool can be the source owner of a credit, and only this order's own
// dispatch makes the pool name the order as origin under that query ID, so whoever claims the debt settles it.
fun order_refund_of(c: JettonCredit,pool: address,execId: int,amount: coins): bool {
    if(c.from!=pool || c.queryId!=(ORDER_EXEC_DOMAIN | execId) || c.amount!=amount){return false;}
    val result=swap_result_try_parse(c.claimReceipt ? c.payload.preloadRef().beginParse() : c.payload);
    return result!=null && result.status==SWAP_REFUND && result.queryId==c.queryId && result.origin==contract.getAddress()
        && result.amountIn==c.amount && result.amountOut==0 && result.user==null;
}
fun order_credit(sender: address,value: coins,body: slice){
    var st=OrderStorage.load(); if(st.body==null){return;} var b=st.body!.load(); val peers=b.peers.load();
    val ours=peers.inputWallet!=null && sender==peers.inputWallet!;
    val c=ours?jetton_parse_notification(0,body):null; val t=lazy OrderTerms.fromCell(b.terms); val n=lazy OrderNums.fromCell(t.nums);
    if(b.state==ORDER_CLOSED){
        // A genuine late credit can use the retained leg and its own attachment; other value goes on to the owner.
        if(c==null || !c.payloadOk || b.refundSeen || !order_refund_of(c,t.pool,b.execId,order_slice(n.amountIn,n.slices,b.executedSlices))
            || contract.getOriginalBalance()<order_late_need(n)){
            order_closed_pass(st,sender,value,createEmptyCell());return;
        }
        b.refundSeen=true; b.refundKind=(c.claimReceipt ? 2 : 1) as uint2; st.save(b);
        order_send_late(st,peers.inputWallet!,c.amount);
        return;
    }
    if(c==null || !c.payloadOk){return;}
    if(c.from==st.owner && c.amount==n.amountIn && c.payload.isEmpty() && b.state==ORDER_ACTIVE
        && !b.cancelRequested && b.executedSlices==0 && order_auto(n,st.factory) && value>=order_funding_notice_value()){
        reserveGramsOnBalance(max(contract.getOriginalBalance()-value,0),RESERVE_MODE_EXACT_AMOUNT);
        createMessage({bounce:BounceMode.NoBounce,dest:st.factory,value:0,body:OrderFundingActivity{owner:st.owner,nonce:st.nonce}})
            .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        return;
    }
    if(b.state!=ORDER_EXECUTING || b.refundSeen || !order_refund_of(c,t.pool,b.execId,order_slice(n.amountIn,n.slices,b.executedSlices))){return;}
    b.refundSeen=true; b.refundKind=(c.claimReceipt ? 2 : 1) as uint2; order_finish_refund(mutate st,mutate b,value);
}
fun order_outcome(sender: address,value: coins,body: slice){
    var st=OrderStorage.load(); if(st.body==null){return;} var b=st.body!.load(); val t=lazy OrderTerms.fromCell(b.terms);
    assert(sender==t.pool) throw ERR_ORDER_AUTH;
    val msg=swap_outcome_try_parse(body); val n=lazy OrderNums.fromCell(t.nums);
    if(b.state==ORDER_CLOSED){
        // The pool answers each dispatch once, so only the attempt away at close can still be answered here, and
        // its execution means no refund follows. The answer is unique, so nothing needs recording.
        if(msg!=null && msg.status==SWAP_EXECUTED && !b.refundSeen && b.refusal==0 && msg.queryId==(ORDER_EXEC_DOMAIN | b.execId)
            && msg.inSide==t.sellIndex && msg.amountIn==order_slice(n.amountIn,n.slices,b.executedSlices)){
            order_release(st);
        }else{order_closed_pass(st,sender,value,createEmptyCell());}
        return;
    }
    if(msg==null || b.state!=ORDER_EXECUTING || msg.queryId!=(ORDER_EXEC_DOMAIN | b.execId)
        || msg.inSide!=t.sellIndex || msg.amountIn!=order_slice(n.amountIn,n.slices,b.executedSlices) || b.refusal!=0){return;}
    if(msg.status!=SWAP_EXECUTED){b.refusal=msg.status as uint2;order_finish_refund(mutate st,mutate b,value);return;}
    val peers=b.peers.load();val keeper=peers.keeper!; b.executedSlices+=1; b.lastExecutedAt=b.attemptAt; b.attemptAt=blockchain.now(); b.state=ORDER_ACTIVE; b.misses=0;
    val reply=KeeperPaid{execId:b.execId,status:0,tip:n.tipPerSlice}.toCell();
    if(b.executedSlices==n.slices || b.cancelRequested){order_close(mutate st,mutate b,t.nums,peers,b.executedSlices==n.slices?ORDER_FILLED:ORDER_CANCELLED,keeper,n.tipPerSlice,reply);}
    else{st.save(b);order_pass(keeper,value+n.tipPerSlice,reply);}
}
fun onBouncedMessage(in: InMessageBounced){
    var st=OrderStorage.load();if(st.body==null){return;}var b=st.body!.load();val peers=b.peers.load();
    val t=lazy OrderTerms.fromCell(b.terms);val n=lazy OrderNums.fromCell(t.nums);
    // Only the current attempt's own transfer, refused by the order's own wallet, proves that slice never left.
    var own=false;var body=in.bouncedBody;
    if(peers.inputWallet!=null && in.senderAddress==peers.inputWallet! && body.remainingBitsCount()>=128
        && body.loadUint(32)==0xffffffff && body.loadUint(32)==OP_TEP74_TRANSFER){
        val queryId=body.loadUint(64);val amount=body.tryLoadCoins();
        own=amount!=null && queryId==(ORDER_EXEC_DOMAIN | b.execId) && amount==order_slice(n.amountIn,n.slices,b.executedSlices);
    }
    if(b.state==ORDER_CLOSED){
        if(own && !b.refundSeen && b.refusal==0){
            // The away slice came back to the order's wallet directly: it is returned once, like a direct late refund.
            b.refundSeen=true; b.refundKind=1; st.save(b);
            if(contract.getOriginalBalance()>=order_late_need(n)){order_send_late(st,peers.inputWallet!,order_slice(n.amountIn,n.slices,b.executedSlices));}
            else{order_release(st);}
        }else{order_closed_pass(st,in.senderAddress,in.valueCoins,createEmptyCell());}
        return;
    }
    if(!own || b.state!=ORDER_EXECUTING){return;}
    b.state=ORDER_ACTIVE;b.attemptAt=blockchain.now();order_miss(mutate b,peers);
    val reply=KeeperPaid{execId:b.execId,status:7,tip:0}.toCell();
    if(b.cancelRequested){order_close(mutate st,mutate b,t.nums,peers,ORDER_CANCELLED,peers.keeper!,0,reply);}
    else{st.save(b);order_pass(peers.keeper!,in.valueCoins,reply);}
}
fun onInternalMessage(in: InMessage){
    if(in.body.isEmpty()){
        val st=OrderStorage.load();
        if(st.body==null){return;}
        val b=lazy OrderBody.fromCell(st.body!);
        if(b.state==ORDER_CLOSED){order_closed_pass(st,in.senderAddress,in.valueCoins,createEmptyCell());}
        return;
    }
    assert(in.body.remainingBitsCount()>=32) throw ERR_ORDER_STATE;
    val op=in.body.preloadUint(32);
    if(op==OP_TEP74_TRANSFER_NOTIFICATION){order_credit(in.senderAddress,in.valueCoins,in.body);return;}
    if(op==OP_SWAP_OUTCOME){order_outcome(in.senderAddress,in.valueCoins,in.body);return;}
    var st=OrderStorage.load();
    if(op==OP_ORDER_INIT){
        assert(in.senderAddress==st.factory) throw ERR_ORDER_AUTH; val msg=OrderInit.fromSlice(in.body);
        if(st.body==null){
            val t=msg.terms.load();val n=t.nums.load();
            // An automated order the factory had no row for is refused: it closes with a refund once its wallet is known.
            val b=OrderBody{state:ORDER_ACTIVE,closeReason:0,executedSlices:0,execId:0,lastExecutedAt:0,attemptAt:0,
                cancelRequested:order_auto(n,st.factory) && msg.key==0,refundSeen:false,refundKind:0,refusal:0,queuedKey:msg.key,misses:0,
                peers:OrderPeers{inputWallet:null,keeper:null,prevKeeper:null}.toCell(),terms:msg.terms};
            st.save(b);
            createMessage({bounce:BounceMode.Only256BitsOfBody,dest:t.inputMaster,value:jetton_discover_value(n.walletGram),
                body:tep89_provide_body(0,contract.getAddress())}).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        }else{
            val b=st.body!.load();val t=lazy OrderTerms.fromCell(b.terms);
            // A repeated creation cannot add a second schedule: its new row is removed at once.
            if(msg.key!=0){
                createMessage({bounce:BounceMode.NoBounce,dest:st.factory,value:order_due_value(),body:order_due(st,msg.queryId,msg.key,0,0,st.owner)})
                    .send(SEND_MODE_REGULAR | SEND_MODE_IGNORE_ERRORS);
            }
            if(b.state!=ORDER_CLOSED && b.peers.load().inputWallet==null && in.valueCoins>=2*jetton_discover_value(t.nums.load().walletGram)){
                createMessage({bounce:BounceMode.Only256BitsOfBody,dest:t.inputMaster,value:jetton_discover_value(t.nums.load().walletGram),
                    body:tep89_provide_body(0,contract.getAddress())}).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_IGNORE_ERRORS);
            }
            order_pass(st.owner,in.valueCoins,createEmptyCell());
        }return;
    }
    assert(st.body!=null) throw ERR_ORDER_STATE;
    var b=st.body!.load();val t=lazy OrderTerms.fromCell(b.terms);val n=lazy OrderNums.fromCell(t.nums);var peers=b.peers.load();
    if(op==OP_TEP89_TAKE_WALLET_ADDRESS){
        if(b.state==ORDER_CLOSED){order_closed_pass(st,in.senderAddress,in.valueCoins,createEmptyCell());return;}
        val msg=tep89_try_parse_take(in.body);
        if(msg==null || in.senderAddress!=t.inputMaster || peers.inputWallet!=null || msg.queryId!=0 || msg.owner!=contract.getAddress()
            || msg.wallet==contract.getAddress() || msg.wallet==t.inputMaster || msg.wallet==t.pool || msg.wallet==st.owner || msg.wallet==t.recipient || msg.wallet==st.factory){return;}
        peers.inputWallet=msg.wallet;b.peers=peers.toCell();
        if (b.execId == 0) { b.attemptAt = 0; }
        st.save(b);
        if(b.cancelRequested && b.state==ORDER_ACTIVE){
            val reason = b.closeReason == ORDER_EXPIRED ? ORDER_EXPIRED : ORDER_CANCELLED;
            order_close(mutate st,mutate b,t.nums,peers,reason,st.owner,0,createEmptyCell());
        }
        return;
    }
    if(op==OP_TEP74_EXCESSES){
        var s=in.body;s.loadUint(32);val q=s.loadUint(64);s.assertEnd();var target:address?=null;
        if(b.execId>=1 && q==(ORDER_EXEC_DOMAIN | b.execId)){target=peers.keeper;}
        else if(b.execId>=2 && q==(ORDER_EXEC_DOMAIN | (b.execId-1))){target=peers.prevKeeper;}
        // An attempt the order made as its own keeper returned the owner's budget, as does a record's unused storage
        // allowance after the owner's T3 recovery.
        if(b.state==ORDER_CLOSED && (target==null || target! == contract.getAddress())){order_closed_pass(st,in.senderAddress,in.valueCoins,in.body.toCell());return;}
        if(target!=null){order_pass(target!,in.valueCoins,in.body.toCell());}return;
    }
    if(op==OP_ORDER_POKE){order_poke(mutate st,mutate b,in.senderAddress,in.valueCoins,in.body);return;}
    if(op==OP_ORDER_REARM){
        // After a top-up the owner may bring the row forward from its expiry; unspent attachment stays as budget.
        val msg=OrderRearm.fromSlice(in.body);assert(in.senderAddress==st.owner) throw ERR_ORDER_AUTH;
        assert(order_auto(n,st.factory) && b.state!=ORDER_CLOSED && order_queued(b.queuedKey)) throw ERR_ORDER_STATE;
        assert(in.valueCoins>=order_control_value()+order_due_value()) throw ERR_ORDER_VALUE;
        val was=b.queuedKey;b.queuedKey=(blockchain.now()<<32)|order_seq(was);st.save(b);
        createMessage({bounce:BounceMode.NoBounce,dest:st.factory,value:order_due_value(),body:order_due(st,msg.queryId,was,blockchain.now(),0,st.owner)})
            .send(SEND_MODE_REGULAR | SEND_MODE_IGNORE_ERRORS);
        return;
    }
    if(op==OP_EXECUTE_SLICE){
        val msg=ExecuteSlice.fromSlice(in.body);assert(b.state==ORDER_ACTIVE && !b.cancelRequested && b.execId<4294967295) throw ERR_ORDER_STATE;
        assert(peers.inputWallet!=null) throw ERR_ORDER_SLOT;
        assert(n.executor==null || in.senderAddress==n.executor! || in.senderAddress==st.owner) throw ERR_ORDER_AUTH;
        val now=blockchain.now();assert(b.execId==0 || now>=b.attemptAt+ORDER_ATTEMPT_GAP) throw ERR_ORDER_GAP;
        assert(now>=(b.executedSlices==0?(n.startAt as int):b.lastExecutedAt+n.interval) && now<n.expiresAt) throw ERR_ORDER_ELIGIBLE;
        assert(msg.forwardGram>=order_forward_floor(n)) throw ERR_ORDER_FORWARD;
        val leg=order_leg(n,msg.forwardGram,972,1,ORDER_BOUNCE_GAS);assert(in.valueCoins>=leg+order_exec_fee()) throw ERR_ORDER_VALUE;
        order_dispatch(mutate st,mutate b,mutate peers,t,n,in.senderAddress,msg.forwardGram,leg);
        order_pass(in.senderAddress,in.valueCoins,createEmptyCell());return;
    }
    if(op==OP_CANCEL_ORDER || op==OP_CLOSE_EXPIRED){
        if(op==OP_CANCEL_ORDER){val msg=CancelOrder.fromSlice(in.body);assert(in.senderAddress==st.owner) throw ERR_ORDER_AUTH;}
        else{val msg=CloseExpired.fromSlice(in.body);assert(blockchain.now()>=n.expiresAt) throw ERR_ORDER_ELIGIBLE;}
        assert(b.state!=ORDER_CLOSED) throw ERR_ORDER_STATE;assert(in.valueCoins>=order_control_value()) throw ERR_ORDER_VALUE;
        if (peers.inputWallet == null) {
            if (!b.cancelRequested) { b.closeReason = op == OP_CLOSE_EXPIRED ? ORDER_EXPIRED : ORDER_CANCELLED; }
            b.cancelRequested = true; st.save(b);
            order_pass(in.senderAddress,in.valueCoins,createEmptyCell()); return;
        }
        if(op==OP_CANCEL_ORDER && b.state==ORDER_EXECUTING && blockchain.now()<b.attemptAt+ORDER_STUCK_TIMEOUT){
            b.cancelRequested=true;st.save(b);order_pass(st.owner,in.valueCoins,createEmptyCell());return;
        }
        assert(b.state!=ORDER_EXECUTING || blockchain.now()>=b.attemptAt+ORDER_STUCK_TIMEOUT) throw ERR_ORDER_ELIGIBLE;
        if(op==OP_CLOSE_EXPIRED && in.senderAddress!=st.owner){
            assert(contract.getOriginalBalance()-in.valueCoins>=order_close_balance(n,b)) throw ERR_ORDER_VALUE;
        }
        order_close(mutate st,mutate b,t.nums,peers,op==OP_CANCEL_ORDER?ORDER_CANCELLED:ORDER_EXPIRED,in.senderAddress,
            op==OP_CLOSE_EXPIRED?order_close_reward():0,createEmptyCell());return;
    }
    if(op==OP_WITHDRAW_JETTON){
        val msg=WithdrawJetton.fromSlice(in.body);assert(in.senderAddress==st.owner && b.state==ORDER_CLOSED) throw ERR_ORDER_AUTH;
        assert(msg.wallet.getWorkchain()==0 && msg.wallet!=contract.getAddress() && in.valueCoins>=order_control_value()) throw ERR_ORDER_VALUE;
        var body:cell=createEmptyCell();
        if(msg.recovery!=null){
            // A failed transfer of the input wallet: wallet names its record and recovery the failed attempt's terms. Only
            // the wallet's owner, this order, may redirect it to the order's owner. Like any withdrawal, wallet is the owner's choice.
            assert(peers.inputWallet!=null && msg.amount==0) throw ERR_ORDER_SLOT;
            body=beginCell().storeUint(OP_T3_RECORD_RETRY,32).storeRef(msg.recovery!).storeAddress(st.owner).endCell();
        }else{assert(msg.amount>0 && msg.queryId<ORDER_EXEC_DOMAIN) throw ERR_ORDER_VALUE;body=tep74_transfer_body_from(msg.queryId,msg.amount,st.owner,st.owner,0,null).endCell();}
        reserveGramsOnBalance(ORDER_CLOSED_RESERVE,RESERVE_MODE_AT_MOST);
        createMessage({bounce:BounceMode.Only256BitsOfBody,dest:msg.wallet,value:0,body}).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);return;
    }
    throw ERR_ORDER_STATE;
}
get fun get_order(): (address,address,int,int,int,int,int,int,int,coins,coins,coins,address?,address?,address?,bool,bool,int){
    val st=OrderStorage.load();if(st.body==null){return(st.factory,st.owner,st.nonce,0,0,0,0,0,0,0,0,0,null,null,null,false,false,0);}
    val b=st.body!.load();val n=lazy OrderNums.fromCell(b.terms.load().nums);val p=b.peers.load();val sold=order_sold(n.amountIn,n.slices,b.executedSlices);
    return(st.factory,st.owner,st.nonce,b.state,b.closeReason,b.executedSlices,b.execId,b.lastExecutedAt,b.attemptAt,sold,
        b.state==ORDER_EXECUTING && !b.refundSeen?order_slice(n.amountIn,n.slices,b.executedSlices):(0 as coins),n.amountIn-sold,p.inputWallet,p.keeper,p.prevKeeper,b.cancelRequested,b.refundSeen,b.refusal);
}
get fun get_order_terms(): cell { return OrderStorage.load().body!.load().terms as cell; }
get fun get_next_slice(): (bool,int,int,coins,coins){
    val st=OrderStorage.load();if(st.body==null){return(false,1,0,0,0);}val b=st.body!.load();val n=lazy OrderNums.fromCell(b.terms.load().nums);
    if(b.executedSlices==n.slices){return(false,1,0,0,0);}val amount=order_slice(n.amountIn,n.slices,b.executedSlices);val minimum=(amount*n.minOutTotal+n.amountIn-1)/n.amountIn;
    val schedule=b.executedSlices==0?(n.startAt as int):b.lastExecutedAt+n.interval;val gap=b.execId==0?0:b.attemptAt+ORDER_ATTEMPT_GAP;val at=max(schedule,gap);
    val reason=b.state!=ORDER_ACTIVE || b.cancelRequested?1:b.peers.load().inputWallet==null?2:blockchain.now()>=n.expiresAt?5:blockchain.now()<schedule?3:blockchain.now()<gap?4:0;
    return(reason==0,reason,at,amount,minimum);
}
get fun get_exec_budget(forwardGram: coins): (coins,coins){val n=OrderStorage.load().body!.load().terms.load().nums.load();val floor=order_forward_floor(n);return(order_leg(n,max(forwardGram,floor),972,1,ORDER_BOUNCE_GAS)+order_exec_fee(),floor);}
get fun get_funding_notice_value(): coins { return order_funding_notice_value(); }
get fun get_control_value(): coins { return order_control_value(); }
get fun get_close_budget(): (coins,coins,coins) {
    val b=OrderStorage.load().body!.load();
    return(order_control_value(),order_close_reward(),order_close_balance(b.terms.load().nums.load(),b));
}

get fun get_refund_forward(): coins { return order_refund_forward(); }
get fun get_automation(): (bool,int,int,coins,coins,coins,coins) {
    val st=OrderStorage.load();if(st.body==null){return(false,0,0,0,0,0,0);}
    val b=st.body!.load();val n=b.terms.load().nums.load();val auto=order_auto(n,st.factory);
    val charge=order_poke_charge();val floor=order_close_balance(n,b,auto)+charge;
    return(auto,b.queuedKey,b.misses,charge,order_auto_dispatch(n),floor,max(contract.getOriginalBalance()-floor,0));
}
get fun get_rearm_value(): coins { return order_control_value()+order_due_value(); }

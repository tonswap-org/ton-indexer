tolk 1.5.0

import "./spot_order_messages";
import "../shared/platform_activity";
import "@stdlib/gas-payments";
import "@gen/op/orders";

fun order_address(code: cell, factory: address, owner: address, nonce: uint64): AutoDeployAddress {
    return { stateInit:{code,data:order_initial(factory,owner,nonce)} };
}
fun OrderFactoryStorage.load(): OrderFactoryStorage { return OrderFactoryStorage.fromCell(contract.getData()); }
fun OrderFactoryStorage.save(self) { contract.setData(self.toCell()); }

fun factory_create_fee(st: OrderFactoryStorage, owner: address, nonce: uint64, terms: Cell<OrderTerms>): coins {
    val msg=createMessage({bounce:BounceMode.NoBounce,dest:order_address(st.orderCode,contract.getAddress(),owner,nonce),
        value:((1<<120)-1) as coins,body:OrderInit{queryId:0,key:0,terms}});
    return calculateGasFee(BASECHAIN,ORDER_CREATE_GAS)+msg.estimateFeeWithoutSending(SEND_MODE_PAY_FEES_SEPARATELY)
        + (st.relay.isEmpty() ? (0 as coins) : activity_pool_cost());
}
// Any funded caller may tick; GasVault is the ordinary-activity caller. The caller only pays and is repaid:
// rows, targets and amounts come from this contract's queue.
fun factory_tick(sender: address, value: coins, body: slice) {
    val msg=OrderTick.fromSlice(body);
    assert(sender.getWorkchain()==BASECHAIN && value>=order_tick_value(1)) throw ERR_ORDER_VALUE;
    var st=OrderFactoryStorage.load(); val now=blockchain.now(); val lease=now+ORDER_POKE_LEASE;
    val poke=order_poke_value(); val transport=order_poke_forward();
    reserveGramsOnBalance(max(contract.getOriginalBalance()-value,0),RESERVE_MODE_EXACT_AMOUNT);
    var pokes=0;
    while(pokes<ORDER_TICK_BATCH && value>=order_tick_value(pokes+1)){
        val gas=getGasConsumedAtTheMoment();
        val head=st.queue.findFirst();
        if(!head.isFound){break;}
        val key=head.getKey();
        if((key>>32)>now){break;}
        val order=head.loadValue();
        // A leased row moves behind every currently due row, so a silent child cannot hold the head. The value
        // check funds this send; were it to fail anyway, the row is simply poked again after its lease.
        val moved=(lease<<32)|(key&0xffffffff);
        st.queue.delete(key); st.queue.set(moved,order);
        val cost=poke+transport+calculateGasFeeWithoutFlatPrice(BASECHAIN,getGasConsumedAtTheMoment()-gas+ORDER_TICK_SEND_GAS);
        createMessage({bounce:BounceMode.Only256BitsOfBody,dest:address.fromWorkchainAndHash(BASECHAIN,order),value:poke,
            body:OrderPoke{queryId:msg.tick,key:moved,cost,payer:sender}}).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_IGNORE_ERRORS);
        pokes+=1;
    }
    if(pokes>0){st.save();}
    createMessage({bounce:BounceMode.NoBounce,dest:sender,value:0}).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}
// Only a child derived from this factory's immutable code can move or remove a row, and only a row that
// holds its own address. Rows are created only at OCRT. A reply naming a row no longer present is stale
// and changes nothing.
fun factory_due(sender: address, value: coins, body: slice) {
    val msg=OrderDue.fromSlice(body);
    var st=OrderFactoryStorage.load();
    val child=order_address(st.orderCode,contract.getAddress(),msg.owner,msg.nonce).calculateAddress();
    assert(sender==child && msg.payer.getWorkchain()==BASECHAIN) throw ERR_ORDER_AUTH;
    val (_,hash)=child.getWorkchainAndHash();
    val before=max(contract.getOriginalBalance()-value,0);
    assert(msg.was!=0 && value>=msg.paid+order_due_value()-order_due_forward()) throw ERR_ORDER_VALUE;
    val row=st.queue.deleteAndGetDeleted(msg.was);
    if(row.isFound){
        if(row.loadValue()!=hash){st.queue.set(msg.was,row.loadValue());}
        else{
            st.count-=1;
            if(msg.next!=0){st.queue.set((msg.next<<32)|(msg.was&0xffffffff),hash);st.count+=1;}
            st.save();
        }
    }
    reserveGramsOnBalance(before,RESERVE_MODE_EXACT_AMOUNT);
    if(msg.paid>0){
        // The payer receives exactly its measured spend. Unused poke value returns to the order while it stays
        // queued, otherwise to its owner, since a closed order would only hold it.
        createMessage({bounce:BounceMode.NoBounce,dest:msg.payer,value:msg.paid}).send(SEND_MODE_PAY_FEES_SEPARATELY | SEND_MODE_IGNORE_ERRORS);
        createMessage({bounce:BounceMode.NoBounce,dest:msg.next!=0?sender:msg.owner,value:0}).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
    }else{
        createMessage({bounce:BounceMode.NoBounce,dest:msg.payer,value:0}).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
    }
}
fun onInternalMessage(in: InMessage) {
    if(in.body.isEmpty()){return;}
    val op=in.body.preloadUint(32);
    if(op==OP_ORDER_FUNDING_ACTIVITY){
        val notice=OrderFundingActivity.fromSlice(in.body); val st=OrderFactoryStorage.load();
        assert(notice.owner.getWorkchain()==BASECHAIN &&
            in.senderAddress==order_address(st.orderCode,contract.getAddress(),notice.owner,notice.nonce).calculateAddress()) throw ERR_ORDER_AUTH;
        assert(in.valueCoins>=order_factory_notice_value()) throw ERR_ORDER_VALUE;
        reserveGramsOnBalance(max(contract.getOriginalBalance()-in.valueCoins,0),RESERVE_MODE_EXACT_AMOUNT);
        if(st.relay.isEmpty()){
            createMessage({bounce:BounceMode.NoBounce,dest:notice.owner,value:0}).send(SEND_MODE_CARRY_ALL_BALANCE);
        }else{
            var relay=st.relay;
            createMessage({bounce:BounceMode.NoBounce,dest:relay.loadAddress(),value:0,body:PlatformActivity{refundTo:notice.owner}})
                .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        }
        return;
    }
    if(op==OP_ORDER_TICK){factory_tick(in.senderAddress,in.valueCoins,in.body);return;}
    if(op==OP_ORDER_DUE){factory_due(in.senderAddress,in.valueCoins,in.body);return;}
    val req=CreateOrder.fromSlice(in.body);
    var t=order_validate(req.terms,in.senderAddress); var n=t.nums.load(); n.startAt=max(n.startAt,blockchain.now()); t.nums=n.toCell();
    val terms=t.toCell(); var st=OrderFactoryStorage.load(); val auto=order_auto(n,contract.getAddress());
    assert(in.valueCoins>=order_bond(n,auto)+factory_create_fee(st,in.senderAddress,req.nonce,terms)) throw ERR_ORDER_VALUE;
    val dest=order_address(st.orderCode,contract.getAddress(),in.senderAddress,req.nonce);
    // An automated child gets its row in this transaction, due at its start. Without capacity it is still
    // deployed, refused, and closes with a full refund once its wallet is known; it never waits unqueued.
    var key=0; var keep: coins=0;
    if(auto && st.count<ORDER_QUEUE_MAX && st.seq<4294967295){
        val (_,hash)=dest.calculateAddress().getWorkchainAndHash();
        st.seq+=1; st.count+=1; key=(n.startAt<<32)|st.seq;
        st.queue.set(key,hash); st.save(); keep=order_enroll_fee();
    }
    reserveGramsOnBalance(max(contract.getOriginalBalance()-in.valueCoins,0)+keep,RESERVE_MODE_EXACT_AMOUNT);
    if (!st.relay.isEmpty()) {
        var relay = st.relay;
        pool_send_activity(relay.loadAddress(), in.senderAddress);
    }
    createMessage({bounce:BounceMode.NoBounce,dest,value:0,body:OrderInit{queryId:req.queryId,key,terms}})
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
// A poke that reaches no live order bounces with its row key; that row leaves the queue.
fun onBouncedMessage(in: InMessageBounced) {
    var body=in.bouncedBody;
    if(body.remainingBitsCount()<192 || body.loadUint(32)!=0xffffffff || body.loadUint(32)!=OP_ORDER_POKE){return;}
    body.skipBits(64); val key=body.loadUint(64);
    val (_,hash)=in.senderAddress.getWorkchainAndHash();
    var st=OrderFactoryStorage.load(); val row=st.queue.get(key);
    if(row.isFound && row.loadValue()==hash){st.queue.delete(key);st.count-=1;st.save();}
}
get fun get_order_address(owner: address,nonce: uint64): address {
    assert(owner.getWorkchain()==0) throw ERR_ORDER_TERMS;
    return order_address(OrderFactoryStorage.load().orderCode,contract.getAddress(),owner,nonce).calculateAddress();
}
get fun get_required_bond(owner: address,nonce: uint64,terms: cell): coins {
    val t=order_validate(terms as Cell<OrderTerms>,owner); val st=OrderFactoryStorage.load(); val n=t.nums.load();
    return order_bond(n,order_auto(n,contract.getAddress()))+factory_create_fee(st,owner,nonce,t.toCell());
}
// Total wallet attachment and its refundable execution reserve for every scheduled slice at current fees.
get fun get_auto_schedule_value(owner: address,nonce: uint64,terms: cell): (coins,coins,coins) {
    val t=order_validate(terms as Cell<OrderTerms>,owner); val n=t.nums.load(); val st=OrderFactoryStorage.load();
    assert(order_auto(n,contract.getAddress())) throw ERR_ORDER_TERMS;
    val dispatch=order_auto_dispatch(n);
    val extra=(n.slices-1)*(dispatch+order_poke_charge());
    return (order_bond(n,true)+factory_create_fee(st,owner,nonce,t.toCell())+extra,order_auto_reserve(n)+extra,dispatch);
}
get fun get_forward_floor(terms: cell): coins { return order_forward_floor((terms as Cell<OrderTerms>).load().nums.load()); }
get fun get_order_code_hash(): uint256 { return OrderFactoryStorage.load().orderCode.hash(); }
// GasVault rows quote their principal here: one poke, which stays under the row ceiling at raised fees.
// A larger attachment serves up to ORDER_TICK_BATCH due rows.
get fun get_min_value(op: uint32): coins {
    assert(op==OP_ORDER_TICK) throw ERR_ORDER_VALUE;
    return order_tick_value(1);
}
get fun get_automation_quote(): (coins,coins,coins,coins,coins) {
    return (order_tick_value(1),order_tick_value(ORDER_TICK_BATCH),order_poke_value(),order_poke_charge(),order_enroll_fee());
}
get fun get_queue_capacity(): (int,int) { return (OrderFactoryStorage.load().count,ORDER_QUEUE_MAX); }
// Minimum automated reserve inside the bond, and the gross native value each further attempt must hold.
get fun get_auto_reserve(terms: cell): (coins,coins) { val n=(terms as Cell<OrderTerms>).load().nums.load(); return (order_auto_reserve(n),order_auto_dispatch(n)); }
get fun get_queue(): (int,int,int,address?) {
    val st=OrderFactoryStorage.load(); val head=st.queue.findFirst();
    if(!head.isFound){return(st.count,st.seq,0,null);}
    return(st.count,st.seq,head.getKey()>>32,address.fromWorkchainAndHash(BASECHAIN,head.loadValue()));
}
get fun get_queue_rows(): map<uint64,uint256> { return OrderFactoryStorage.load().queue; }

tolk 1.5.0
import "sale_config_codec"
import "@stdlib/gas-payments"
import "../dlmm/constants"
import "../shared/jetton/jetton_slots"
import "../shared/dex/swap_payload"
import "../dlmm/pool_state_init"
import "../dlmm/pool_funding"
import "../shared/jetton/tep74_codec"
import "@gen/op/launchpad"

const LP_AUTO_FLAG = 1 << 63
fun lp_auto_empty(fund:coins):Cell<LpAuto>{
    val leg=LpAutoLeg{remaining:0,id:0,sent:0}.toCell();
    return LpAuto{fund,planned:false,closed:false,nextSide:0,seq:0,t3:leg,x:leg}.toCell();
}
fun LpAuto.leg(self,side:int):LpAutoLeg {return (side==0?self.t3:self.x).load();}
fun LpAuto.setLeg(mutate self,side:int,leg:LpAutoLeg){
    if(side==0){self.t3=leg.toCell();}else{self.x=leg.toCell();}
}
fun lp_auto_save(mutate st:ChildStorage,mutate cfg:LpConfig,a:LpAuto){
    cfg.automation=a.toCell();st.config=cfg.toCell();st.save();
}
fun lp_auto_value(l:JettonLedger,side:uint8):coins{
    val slot=l.slots.mustGet(side);
    return lp_seed_leg_budget(side,slot.walletGas,slot.walletGram,slot.budget.load());
}
fun lp_auto_floor(l:JettonLedger,side:uint8):coins{
    return 2*(calculateGasFee(BASECHAIN,ADD_GAS_MAX+POOL_REFUND_TAIL_GAS)+pool_liq_log_fee()+pool_liq_aux_value(1)
        +l.legValue(side,swap_notify_value(),112,1,POOL_BOUNCE_GAS));
}
fun lp_send_leg(mutate st:ChildStorage,cfg:LpConfig,pool:address,side:uint8,amount:coins,q:uint64,payer:address,fwd:coins,extra:coins,automatic:bool){
    val add=LiqAdd{owner:contract.getAddress(),notify:true,count:1,rows:LiqAddRow{binId:cfg.seedBin,amount,minShares:0,next:null}.toCell()}.toCell();
    val wrapped=payer.getWorkchain()==BASECHAIN;
    var payload:cell=add;
    if(wrapped){payload=LiqSeedAdd{payer,retain:automatic,add}.toCell();}
    val l=st.ledger();st.dispatch(side,amount);
    l.sendTransfer(side,{queryId:q,amount,destination:pool,excessTo:payer,forwardGram:fwd,forwardPayload:payload},
        extra+l.legValue(side,fwd,wrapped?1016:716,wrapped?3:2,SALE_BOUNCE_GAS),17);
}
fun lp_close_budget(mutate st:ChildStorage,mutate cfg:LpConfig,mutate a:LpAuto,value:coins,releaseTo:address?=null){
    val pre=max(0,contract.getOriginalBalance()-value);
    val rent=launchpad_rent(0);
    // A price increase cannot reassign funded creator principal to rent.
    // After storage has consumed escrow, protect the restored vault's rent.
    val principal=pre>=a.fund?a.fund:max(0,pre-rent) as coins;
    val surplus=pre-principal-rent;
    val release=releaseTo!=null&&surplus>=10000000;
    reserveGramsOnBalance(release?rent:pre-principal,RESERVE_MODE_EXACT_AMOUNT);
    a.fund=0;a.closed=true;lp_auto_save(mutate st,mutate cfg,a);
    if(principal>0){createMessage({bounce:BounceMode.NoBounce,dest:st.identity.load().creator,value:principal}).send(17);}
    if(release){createMessage({bounce:BounceMode.NoBounce,dest:releaseTo!,value:surplus}).send(2);}
}
fun lp_auto_poke(mutate st:ChildStorage,mutate cfg:LpConfig,b:LpBook,sender:address,value:coins,msg:SalePoke){
    val id=st.identity.load();assert(sender==id.factory&&value>=sale_poke_value()&&msg.payer.getWorkchain()==BASECHAIN) throw ERR_SALE;
    var a=cfg.automation.load();
    if(a.closed||(b.unlockAt>0&&blockchain.now()>=b.unlockAt)||(a.planned&&a.t3.load().remaining==0&&a.x.load().remaining==0)){
        lp_close_budget(mutate st,mutate cfg,mutate a,value);
        createMessage({bounce:BounceMode.NoBounce,dest:id.factory,value:0,body:SaleSchedule{tick:msg.tick,closed:true,payer:msg.payer}}).send(128|2);return;
    }
    launchpad_reserve(value);
    if(!a.planned||b.armedAt==0){
        createMessage({bounce:BounceMode.Only256BitsOfBody,dest:cfg.peers.load().sale,value:0,body:LpPlanQuery{payer:msg.payer}}).send(128|2);return;
    }
    if(b.armedAt>0&&b.pool!=null&&a.seq<LP_AUTO_FLAG-1){
        var side=a.nextSide;var available=side==0?b.t3Bal:b.tokenBal;var leg=a.leg(side);
        if(leg.remaining==0||leg.sent>0||available<leg.remaining){
            side=1-side;available=side==0?b.t3Bal:b.tokenBal;leg=a.leg(side);
        }
        if(leg.remaining>0&&leg.sent==0&&available>=leg.remaining&&a.fund>=lp_auto_value(st.ledger(),side)){
            a.seq+=1;a.nextSide=1-side;lp_auto_save(mutate st,mutate cfg,a);
            createMessage({bounce:BounceMode.Only256BitsOfBody,dest:b.pool!,value:pool_seed_query_value(),
                body:PoolSeedQuery{id:LP_AUTO_FLAG|a.seq,side,binId:cfg.seedBin,amount:leg.remaining,payer:msg.payer}}).send(17);
        }
    }
    launchpad_return(msg.payer);
}
fun lp_auto_reply(mutate st:ChildStorage,mutate cfg:LpConfig,mutate b:LpBook,sender:address,value:coins,m:PoolSeedReply){
    assert(b.pool!=null&&sender==b.pool!&&m.side<=1&&m.payer.getWorkchain()==BASECHAIN) throw ERR_SALE;
    val creator=st.identity.load().creator;var a=cfg.automation.load();var leg=a.leg(m.side);val l=st.ledger();
    val gross=lp_auto_value(l,m.side);val available=m.side==0?b.t3Bal:b.tokenBal;
    if(!a.planned||a.closed||!m.allowed||m.id!=(LP_AUTO_FLAG|a.seq)||m.binId!=cfg.seedBin||m.amount!=leg.remaining
        ||leg.sent>0||available<m.amount||a.fund<gross||contract.getOriginalBalance()-value<a.fund||blockchain.now()>=b.unlockAt){
        launchpad_reserve(value);launchpad_return(m.payer);return;
    }
    if(m.side==0){b.t3Bal-=m.amount;}else{b.tokenBal-=m.amount;}
    leg.sent=m.amount;leg.id=m.id;a.setLeg(m.side,leg);a.fund-=gross;st.book=b.toCell();
    reserveGramsOnBalance(max(0,contract.getOriginalBalance()-value-gross),RESERVE_MODE_EXACT_AMOUNT);
    lp_send_leg(mutate st,cfg,b.pool!,m.side,m.amount,m.id,creator,lp_auto_floor(l,m.side),sale_source_allowance(l.slots.mustGet(m.side).budget.load()),true);
    lp_auto_save(mutate st,mutate cfg,a);
    // The complete unspent query reply belongs to the caller. Seed execution is creator funded.
    createMessage({bounce:BounceMode.NoBounce,dest:m.payer,value}).send(17);
    launchpad_return(creator);
}
fun lp_auto_outcome(mutate st:ChildStorage,mutate cfg:LpConfig,b:LpBook,sender:address,value:coins,m:LiqOutcome){
    if(b.pool==null||sender!=b.pool!||m.side>1||m.count!=1){return;}
    var a=cfg.automation.load();var leg=a.leg(m.side);
    if(leg.sent==0||m.queryId!=leg.id||m.amount!=leg.sent){return;}
    val row=LiqResultRow.fromCell(m.rows);
    if(m.status==0&&row.binId==cfg.seedBin&&row.shares>0&&row.next==null){
        leg.remaining-=min(leg.remaining,leg.sent);leg.sent=0;a.setLeg(m.side,leg);lp_auto_save(mutate st,mutate cfg,a);
    }
    // A refusal can retry when the token or certified source refusal actually returns.
    launchpad_reserve(value);launchpad_return(st.identity.load().creator);
}
fun lp_auto_restored(mutate st:ChildStorage,side:uint8,q:uint64,amount:coins){
    var cfg=LpConfig.fromCell(st.config!);var a=cfg.automation.load();var leg=a.leg(side);
    if(leg.sent!=0&&leg.sent==amount&&leg.id==q){leg.sent=0;a.setLeg(side,leg);cfg.automation=a.toCell();st.config=cfg.toCell();}
}
fun lp_auto_excess(mutate st:ChildStorage,sender:address,value:coins,body:slice){
    if(st.config==null){return;}val b=LpBook.fromCell(st.book);
    if(b.pool==null||sender!=b.pool!||body.remainingBitsCount()!=96||body.remainingRefsCount()!=0){return;}
    val msg=PoolSeedExcess.fromSlice(body);var cfg=LpConfig.fromCell(st.config!);var a=cfg.automation.load();
    if(msg.queryId<=LP_AUTO_FLAG||(msg.queryId& (LP_AUTO_FLAG-1))>a.seq){return;}
    val add:coins=a.closed?0:max(0,value-calculateGasFee(BASECHAIN,30000)-sale_queue_fee());
    a.fund+=add;lp_auto_save(mutate st,mutate cfg,a);
    reserveGramsOnBalance(max(0,contract.getOriginalBalance()-value)+add,RESERVE_MODE_EXACT_AMOUNT);launchpad_return(st.identity.load().creator);
}

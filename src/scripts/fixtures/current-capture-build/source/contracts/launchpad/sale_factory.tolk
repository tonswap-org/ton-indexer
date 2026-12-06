tolk 1.5.0
import "@gen/op/automation";
import "@gen/op/tep";
import "sale_config_codec"
import "@stdlib/gas-payments"
import "@stdlib/exotic-cells"
import "../shared/platform_activity"
import "../shared/utils/rich_bounce"
import "../shared/governance/module_gate"
import "../shared/jetton/jetton_quotes"
import "../shared/jetton/tep74_codec"
import "../dlmm/constants"
import "../dlmm/pool_state_init"
import "@gen/op/launchpad"

const SF_CREATE_GAS = 180000
struct ChildCode { code: cell; bits: uint32; cells: uint16 }
struct FactoryPeers { t3Master: address; feeSink: address; dlmmFactory: address; profile: Cell<T3Profile> }
struct SaleRegistry { count:uint16; seq:uint32; due:map<uint64,uint256>; bySale:map<uint256,uint64> }
struct FactoryStorage { gate: ModuleGate; peers: Cell<FactoryPeers>; feeBps: uint16; codes: map<uint8,ChildCode>; registry:Cell<SaleRegistry> }
struct (0x53464642) FactorySetFee { queryId:uint64; feeBps:uint16 }
struct (0x53464e57) FactoryNewSale { queryId:uint64; nonce:uint64; kind:uint8; terms:Cell<SaleTerms> }
struct (0x53464556) SaleCreated { creator:address; nonce:uint64; kind:uint8; sale:address }
fun sf_child(st:FactoryStorage,creator:address,nonce:uint64,kind:uint8,role:uint8):AutoDeployAddress{
    val code=st.codes.mustGet(role==0?kind:(role+2) as uint8).code;
    return {stateInit:{code,data:launchpad_initial({factory:contract.getAddress(),creator,nonce,kind,role},role==0?sale_empty_book():(role==1?lp_empty_book():vest_empty_book()))}};
}
fun sf_min(st:FactoryStorage,kind:uint8,vesting:bool,duration:uint32,endTime:int):coins{
    val (seedReserve,_,_)=lp_seed_reserve(st.peers.load().profile.load());
    var value=seedReserve+sale_creator_reserve(st.peers.load().profile.load(),vesting)+sale_row_rent(endTime)+sale_schedule_value()+sale_queue_fee()+calculateGasFee(BASECHAIN,SF_CREATE_GAS)+calculateForwardFee(BASECHAIN,1400,2)+activity_pool_cost();var role=0;
    repeat(vesting?3:2){val code=st.codes.mustGet(role==0?kind:(role+2) as uint8);
        value+=launchpad_init_value(role==2?duration:0)+sale_extra_child_rent(role==1?endTime+LP_LOCK_SECONDS:endTime,role==2?duration:0)+calculateForwardFee(BASECHAIN,code.bits+8000,code.cells+40);role+=1;}
    return value;
}
fun sf_payable(p:FactoryPeers,sale:address,lp:address,vest:address,x:address,a:address):bool{
    return a.getWorkchain()==0&&a!=x&&a!=p.t3Master&&a!=contract.getAddress()&&a!=p.feeSink&&a!=p.dlmmFactory&&a!=sale&&a!=lp&&a!=vest;
}
fun sf_move(mutate r:SaleRegistry,hash:uint256,key:uint64,at:int){
    r.due.delete(key);
    if(at==0){r.bySale.delete(hash);r.count-=1;return;}
    val next=(at<<32)|(key&0xffffffff);
    r.due.set(next,hash);r.bySale.set(hash,next);
}
fun sf_tick(mutate st:FactoryStorage,sender:address,value:coins,body:slice){
    val msg=SaleDue.fromSlice(body);assert(sender.getWorkchain()==BASECHAIN&&value>=sale_tick_value()) throw ERR_SALE;
    var r=st.registry.load();val e=r.due.findFirst();val now=blockchain.now();
    launchpad_reserve(value);
    if(e.isFound&&(e.getKey()>>32)<=now){
        val hash=e.loadValue();sf_move(mutate r,hash,e.getKey(),min(now+SALE_QUEUE_LEASE,4294967295));
        st.registry=r.toCell();contract.setData(st.toCell());
        createMessage({bounce:BounceMode.RichBounceOnlyRootCell,dest:address.fromWorkchainAndHash(BASECHAIN,hash),value:sale_poke_value(),
            body:SalePoke{tick:msg.tick,lease:r.bySale.mustGet(hash),payer:sender}}).send(17);
    }
    launchpad_return(sender);
}
fun sf_schedule(mutate st:FactoryStorage,sender:address,value:coins,body:slice){
    val msg=SaleSchedule.fromSlice(body);
    assert(sender.getWorkchain()==BASECHAIN&&msg.payer.getWorkchain()==BASECHAIN&&value>=sale_schedule_value()-sale_queue_fee()) throw ERR_SALE;
    val (_,hash)=sender.getWorkchainAndHash();var r=st.registry.load();val row=r.bySale.get(hash);
    // Only an immutable child enrolled by this factory can affect its own slot.
    if(row.isFound&&(msg.closed||(row.loadValue()>>32)>blockchain.now())){
        sf_move(mutate r,hash,row.loadValue(),msg.closed?0:blockchain.now());
        st.registry=r.toCell();contract.setData(st.toCell());
    }
    launchpad_reserve(value);launchpad_return(msg.payer);
}
fun sf_lp_handoff(mutate st:FactoryStorage,sender:address,value:coins,body:slice){
    val msg=SaleLpHandoff.fromSlice(body);
    assert(msg.kind<=2&&msg.payer.getWorkchain()==BASECHAIN&&value>=sale_schedule_value()-sale_queue_fee()) throw ERR_SALE;
    val sale=sf_child(st,msg.creator,msg.nonce,msg.kind,0).calculateAddress();
    assert(sale==sender) throw ERR_SALE;
    val (_,oldHash)=sale.getWorkchainAndHash(); var r=st.registry.load();val row=r.bySale.get(oldHash);
    if(row.isFound){
        val lp=sf_child(st,msg.creator,msg.nonce,msg.kind,1).calculateAddress();val (_,lpHash)=lp.getWorkchainAndHash();
        val key=row.loadValue();sf_move(mutate r,oldHash,key,0);
        if(!r.bySale.exists(lpHash)){
            val moved=(blockchain.now()<<32)|(key&0xffffffff);r.bySale.set(lpHash,moved);r.due.set(moved,lpHash);r.count+=1;
        }
        st.registry=r.toCell();contract.setData(st.toCell());
    }
    launchpad_reserve(value);launchpad_return(msg.payer);
}
fun onInternalMessage(in:InMessage){if(in.body.remainingBitsCount()<32){return;}val op=in.body.preloadUint(32);if(op==OP_TEP74_EXCESSES){return;}
    var st=FactoryStorage.fromCell(contract.getData());val p=st.peers.load();
    if(op==OP_PLATFORM_ACTIVITY){
        val notice=PlatformActivity.fromSlice(in.body);
        assert(notice.refundTo.getWorkchain()==BASECHAIN && in.valueCoins>=sale_child_notice_value()) throw ERR_SALE;
        launchpad_reserve(in.valueCoins);
        createMessage({bounce:BounceMode.NoBounce,dest:p.feeSink,value:0,body:notice})
            .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        return;
    }
    if(op==OP_SALE_LP_HANDOFF){sf_lp_handoff(mutate st,in.senderAddress,in.valueCoins,in.body);return;}
    if(op==OP_SALE_DUE){sf_tick(mutate st,in.senderAddress,in.valueCoins,in.body);return;}
    if(op==OP_SALE_SCHEDULE){sf_schedule(mutate st,in.senderAddress,in.valueCoins,in.body);return;}
    if(gate_handle(mutate st.gate,in.senderAddress,in.body)){contract.setData(st.toCell());launchpad_reserve(in.valueCoins);launchpad_return(in.senderAddress);return;}
    if(op==OP_FACTORY_SET_FEE){val m=FactorySetFee.fromSlice(in.body);gate_require_governance(st.gate,in.senderAddress);assert(m.feeBps<=500&&in.valueCoins>=launchpad_control_value()) throw ERR_SALE;
        st.feeBps=m.feeBps;contract.setData(st.toCell());launchpad_reserve(in.valueCoins);launchpad_return(in.senderAddress);return;}
    assert(op==OP_FACTORY_NEW_SALE) throw ERR_SALE;val m=FactoryNewSale.fromSlice(in.body);gate_require_open(st.gate);val t=m.terms.load();assert(sale_terms_valid(m.kind,t)) throw ERR_SALE;
    val sale=sf_child(st,in.senderAddress,m.nonce,m.kind,0);val lp=sf_child(st,in.senderAddress,m.nonce,m.kind,1);val vest=sf_child(st,in.senderAddress,m.nonce,m.kind,2);
    val a=sale.calculateAddress();val b=lp.calculateAddress();val c=vest.calculateAddress();
    assert(sf_payable(p,a,b,c,t.projectMaster,in.senderAddress)&&sf_payable(p,a,b,c,t.projectMaster,t.lpRecipient)) throw ERR_SALE;
    assert(t.projectMaster!=p.t3Master&&t.projectMaster!=contract.getAddress()&&t.projectMaster!=p.feeSink&&t.projectMaster!=p.dlmmFactory&&t.projectMaster!=a&&t.projectMaster!=b&&t.projectMaster!=c) throw ERR_SALE;
    if(t.vesting!=null){assert(sf_payable(p,a,b,c,t.projectMaster,t.vesting!.load().beneficiary)) throw ERR_SALE;}
    val duration:uint32=t.vesting==null?0:t.vesting!.load().duration;assert(in.valueCoins>=sf_min(st,m.kind,t.vesting!=null,duration,t.endTime)) throw ERR_SALE;
    val (_,hash)=a.getWorkchainAndHash();var r=st.registry.load();val fresh=!r.bySale.exists(hash);
    if(fresh){
        assert(r.count<SALE_QUEUE_MAX&&r.seq<4294967295) throw ERR_SALE;
        r.seq+=1;r.count+=1;val key=(t.endTime<<32)|r.seq;r.bySale.set(hash,key);r.due.set(key,hash);
        st.registry=r.toCell();contract.setData(st.toCell());
    }
    reserveGramsOnBalance(max(contract.getOriginalBalance()-in.valueCoins,0)+(fresh?sale_row_rent(t.endTime):0 as coins),RESERVE_MODE_EXACT_AMOUNT);
    createMessage({bounce:BounceMode.NoBounce,dest:sale,value:launchpad_init_value(0)+sale_extra_child_rent(t.endTime,0)+activity_pool_cost()+sale_creator_reserve(p.profile.load(),t.vesting!=null)+sale_schedule_value()+sale_queue_fee(),body:SaleInit{feeBps:st.feeBps,t3Master:p.t3Master,profile:p.profile,
        peers:SalePeers{feeSink:p.feeSink,lpVault:b,vestingVault:t.vesting==null?null:c}.toCell(),terms:m.terms,settlementReserve:sale_creator_reserve(p.profile.load(),t.vesting!=null),prepaidRent:launchpad_rent(0)+sale_extra_child_rent(t.endTime,0)}}).send(1|16);
    val poolId=PoolId{xMaster:t.projectMaster,binSpacing:POOL_PUBLIC_BIN_SPACING,feePips:POOL_PUBLIC_FEE_PIPS,xDecimals:t.xDecimals,
        walletGasX:POOL_PUBLIC_WALLET_GAS_X,walletGramX:0,walletBudgetX:jetton_standard_budget(POOL_PUBLIC_WALLET_GAS_X)}.toCell();
    val (seedReserve,_,_)=lp_seed_reserve(p.profile.load());
    createMessage({bounce:BounceMode.NoBounce,dest:lp,value:seedReserve+launchpad_init_value(0)+sale_extra_child_rent(t.endTime+LP_LOCK_SECONDS,0),body:LpInit{sale:a,lpRecipient:t.lpRecipient,seedBin:t.seedBin,
        more:LpInitMore{dlmmFactory:p.dlmmFactory,t3Master:p.t3Master,projectMaster:t.projectMaster,profile:p.profile}.toCell(),poolId,prepaidRent:launchpad_rent(0)+sale_extra_child_rent(t.endTime+LP_LOCK_SECONDS,0),seedReserve}}).send(1|16);
    if(t.vesting!=null){createMessage({bounce:BounceMode.NoBounce,dest:vest,value:launchpad_init_value(duration)+sale_extra_child_rent(t.endTime,duration),body:VestInit{sale:a,projectMaster:t.projectMaster,terms:t.vesting!,prepaidRent:launchpad_rent(duration)+sale_extra_child_rent(t.endTime,duration)}}).send(1|16);}
    createExternalLogMessage({dest:createAddressNone(),body:SaleCreated{creator:in.senderAddress,nonce:m.nonce,kind:m.kind,sale:a}}).send(2);launchpad_return(in.senderAddress);
}
fun onBouncedMessage(in:InMessageBounced){
    if(!rich_bounce_is_canonical(in.bouncedBody)){return;}
    val rich=RichBounceBody.fromSlice(in.bouncedBody);val (body,exotic)=rich.originalBody.beginParseSpecial();
    if(exotic||body.remainingBitsCount()!=427||body.remainingRefsCount()!=0||body.preloadUint(32)!=OP_SALE_POKE){return;}
    val msg=SalePoke.fromSlice(body);val (wc,hash)=in.senderAddress.getWorkchainAndHash();
    if(wc!=BASECHAIN||msg.payer.getWorkchain()!=BASECHAIN){return;}
    var st=FactoryStorage.fromCell(contract.getData());var r=st.registry.load();val row=r.bySale.get(hash);
    if(row.isFound&&row.loadValue()==msg.lease){
        // No executable recipient can service this enrollment. A live child that rejected a
        // poke remains enrolled behind its peers, with a slower retry until conditions change.
        sf_move(mutate r,hash,msg.lease,rich.computePhase==null?0:min(blockchain.now()+86400,4294967295));
        st.registry=r.toCell();contract.setData(st.toCell());
    }
    launchpad_reserve(in.valueCoins);launchpad_return(msg.payer);
}
get fun get_factory():(address,bool,int,address,address,address){val st=FactoryStorage.fromCell(contract.getData());val p=st.peers.load();return(st.gate.governance,st.gate.withdrawalsOnly,st.feeBps,p.t3Master,p.feeSink,p.dlmmFactory);}
get fun get_child_addresses(creator:address,nonce:uint64,kind:uint8):(address,address,address){assert(kind<=2) throw ERR_SALE;val st=FactoryStorage.fromCell(contract.getData());return(sf_child(st,creator,nonce,kind,0).calculateAddress(),sf_child(st,creator,nonce,kind,1).calculateAddress(),sf_child(st,creator,nonce,kind,2).calculateAddress());}
get fun get_create_value(kind:uint8,hasVesting:bool,vestDuration:uint32):coins{assert(kind<=2) throw ERR_SALE;return sf_min(FactoryStorage.fromCell(contract.getData()),kind,hasVesting,vestDuration,0);}
get fun get_min_value(op:uint32):coins{return op==OP_SALE_DUE?sale_tick_value():launchpad_control_value();}
get fun get_settlement_reserve(vesting:bool):(coins,coins,coins){
    val p=FactoryStorage.fromCell(contract.getData()).peers.load().profile.load();
    return(sale_creator_reserve(p,vesting),sale_settlement_budget(p,vesting),sale_row_rent(0));
}
get fun get_lp_seed_reserve():(coins,coins,coins){return lp_seed_reserve(FactoryStorage.fromCell(contract.getData()).peers.load().profile.load());}
get fun get_schedule_quote(kind:uint8,vesting:bool,duration:uint32,endTime:uint32):(coins,coins,coins,coins,coins,coins){
    assert(kind<=2) throw ERR_SALE;val st=FactoryStorage.fromCell(contract.getData());val p=st.peers.load().profile.load();
    val extra=sale_extra_child_rent(endTime,0)+sale_extra_child_rent(endTime+LP_LOCK_SECONDS,0)+(vesting?sale_extra_child_rent(endTime,duration):0 as coins);
    return(sf_min(st,kind,vesting,duration,endTime),sale_creator_reserve(p,vesting),sale_settlement_budget(p,vesting),sale_row_rent(endTime),extra,lp_seed_reserve(p).0);
}
get fun get_due_sales():(int,int,int,address?){
    val r=FactoryStorage.fromCell(contract.getData()).registry.load();val h=r.due.findFirst();
    if(!h.isFound){return(r.count,SALE_QUEUE_MAX,0,null);}
    return(r.count,SALE_QUEUE_MAX,h.getKey()>>32,address.fromWorkchainAndHash(BASECHAIN,h.loadValue()));
}
get fun get_child_code_hash(slot:uint8):uint256{return FactoryStorage.fromCell(contract.getData()).codes.mustGet(slot).code.hash();}

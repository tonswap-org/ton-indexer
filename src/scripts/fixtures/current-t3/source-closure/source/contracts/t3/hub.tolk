tolk 1.5.0
import "@gen/op/tep";
import "@stdlib/gas-payments";
import "@stdlib/exotic-cells";
import "hub_types";
import "hub_record_types";
import "fresh_math";
import "reserve_credit";
import "deposit_intent";
import "recovery_types";
import "wallet_types";
import "wallet_budget";
import "../shared/jetton/jetton_slots";
import "../shared/jetton/tep74_codec";
import "../shared/jetton/tep89_codec";
import "../shared/utils/rich_bounce";
import "../generated/op/t3";
import "../generated/op/jetton";
import "../generated/op/governance";

import "hub_helpers";
import "../shared/governance/module_gate";
import "../shared/platform_activity";

// What executing a quote sends: the mint (leg 3) to the intent's recipient and the payout legs (0..2) to payoutTo,
// each attempt 0 sent now.
fun T3HubState.plan(self,slot:int,key:uint64,c:T3ReserveCredit,intent:T3HubIntent,payoutTo:address,q:T3MathQuote,now:uint32): (coins,OutMessage?) {
    var cost:coins=0;var mint:OutMessage?=null;
    if(q.minted>0){val(m,message)=self.mint_plan(slot,key,0,now,t3_hub_leg_terms(q.minted,intent.recipient,c.owner,c.queryId));cost+=m;mint=message;}
    return (cost+self.payout_cost(c.owner,payoutTo,c.queryId,q.payout),mint);
}
fun T3HubState.send_plan(self,slot:int,key:uint64,c:T3ReserveCredit,payoutTo:address,q:T3MathQuote,mint:OutMessage?,now:uint32) {
    if(mint!=null){mint!.send(SEND_MODE_PAY_FEES_SEPARATELY|SEND_MODE_BOUNCE_ON_ACTION_FAIL);}
    self.send_payout(slot,key,c.owner,payoutTo,c.queryId,q.payout,now);
}
// A deposit's notification registers it: executed at once when its intent allows, otherwise opened as a pending
// credit in its own record. Every path that does not register the deposit aborts the transaction, so a credit
// certificate that proves the abort (or that no notification was sent) proves the deposit unregistered.
fun t3_hub_register(mutate st:T3HubState,slot:int,key:uint64,c:T3ReserveCredit,value:coins,topup:coins) {
    st.add_pending(slot,c.amount);
    val base=topup+calculateGasFee(0,T3_HUB_GAS)+t3_wallet_excess_fee(c.queryId,c.owner);
    val intent=t3_hub_read_intent(c.intent,false);
    if(intent!=null && intent.kind!=T3_MATH_PAIR){
        val q=st.quote(intent!,slot,c.amount,0);
        if(q.status==T3_MATH_OK){
            val now=blockchain.now() as uint32;
            val(cost,mint)=st.plan(slot,key,c,intent!,intent!.recipient,q,now);
            if(value>=base+cost+activity_pool_cost()){
                st.apply(q,slot,c.amount,-1,0);st.save();st.send_plan(slot,key,c,intent!.recipient,q,mint,now);
                st.notify(c.owner);t3_hub_return(c.queryId,c.owner);return;
            }
        }
    }
    val(cost,open)=st.open_plan(slot,key,true,c.toCell());
    assert(value>=base+cost) throw 1002;
    st.save();open.send(SEND_MODE_PAY_FEES_SEPARATELY|SEND_MODE_BOUNCE_ON_ACTION_FAIL);t3_hub_return(c.queryId,c.owner);
}
// A pending credit's record asks for its execution (with a pair's first credit) or its refund; a refusal bounces
// back to the record, which keeps the credit.
fun t3_hub_execute(mutate st:T3HubState,slot:int,key:uint64,refund:bool,to:address,c:T3ReserveCredit,first:cell?,value:coins,topup:coins) {
    val now=blockchain.now() as uint32;val ledger=st.ledger.load();
    if(refund){
        assert(first==null && ledger.canPay(to)) throw 1004;
        val p=t3_math_zero().put(slot,c.amount);val cost=st.payout_cost(c.owner,to,c.queryId,p);
        assert(value>=topup+calculateGasFee(0,T3_HUB_GAS)+cost+t3_wallet_excess_fee(c.queryId,c.owner)) throw 1002;
        st.add_pending(slot,-c.amount);st.save();st.send_payout(slot,key,c.owner,to,c.queryId,p,now);
        t3_hub_return(c.queryId,c.owner);return;
    }
    var intent=t3_hub_read_intent(c.intent,false);assert(intent!=null) throw 1004;var staged:coins=0;var other=-1;
    if(first!=null){
        val f=T3ReserveCredit.fromCell(first!);val fi=t3_hub_read_intent(f.intent,false);
        assert(slot<2 && intent!.kind==T3_MATH_PAIR && f.owner==c.owner && fi!=null && fi!.kind==T3_MATH_PAIR
            && fi!.recipient==intent!.recipient) throw 1005;
        intent!.minOut=max(intent!.minOut,fi!.minOut) as coins;staged=f.amount;other=1-slot;
    }else{assert(intent!.kind!=T3_MATH_PAIR) throw 1004;}
    val q=st.quote(intent!,slot,c.amount,staged);assert(q.status==T3_MATH_OK) throw 1010+q.status;
    val payoutTo=intent!.kind==T3_MATH_PAIR?c.owner:intent!.recipient;
    val(cost,mint)=st.plan(slot,key,c,intent!,payoutTo,q,now);
    assert(value>=topup+calculateGasFee(0,T3_HUB_GAS)+cost+activity_pool_cost()+t3_wallet_excess_fee(c.queryId,to)) throw 1002;
    st.apply(q,slot,c.amount,other,staged);st.save();st.send_plan(slot,key,c,payoutTo,q,mint,now);
    st.notify(to);t3_hub_return(c.queryId,to);
}
// A failed leg's record asks for its next attempt with its recorded terms; a refusal bounces back to the record.
fun t3_hub_dispatch(st:T3HubState,slot:int,key:uint64,leg:int,attempt:uint64,sentAt:uint32,excess:address,t:T3HubLegTerms,value:coins,topup:coins) {
    var cost:coins=0;
    if(leg==T3_HUB_LEG_MINT){
        val(c,mint)=st.mint_plan(slot,key,attempt,sentAt,t);cost=c;
        assert(value>=topup+calculateGasFee(0,T3_HUB_GAS)+cost+t3_wallet_excess_fee(t.queryId,excess)) throw 1002;
        mint.send(SEND_MODE_PAY_FEES_SEPARATELY|SEND_MODE_BOUNCE_ON_ACTION_FAIL);
    }else{
        assert(st.ledger.load().canPay(t.recipient)) throw 1004;cost=st.leg_cost(leg,t);
        assert(value>=topup+calculateGasFee(0,T3_HUB_GAS)+cost+t3_wallet_excess_fee(t.queryId,excess)) throw 1002;
        st.send_leg(slot,key,leg,attempt,sentAt,t);
    }
    t3_hub_return(t.queryId,excess);
}
// A certificate that the hub's message for attempt (slot, key, leg) failed, rebuilt from the terms it names, goes to
// the leg's record (deployed on first use), which accepts it at most once. The hub keeps nothing of it.
// Kind 2 certifies instead that the hub's opening of a deposit's pending credit (its ref is that credit) failed in
// the record, for example out of gas after a price rise: the hub opens it again, without counting it again. The
// record's EMPTY phase is the replay protection; a record that already holds the credit refuses with HELD.
fun t3_hub_failed(st:T3HubState,sender:address,config:Cell<ProofConfig>,proofCode:cell,routed:bool,kind:int,slot:int,output:int,
        key:uint64,attempt:uint64,sentAt:uint32,terms:Cell<T3HubLegTerms>,value:coins,topup:coins) {
    val cfg=st.config.load();assert(sender==t3_checked_proof_address(config,proofCode,cfg.proofCodeHash)) throw 1040;
    val c=config.load().credit.load();var ids=c.identities.beginParse();val targets=config.load().targets.load();
    if(kind==2){
        assert(!routed && output==0 && attempt==0 && slot<3) throw 1004;
        val credit=terms as cell as Cell<T3ReserveCredit>;val r=credit.load();val record=st.record_address(slot,key,T3_HUB_LEG_CREDIT);
        assert(ids.loadAddress()==contract.getAddress() && ids.loadAddress()==r.owner && ids.loadAddress()==contract.getAddress()) throw 1041;ids.assertEnd();
        var wallets=c.wallets.beginParse();assert(wallets.loadAddress()==record && wallets.loadAddress()==record
            && wallets.loadUint(64)==r.queryId && wallets.loadCoins()==r.amount) throw 1042;wallets.assertEnd();
        assert(c.codeHash==cfg.recordCode.hash() && (c.requestHash==t3_hub_record_open_body(slot,key,true,sentAt,credit).hash()
            || c.requestHash==t3_hub_record_open_body(slot,key,false,sentAt,credit).hash())) throw 1043;
        assert(targets.source.hash()==targets.target.hash()) throw 1044;
        assert(blockchain.now()<=sentAt+T3_EVIDENCE_SECONDS) throw 1045;
        val(cost,open)=st.open_plan(slot,key,false,credit);
        assert(value>=topup+calculateGasFee(0,T3_HUB_GAS)+cost+t3_wallet_excess_fee(r.queryId,r.owner)) throw 1002;
        open.send(SEND_MODE_PAY_FEES_SEPARATELY|SEND_MODE_BOUNCE_ON_ACTION_FAIL);t3_hub_return(r.queryId,r.owner);return;
    }
    val t=terms.load();
    var leg=output;
    if(kind==0){
        assert(!routed && output==0 && slot<3) throw 1004;leg=T3_HUB_LEG_MINT;
        assert(ids.loadAddress()==contract.getAddress() && ids.loadAddress()==t.recipient && ids.loadAddress()==contract.getAddress()) throw 1041;ids.assertEnd();
        val wallet=t3_wallet_init(t.recipient,contract.getAddress(),cfg.proofCodeHash,cfg.walletCode).calculateAddress();
        var wallets=c.wallets.beginParse();assert(wallets.loadAddress()==wallet && wallets.loadAddress()==wallet
            && wallets.loadUint(64)==t.queryId && wallets.loadCoins()==t.amount) throw 1042;wallets.assertEnd();
        assert(c.codeHash==cfg.walletCode.hash() && c.requestHash==t3_wallet_mint_body(t.queryId,t.amount,
            t3_hub_mint_identity(slot,key,attempt,sentAt),t.owner).hash()) throw 1043;
        assert(targets.source.hash()==targets.target.hash()) throw 1044;
    }else{
        assert(kind==1 && slot<=3 && output<3) throw 1004;
        val reserve=st.ledger.load().slots.mustGet(output as uint8);assert(reserve.wallet!=null) throw 1006;
        assert(ids.loadAddress()==contract.getAddress() && ids.loadAddress()==t.recipient && ids.loadAddress()==reserve.master) throw 1041;ids.assertEnd();
        var wallets=c.wallets.beginParse();assert(wallets.loadAddress()==reserve.wallet!) throw 1042;val target=wallets.loadAddress();
        assert((routed || target==reserve.wallet!) && wallets.loadUint(64)==t.queryId && wallets.loadCoins()==t.amount) throw 1042;wallets.assertEnd();
        assert(c.codeHash==cfg.policies.mustGet(output as uint8).codeHash && c.requestHash==tep74_transfer_body(
            t3_hub_transfer(slot,key,output,attempt,sentAt,t)).endCell().hash()) throw 1043;
        assert(routed?targets.target.load().lt>targets.source.load().lt:targets.source.hash()==targets.target.hash()) throw 1044;
    }
    // Evidence expires before the record that remembers it could.
    assert(blockchain.now()<=sentAt+T3_EVIDENCE_SECONDS) throw 1045;
    val message=createMessage({bounce:BounceMode.NoBounce,dest:t3_hub_record_init(contract.getAddress(),slot,key,leg,cfg.recordCode),value:0,
        body:t3_hub_record_fail_body(attempt,sentAt,terms)});
    // The hub keeps its rent (topup); the record gets the rest of the balance above it.
    assert(value>=topup+calculateGasFee(0,T3_HUB_GAS)+st.fail_value()+message.estimateFeeWithoutSending(SEND_MODE_REGULAR)) throw 1002;
    message.send(SEND_MODE_CARRY_ALL_BALANCE|SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
fun onBouncedMessage(in:InMessageBounced) {
    var st=T3HubState.load();
    // A record that refused a pending credit because it already holds the deposit (that exit code of its compute
    // phase): the hub's count of it is undone. No other bounce of an OPEN says that a record holds the deposit, so
    // the hub goes on counting it; either way the bounce's value returns to the owner.
    if(rich_bounce_is_canonical(in.bouncedBody)){
        val rich=RichBounceBody.fromSlice(in.bouncedBody);var(s,exotic)=rich.originalBody.beginParseSpecial();
        if(!exotic && s.remainingBitsCount()==T3_HUB_RECORD_OPEN_BITS && s.remainingRefsCount()==1 && s.preloadUint(32)==OP_T3_HUB_RECORD_OPEN){
            s.skipBits(32);val slot=s.loadUint(2);val key=s.loadUint(64);val counted=s.loadBool();s.skipBits(32);val credit=s.loadRef();
            if(slot<3 && in.senderAddress==st.record_address(slot,key,T3_HUB_LEG_CREDIT)){
                val c=T3ReserveCredit.fromCell(credit);st.reserve(in.valueCoins);
                // A reopening never counted the deposit, so its refusal undoes nothing.
                if(counted && rich.bouncedByPhase==1 && rich.exitCode==T3_HUB_RECORD_HELD){st.add_pending(slot,-c.amount);st.save();}
                t3_hub_return(c.queryId,c.owner);
            }
            return;
        }
    }
    val b=st.ledger.load().onBounce(in.senderAddress,in.bouncedBody);
    if(b.kind!=1 || b.payloadTag!=OP_T3_HUB_PAYOUT || b.payload==null || b.amount==0 || b.bouncedByPhase!=1){return;}
    var(payload,exotic)=b.payload!.beginParseSpecial();
    if(exotic || payload.remainingBitsCount()!=32 || payload.remainingRefsCount()!=1){return;}
    payload.skipBits(32);val(identityBits,identityExotic)=payload.loadRef().beginParseSpecial();
    if(identityExotic || identityBits.remainingBitsCount()!=166 || identityBits.remainingRefsCount()!=0){return;}
    val identity=T3HubIdentity.fromSlice(identityBits);
    if(identity.output!=b.slot || identity.key==0 || identity.domain!=(identity.slot==3?1:0)){return;}
    val policy=st.config.load().policies.mustGet(b.slot);var e=st.economy.load();val clears=e.clears.load();
    if(b.originalLt<=(b.slot==0?clears.r0:(b.slot==1?clears.r1:clears.r2))){return;}
    if(e.backing.math().at(b.slot)>0 && ((policy.lockExit!=0 && b.exitCode==policy.lockExit)
        || (policy.balanceExit!=0 && b.exitCode==policy.balanceExit))){
        assert(in.valueCoins>=calculateGasFee(0,T3_HUB_BOUNCE_GAS)) throw 1002;
        e.frozen=(e.frozen|(1<<b.slot)) as uint3;st.economy=e.toCell();
        st.reserve(in.valueCoins);st.save();t3_hub_return(b.queryId,b.excessTo);
    }
    // A payout bounce changes neither supply nor any claim: the leg's failure certificate goes to its record.
}
fun t3_hub_burn(mutate st:T3HubState,sender:address,value:coins,createdLt:uint64,body:slice,topup:coins) {
    body.skipBits(32);val attempt=body.loadRef() as Cell<WalletAttempt>;body.assertEnd();val a=attempt.load();val terms=a.terms.load();val details=terms.details.load();val cfg=st.config.load();
    assert(terms.burn && terms.amount>0 && terms.recipient==terms.owner && a.originLt>0 && createdLt>a.originLt
        && sender==t3_wallet_init(terms.owner,contract.getAddress(),cfg.proofCodeHash,cfg.walletCode).calculateAddress()) throw 1003;
    var e=st.economy.load();
    if(details.customPayload==null){
        assert(e.supply>=T3_MATH_DEAD && terms.amount<=e.supply-T3_MATH_DEAD) throw 1019;e.supply-=terms.amount;st.economy=e.toCell();
        st.save();t3_hub_return(details.queryId,details.response);return;
    }
    val intent=t3_hub_read_intent(details.customPayload!,true);assert(intent!=null) throw 1004;
    val q=st.quote(intent!,0,terms.amount,0);assert(q.status==T3_MATH_OK) throw 1010+q.status;
    // The redemption's payout legs are slot 3's, keyed by this transaction.
    val key=blockchain.logicalTime() as uint64;val now=blockchain.now() as uint32;
    assert(value>=topup+calculateGasFee(0,T3_HUB_GAS)+st.payout_cost(terms.owner,intent!.recipient,details.queryId,q.payout)+activity_pool_cost()
        +t3_wallet_excess_fee(details.queryId,details.response)) throw 1002;
    st.apply(q,-1,0,-1,0);st.save();
    st.send_payout(3,key,terms.owner,intent!.recipient,details.queryId,q.payout,now);
    st.notify(details.response==null?terms.owner:details.response!);t3_hub_return(details.queryId,details.response);
}
fun onInternalMessage(in:InMessage) {
    if(in.body.remainingBitsCount()<32){return;}val op=in.body.preloadUint(32);
    if(op==OP_TEP74_EXCESSES){return;}
    var st=T3HubState.load();var ledger=st.ledger.load();var body=in.body;body.skipBits(32);
    if(op==OP_TEP89_TAKE_WALLET_ADDRESS){
        val take=ledger.checkTake(in.senderAddress,in.body);if(take==null){return;}
        ledger.commitTake(take);st.ledger=ledger.toCell();st.save();return;
    }
    if(op==OP_TEP74_TRANSFER_NOTIFICATION){
        // Anything but a reserve deposit aborts, like a deposit that cannot be registered.
        val credit=ledger.onNotification(in.senderAddress,in.body);assert(credit!=null && credit!.slot<=2 && in.createdLt>1) throw 1008;
        assert(in.valueCoins>=calculateGasFee(0,T3_HUB_GAS)) throw 1002;val topup=st.reserve(in.valueCoins);
        // A malformed intent remains an exact owner refund claim; no credit is discarded.
        val c:T3ReserveCredit={owner:credit!.from,queryId:credit!.queryId,amount:credit!.amount,
            intent:t3_deposit_intent(credit!.payloadOk?beginCell().storeSlice(credit!.payload).endCell():createEmptyCell())};
        t3_hub_register(mutate st,credit!.slot,(in.createdLt-1) as uint64,c,in.valueCoins,topup);return;
    }
    if(op==OP_T3_CREDIT_CERTIFICATE){
        // The session binds the notification hash and payer. Credit ownership comes from its verified receipt.
        body.skipBits(256);
        val config=body.loadRef() as Cell<ProofConfig>;var p=body.loadRef().beginParse();val proofCode=body.loadRef();body.loadAddress();body.assertEnd();
        val slot=p.loadUint(2);p.assertEnd();assert(slot<3) throw 1000;
        val s=ledger.slots.mustGet(slot as uint8);assert(s.wallet!=null) throw 1006;val cfg=st.config.load();
        assert(in.valueCoins>=calculateGasFee(0,T3_HUB_GAS)) throw 1002;val topup=st.reserve(in.valueCoins);
        val(key,c)=t3_credit_certificate(in.senderAddress,config,proofCode,cfg.proofCodeHash,contract.getAddress(),s.master,s.wallet!,cfg.policies.mustGet(slot as uint8).codeHash);
        val(cost,open)=st.open_plan(slot,key,true,c.toCell());
        assert(in.valueCoins>=topup+calculateGasFee(0,T3_HUB_GAS)+cost+t3_wallet_excess_fee(c.queryId,c.owner)) throw 1002;
        st.add_pending(slot,c.amount);st.save();open.send(SEND_MODE_PAY_FEES_SEPARATELY|SEND_MODE_BOUNCE_ON_ACTION_FAIL);
        t3_hub_return(c.queryId,c.owner);return;
    }
    if(op==OP_TEP89_PROVIDE_WALLET_ADDRESS){
        val q=body.loadUint(64);val owner=body.loadAddressAny();val include=body.loadBool();body.assertEnd();
        assert(in.valueCoins>=calculateGasFee(0,T3_HUB_ADMIN_GAS)) throw 1002;val topup=st.reserve(in.valueCoins);
        val cfg=st.config.load();var answer=beginCell().storeUint(OP_TEP89_TAKE_WALLET_ADDRESS,32).storeUint(q,64);
        if(owner.isInternal() && owner.castToInternal().getWorkchain()==0){answer.storeAddress(t3_wallet_init(owner.castToInternal(),contract.getAddress(),cfg.proofCodeHash,cfg.walletCode).calculateAddress());}
        else{answer.storeAddressNone();}
        answer.storeMaybeRef(include?beginCell().storeAddressAny(owner).endCell():null);
        val message=createMessage({bounce:BounceMode.NoBounce,dest:in.senderAddress,value:0,body:answer});
        assert(in.valueCoins>=topup+calculateGasFee(0,T3_HUB_ADMIN_GAS)+message.estimateFeeWithoutSending(SEND_MODE_REGULAR)) throw 1002;
        message.send(SEND_MODE_CARRY_ALL_BALANCE|SEND_MODE_BOUNCE_ON_ACTION_FAIL);return;
    }
    val admin=op==OP_T3_GOV || op==OP_WITHDRAWALS_ONLY_ON || op==OP_WITHDRAWALS_ONLY_OFF || op==OP_DISCOVER_WALLETS;
    val gas=admin?T3_HUB_ADMIN_GAS:T3_HUB_GAS;
    assert(in.valueCoins>=calculateGasFee(0,gas)) throw 1002;val topup=st.reserve(in.valueCoins);
    assert(in.valueCoins>=topup+calculateGasFee(0,gas)+t3_wallet_excess_fee(0,in.senderAddress)) throw 1002;
    if(op==OP_DISCOVER_WALLETS){
        val msg=DiscoverWallets.fromSlice(in.body);assert(in.valueCoins>=topup+ledger.minDiscover()+calculateGasFee(0,T3_HUB_ADMIN_GAS)) throw 1002;
        ledger.discover();t3_hub_return(msg.queryId,in.senderAddress);return;
    }
    if(op==OP_WITHDRAWALS_ONLY_ON || op==OP_WITHDRAWALS_ONLY_OFF){
        body.assertEnd();assert(in.senderAddress==st.config.load().governance) throw 1003;
        var e=st.economy.load();e.withdrawalsOnly=op==OP_WITHDRAWALS_ONLY_ON;st.economy=e.toCell();st.save();t3_hub_return(0,in.senderAddress);return;
    }
    if(op==OP_T3_GOV){
        val q=body.loadUint(64);val action=body.loadUint(8);val cfg=st.config.load();var e=st.economy.load();
        assert(in.senderAddress==cfg.governance) throw 1003;
        if(action==1){val fee=body.loadUint(16);assert(fee<=100) throw 1004;e.feeBps=fee as uint16;}
        else if(action==5){
            // Sealed on first use; no policy row admits this action after handoff.
            val relay=body.loadAddress();assert(cfg.activity==null && ledger.canPay(relay)) throw 1004;
            var next=cfg;next.activity=relay;st.config=next.toCell();
        }
        else{val mask=body.loadUint(3);assert(action>=2 && action<=4 && (action!=2 || mask!=0)) throw 1004;
            if(action==2){e.frozen=(e.frozen|mask) as uint3;}else if(action==3){e.frozen=mask as uint3;var clears=e.clears.load();val lt=blockchain.logicalTime() as uint64;
                if((mask&1)==0){clears.r0=lt;}if((mask&2)==0){clears.r1=lt;}if((mask&4)==0){clears.r2=lt;}e.clears=clears.toCell();}
            else{var i=0;repeat(3){if((mask&(1<<i))!=0){assert(ledger.slots.mustGet(i as uint8).wallet!=null) throw 1006;}i+=1;}e.admitted=mask as uint3;}}
        body.assertEnd();st.economy=e.toCell();st.save();t3_hub_return(q,in.senderAddress);return;
    }
    if(op==OP_T3_HUB_EXECUTE){
        val slot=body.loadUint(2);val key=body.loadUint(64);val refund=body.loadBool();val to=body.loadAddress();
        val credit=body.loadRef() as Cell<T3ReserveCredit>;val first=body.loadMaybeRef();body.loadUint(64);body.assertEnd();
        assert(slot<3 && in.senderAddress==st.record_address(slot,key,T3_HUB_LEG_CREDIT)) throw 1003;
        // The record funds its refusal's return from what this compute leaves.
        setGasLimit(T3_HUB_GAS);
        t3_hub_execute(mutate st,slot,key,refund,to,credit.load(),first,in.valueCoins,topup);return;
    }
    if(op==OP_T3_HUB_DISPATCH){
        val slot=body.loadUint(2);val key=body.loadUint(64);val leg=body.loadUint(3);val attempt=body.loadUint(64);val sentAt=body.loadUint(32);
        val excess=body.loadAddress();val terms=body.loadRef() as Cell<T3HubLegTerms>;body.assertEnd();
        assert(leg<=T3_HUB_LEG_MINT && slot<=(leg==T3_HUB_LEG_MINT?2:3) && in.senderAddress==st.record_address(slot,key,leg)) throw 1003;
        setGasLimit(T3_HUB_GAS);
        t3_hub_dispatch(st,slot,key,leg,attempt as uint64,sentAt as uint32,excess,terms.load(),in.valueCoins,topup);return;
    }
    if(op==OP_T3_WALLET_BURN){t3_hub_burn(mutate st,in.senderAddress,in.valueCoins,in.createdLt,in.body,topup);return;}
    if(op==OP_T3_FAILURE_CERTIFICATE || op==OP_T3_ROUTED_FAILURE_CERTIFICATE){
        val routed=op==OP_T3_ROUTED_FAILURE_CERTIFICATE;if(routed){body.loadUint(256);}
        val config=body.loadRef() as Cell<ProofConfig>;var p=body.loadRef().beginParse();val proofCode=body.loadRef();body.loadAddress();body.assertEnd();
        val kind=p.loadUint(2);val slot=p.loadUint(2);val output=p.loadUint(2);val key=p.loadUint(64);val attempt=p.loadUint(64);val sentAt=p.loadUint(32);
        val terms=p.loadRef() as Cell<T3HubLegTerms>;p.assertEnd();
        t3_hub_failed(st,in.senderAddress,config,proofCode,routed,kind,slot,output,key as uint64,attempt as uint64,sentAt as uint32,terms,in.valueCoins,topup);return;
    }
    throw 1007;
}
get fun get_jetton_data(): (coins,bool,address?,cell,cell) {
    val st=T3HubState.load();val cfg=st.config.load();val supply=st.economy.load().supply;
    return ((supply>0?supply-T3_MATH_DEAD:0) as coins,true,null,cfg.metadata,cfg.walletCode);
}
get fun get_wallet_address(owner:address): address {val cfg=T3HubState.load().config.load();return t3_wallet_init(owner,contract.getAddress(),cfg.proofCodeHash,cfg.walletCode).calculateAddress();}
get fun get_t3_master(): address {return contract.getAddress();}
get fun get_ready(): bool {return T3HubState.load().ledger.load().coreReady();}
get fun get_hub_state(): cell {return T3HubState.load().economy;}
get fun get_hub_config(): cell {return T3HubState.load().config;}
get fun get_activity_relay(): address? {return T3HubState.load().config.load().activity;}
get fun get_jetton_ledger(): cell {return T3HubState.load().ledger;}
// The record of leg (0..2 payout output, 3 mint, 4 pending credit) of deposit key on reserve slot (or of a
// redemption on slot 3).
get fun get_record_address(slot:int,key:int,leg:int): address {return T3HubState.load().record_address(slot,key as uint64,leg);}
get fun get_quote(intent:cell,slot:int,amount:coins,staged:coins,burn:bool): (int,int,coins,coins,coins,coins,int) {
    val st=T3HubState.load();val parsed=t3_hub_read_intent(intent,burn);if(parsed==null){return (1,0,0,0,0,0,0);}
    val q=st.quote(parsed!,slot,amount,staged);return(q.status,q.detail,q.minted as coins,q.payout.r0 as coins,q.payout.r1 as coins,q.payout.r2 as coins,q.feeBps);
}
// A notification's value, or a credit certificate's (op T3_CREDIT_CERTIFICATE), beyond its excess: with a
// pending credit's record. Other ops: the hub's compute and rent.
// The widest credit a deposit can leave pending: the largest amount and the longest intent the hub keeps.
fun t3_hub_widest_credit(): Cell<T3ReserveCredit> {
    val hub=contract.getAddress();
    val intent=beginCell().storeUint(OP_T3_SWAP,32).storeUint(2,2).storeCoins(JETTON_MAX_COINS).storeAddress(hub).endCell();
    return T3ReserveCredit{owner:hub,queryId:0,amount:JETTON_MAX_COINS as coins,intent}.toCell();
}
// A deposit or certificate quote is the sum its handler checks, for the widest credit or leg terms it can carry.
get fun get_min_value(op:int): coins {
    val st=T3HubState.load();val hub=contract.getAddress();
    if(op==OP_TEP74_TRANSFER_NOTIFICATION || op==OP_T3_CREDIT_CERTIFICATE || op==OP_T3_FAILURE_CERTIFICATE || op==OP_T3_ROUTED_FAILURE_CERTIFICATE){
        val base=st.topup()+calculateGasFee(0,T3_HUB_GAS)+t3_wallet_excess_fee(0,hub);val(open,_)=st.open_plan(0,0,true,t3_hub_widest_credit());
        if(op==OP_TEP74_TRANSFER_NOTIFICATION || op==OP_T3_CREDIT_CERTIFICATE){return base+open;}
        // A failed leg's hand-off to its record (kinds 0 and 1), or a credit record's reopening (kind 2).
        val fail=createMessage({bounce:BounceMode.NoBounce,dest:t3_hub_record_init(hub,0,0,T3_HUB_LEG_MINT,st.config.load().recordCode),value:0,
            body:t3_hub_record_fail_body(0,0,t3_hub_leg_terms(JETTON_MAX_COINS,hub,hub,0).toCell())});
        return base+max(open,st.fail_value()+fail.estimateFeeWithoutSending(SEND_MODE_REGULAR));
    }
    var cost=calculateGasFee(0,op==OP_DISCOVER_WALLETS || op==OP_T3_GOV?T3_HUB_ADMIN_GAS:T3_HUB_GAS)+st.topup()+calculateForwardFee(0,1000,2);
    if(op==OP_DISCOVER_WALLETS){cost+=st.ledger.load().minDiscover();}
    return cost;
}
get fun get_min_execute(intent:cell,slot:int,amount:coins,staged:coins,burn:bool,owner:address): coins {
    val st=T3HubState.load();val parsed=t3_hub_read_intent(intent,burn);assert(parsed!=null) throw 1004;
    val q=st.quote(parsed!,slot,amount,staged);var cost=calculateGasFee(0,T3_HUB_GAS)+st.topup()+t3_wallet_excess_fee(0,owner);
    if(q.status!=T3_MATH_OK){return cost;}
    cost+=activity_pool_cost();
    if(q.minted>0){val(m,_)=st.mint_plan(slot,0,0,0,t3_hub_leg_terms(q.minted,parsed!.recipient,owner,0));cost+=m;}
    return cost+st.payout_cost(owner,parsed!.kind==T3_MATH_PAIR?owner:parsed!.recipient,0,q.payout);
}
// What the hub needs for a refund of credit to recipient, beyond the record's step overhead.
get fun get_min_refund(slot:int,credit:cell,recipient:address): coins {
    assert(slot>=0 && slot<3) throw 1000;
    val st=T3HubState.load();val c=T3ReserveCredit.fromCell(credit);assert(st.ledger.load().canPay(recipient)) throw 1004;
    return st.topup()+calculateGasFee(0,T3_HUB_GAS)+t3_wallet_excess_fee(c.queryId,c.owner)
        +st.payout_cost(c.owner,recipient,c.queryId,t3_math_zero().put(slot,c.amount));
}
// What the hub needs for the next attempt of a failed leg with these terms, beyond the record's step overhead.
get fun get_min_dispatch(leg:int,terms:cell,excess:address): coins {
    val st=T3HubState.load();val t=T3HubLegTerms.fromCell(terms);
    var cost=st.topup()+calculateGasFee(0,T3_HUB_GAS)+t3_wallet_excess_fee(t.queryId,excess);
    if(leg==T3_HUB_LEG_MINT){val(m,_)=st.mint_plan(0,0,0,0,t);return cost+m;}
    return cost+st.leg_cost(leg,t);
}

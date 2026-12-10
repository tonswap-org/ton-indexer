tolk 1.5.0
import "@stdlib/exotic-cells";
import "fresh_math";
import "wallet_types";
import "../shared/jetton/jetton_slots";
import "../shared/jetton/tep74_codec";
import "../generated/op/t3";

import "hub_types";
import "hub_record_types";
import "wallet_budget";
import "@stdlib/gas-payments";
import "../shared/platform_activity";

const T3_HUB_ADMIN_GAS = 60000;
const T3_HUB_BOUNCE_GAS = 60000;
const T3_HUB_RENT_SECONDS = 157680000;

fun t3_hub_read_intent(payload:cell,burn:bool): T3HubIntent? {
    var(s,exotic)=payload.beginParseSpecial();
    if(exotic || s.remainingBitsCount()<32){return null;}
    val op=s.loadUint(32);var kind=-1;var output=0;var strict=false;
    if(!burn && op==OP_T3_MINT){kind=T3_MATH_MINT;}
    else if(!burn && op==OP_T3_PAIR){kind=T3_MATH_PAIR;}
    else if(!burn && op==OP_T3_SWAP){
        if(s.remainingBitsCount()<3){return null;}kind=T3_MATH_SWAP;output=s.loadUint(2);strict=s.loadBool();
    }else if(burn && op==OP_T3_REDEEM){
        if(s.remainingBitsCount()<4){return null;}kind=s.loadBool()?T3_MATH_SINGLE:T3_MATH_PROPORTIONAL;output=s.loadUint(2);strict=s.loadBool();
    }else{return null;}
    val minOut=s.tryLoadCoins();if(minOut==null){return null;}val recipient=s.tryLoadStdAddress();
    if(recipient==null || !s.isEmpty() || output>2 || (kind==T3_MATH_PROPORTIONAL && output!=0)){return null;}
    return {kind,output,strict,minOut,recipient};
}
fun T3HubState.quote(self,intent:T3HubIntent,slot:int,amount:coins,staged:coins): T3MathQuote {
    val e=self.economy.load();val ledger=self.ledger.load();val st=self.math();
    if(!ledger.coreReady() || !ledger.canPay(intent.recipient)) {return t3_math_refuse(st,T3_MATH_REQUEST,0);}
    // Supply exists only after a bound mint, so every redemption also reaches the relay.
    if(intent.kind!=T3_MATH_PROPORTIONAL && (e.withdrawalsOnly || e.frozen!=0 || self.config.load().activity==null)){
        return t3_math_refuse(st,T3_MATH_REQUEST,0);
    }
    if((intent.kind==T3_MATH_MINT || intent.kind==T3_MATH_PAIR || intent.kind==T3_MATH_SWAP)
        && (slot<0 || slot>2 || (e.admitted&(1<<slot))==0 || (staged>0 && (e.admitted&(1<<(1-slot)))==0))){
        return t3_math_refuse(st,T3_MATH_RESERVE,0);
    }
    return t3_quote_guarded(st,{kind:intent.kind,input:slot,output:intent.output,amount,staged,minOut:intent.minOut});
}
fun T3HubState.rent(self): coins {
    // The configured code graph and the bounded config, ledger and economy cells; nothing grows with users.
    val cfg=self.config.load();
    return calculateStorageFee(0,T3_HUB_RENT_SECONDS,cfg.rentBits+12000,cfg.rentCells+30);
}
fun T3HubState.reserve(self,incoming:coins): coins {
    val before=max(contract.getOriginalBalance()-incoming,0);val reserve=max(before,self.rent());
    reserveGramsOnBalance(reserve,RESERVE_MODE_EXACT_AMOUNT|RESERVE_MODE_BOUNCE_ON_ACTION_FAIL);
    return reserve-before;
}
fun T3HubState.topup(self): coins {return max(self.rent()-contract.getOriginalBalance(),0) as coins;}

// The mint of an attempt: to the recipient's T3 wallet, with the owner as its response address.
fun T3HubState.mint_plan(self,slot:int,key:uint64,attempt:uint64,sentAt:uint32,t:T3HubLegTerms): (coins,OutMessage) {
    val c=self.config.load();val dest=t3_wallet_init(t.recipient,contract.getAddress(),c.proofCodeHash,c.walletCode);
    val body=t3_wallet_mint_body(t.queryId,t.amount,t3_hub_mint_identity(slot,key,attempt,sentAt),t.owner);
    val value=t3_wallet_mint_value(t.queryId,t.owner,c.walletCode)+calculateGasFee(0,T3_HUB_BOUNCE_GAS);
    val message=createMessage({bounce:BounceMode.RichBounce,dest,value,body});
    return (value+message.estimateFeeWithoutSending(SEND_MODE_PAY_FEES_SEPARATELY),message);
}
// The reserve transfer of a payout leg's attempt.
fun t3_hub_transfer(slot:int,key:uint64,output:int,attempt:uint64,sentAt:uint32,t:T3HubLegTerms): JettonTransfer {
    return {queryId:t.queryId,amount:t.amount,destination:t.recipient,excessTo:t.owner,forwardGram:0,
        forwardPayload:t3_hub_payout_identity(slot,key,output,attempt,sentAt)};
}
fun T3HubState.leg_value(self,output:int): coins {
    return self.ledger.load().legValue(output as uint8,0,198,2,T3_HUB_BOUNCE_GAS);
}
fun T3HubState.leg_cost(self,output:int,t:T3HubLegTerms): coins {
    val ledger=self.ledger.load();val value=self.leg_value(output);
    val wallet=ledger.slots.mustGet(output as uint8).wallet;assert(wallet!=null) throw 1006;
    return value+createMessage({bounce:BounceMode.RichBounce,dest:wallet!,value,
        body:tep74_transfer_body(t3_hub_transfer(0,0,output,0,0,t))}).estimateFeeWithoutSending(SEND_MODE_PAY_FEES_SEPARATELY);
}
fun T3HubState.send_leg(self,slot:int,key:uint64,output:int,attempt:uint64,sentAt:uint32,t:T3HubLegTerms) {
    self.ledger.load().sendTransfer(output as uint8,t3_hub_transfer(slot,key,output,attempt,sentAt,t),self.leg_value(output),
        SEND_MODE_PAY_FEES_SEPARATELY|SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}
fun t3_hub_leg_terms(amount:int,recipient:address,owner:address,queryId:uint64): T3HubLegTerms {
    return {amount:amount as coins,recipient,owner,queryId};
}
// A payout pays each nonzero output of p to recipient, attempt 0 of legs 0..2.
fun T3HubState.payout_cost(self,owner:address,recipient:address,queryId:uint64,p:T3MathBasket): coins {
    var total:coins=0;var i=0;
    repeat(3){val amount=p.at(i);if(amount>0){total+=self.leg_cost(i,t3_hub_leg_terms(amount,recipient,owner,queryId));}i+=1;}
    return total;
}
fun T3HubState.send_payout(self,slot:int,key:uint64,owner:address,recipient:address,queryId:uint64,p:T3MathBasket,sentAt:uint32) {
    var i=0;
    repeat(3){val amount=p.at(i);if(amount>0){self.send_leg(slot,key,i,0,sentAt,t3_hub_leg_terms(amount,recipient,owner,queryId));}i+=1;}
}
// Opening a pending credit's record: a year of its rent, its compute, and the hub's compute of a refusal's bounce.
fun T3HubState.open_plan(self,slot:int,key:uint64,credit:Cell<T3ReserveCredit>): (coins,OutMessage) {
    val code=self.config.load().recordCode;val(cells,bits)=t3_hub_record_geometry(code);
    val value=t3_hub_record_rent(cells,bits)+calculateGasFee(0,T3_HUB_RECORD_GAS)+calculateGasFee(0,T3_HUB_BOUNCE_GAS)
        +calculateForwardFee(0,T3_HUB_RECORD_DATA_BITS+256,T3_HUB_RECORD_DATA_CELLS+2);
    val message=createMessage({bounce:BounceMode.RichBounce,dest:t3_hub_record_init(contract.getAddress(),slot,key,T3_HUB_LEG_CREDIT,code),
        value,body:t3_hub_record_open_body(slot,key,credit)});
    return (value+message.estimateFeeWithoutSending(SEND_MODE_PAY_FEES_SEPARATELY),message);
}
// Handing a failure to its leg's record: a year of its rent and its compute; the rest of the value goes along.
fun T3HubState.fail_value(self): coins {
    val(cells,bits)=t3_hub_record_geometry(self.config.load().recordCode);
    return t3_hub_record_rent(cells,bits)+calculateGasFee(0,T3_HUB_RECORD_GAS)+calculateForwardFee(0,2048,4);
}
fun T3HubState.notify(self,refundTo:address) {
    val relay=self.config.load().activity!;pool_send_activity(relay,activity_refund(refundTo,relay));
}
fun t3_hub_return(queryId:uint64,to:address?) {
    if(to!=null){createMessage({bounce:BounceMode.NoBounce,dest:to!,value:0,body:t3_wallet_excess_body(queryId)})
        .send(SEND_MODE_CARRY_ALL_BALANCE|SEND_MODE_IGNORE_ERRORS);}
}

tolk 1.5.0

import "fresh_math";
import "hub_record_types";
import "wallet_types";
import "../shared/jetton/jetton_slots";
import "../generated/op/t3";

struct T3ReservePolicy { scale: uint32; codeHash: uint256; lockExit: uint16; balanceExit: uint16 }
struct T3HubConfig {
    governance: address; proofCodeHash: uint256; amp: uint16; rentBits: uint32; rentCells: uint32;
    walletCode: cell; recordCode: cell; metadata: cell; policies: map<uint8,T3ReservePolicy>;
    // Write-once FeeRouter binding; FeeRouter's StateInit names this hub.
    activity: address?
}
struct T3HubBasket { r0: coins; r1: coins; r2: coins }
struct T3HubPending { r0: uint256; r1: uint256; r2: uint256 }
struct T3HubClears { r0: uint64; r1: uint64; r2: uint64 }
struct T3HubEconomy {
    backing: T3HubBasket; pending: Cell<T3HubPending>; supply: coins;
    feeBps: uint16; admitted: uint3; frozen: uint3; withdrawalsOnly: bool; clears: Cell<T3HubClears>
}
// The hub keeps no record of deposits, redemptions or their legs: pending credits and failed legs live in their
// own T3HubRecord accounts.
struct T3HubState { config: Cell<T3HubConfig>; ledger: Cell<JettonLedger>; economy: Cell<T3HubEconomy> }
struct T3HubIntent { kind: int; output: int; strict: bool; minOut: coins; recipient: address }
// The identity of one attempt of a leg: its record (slot, key, leg) and the attempt's number and send time,
// which bounds the age of evidence about it.
struct T3HubIdentity { domain: uint2; slot: uint2; key: uint64; output: uint2; attempt: uint64; sentAt: uint32 }

fun T3HubState.load(): T3HubState { return T3HubState.fromCell(contract.getData()); }
fun T3HubState.save(self) { contract.setData(self.toCell()); }
fun T3HubPending.add(self,slot:int,amount:int): T3HubPending {
    var next=self;if(slot==0){next.r0=(next.r0+amount) as uint256;}else if(slot==1){next.r1=(next.r1+amount) as uint256;}
    else{assert(slot==2) throw 1000;next.r2=(next.r2+amount) as uint256;}return next;
}
fun T3HubState.add_pending(mutate self,slot:int,amount:int) {
    var e=self.economy.load();e.pending=e.pending.load().add(slot,amount).toCell();self.economy=e.toCell();
}
fun T3HubBasket.math(self): T3MathBasket { return {r0:self.r0,r1:self.r1,r2:self.r2}; }
fun t3_hub_basket(b:T3MathBasket): T3HubBasket { return {r0:b.r0 as coins,r1:b.r1 as coins,r2:b.r2 as coins}; }
fun T3HubBasket.add(self,slot:int,amount:int): T3HubBasket { return t3_hub_basket(self.math().put(slot,self.math().at(slot)+amount)); }
fun T3HubState.math(self): T3MathState {
    val e=self.economy.load();val c=self.config.load();
    return {reserve:e.backing.math(),supply:e.supply,amp:c.amp,feeBps:e.feeBps,
        scale:{r0:c.policies.mustGet(0).scale,r1:c.policies.mustGet(1).scale,r2:c.policies.mustGet(2).scale}};
}
fun T3HubState.apply(mutate self,q:T3MathQuote,slot:int,amount:int,other:int,staged:int) {
    var e=self.economy.load();e.backing=t3_hub_basket(q.next.reserve);e.supply=q.next.supply as coins;
    var pending=e.pending.load();if(slot>=0){pending=pending.add(slot,-amount);}
    if(staged>0){pending=pending.add(other,-staged);}e.pending=pending.toCell();
    self.economy=e.toCell();
}
fun T3HubState.record_address(self,slot:int,key:uint64,leg:int): address {
    return t3_hub_record_init(contract.getAddress(),slot,key,leg,self.config.load().recordCode).calculateAddress();
}
fun t3_hub_mint_identity(slot:int,key:uint64,attempt:uint64,sentAt:uint32): cell {
    return T3HubIdentity{domain:0,slot:slot as uint2,key,output:0,attempt,sentAt}.toCell();
}
fun t3_hub_payout_identity(slot:int,key:uint64,output:int,attempt:uint64,sentAt:uint32): cell {
    return beginCell().storeUint(OP_T3_HUB_PAYOUT,32).storeRef(T3HubIdentity{
        domain:(slot==3?1:0) as uint2,slot:slot as uint2,key,output:output as uint2,attempt,sentAt}.toCell()).endCell();
}

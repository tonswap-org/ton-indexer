tolk 1.5.0

import "@stdlib/gas-payments"
import "../shared/jetton/jetton_slots"
import "../shared/jetton/holder_recovery"
import "../shared/jetton/jetton_quotes"
import "../shared/math/full_math"
import "../dlmm/constants"
import "../dlmm/pool_funding"
import "../shared/dex/swap_payload"
import "../dlmm/math"
import "pricing"
import "../shared/platform_activity"

const SALE_MAX_ENTRIES = 16384
const SALE_ENTRY_DEPOSIT = 20000000
const SALE_BOUNCE_GAS = 250000
const SALE_CREDIT_GAS = 250000
// The T3 contribution quote covers the 250000-gas execution ceiling with 20% headroom.
const SALE_PURCHASE_GAS = 300000
const SALE_REFUND_TAIL_GAS = 350000
const SALE_FIN_GAS = 160000
const SALE_CLAIM_GAS = 250000
const LAUNCHPAD_INIT_GAS = 90000
const LAUNCHPAD_CONTROL_GAS = 50000
const LAUNCHPAD_RENT_SECONDS = 63072000
const ERR_SALE = 3300

struct SaleIdentity { factory: address; creator: address; nonce: uint64; kind: uint8; role: uint8 }
struct ChildStorage { identity: Cell<SaleIdentity>; config: cell?; jetton: Cell<JettonManagedLedger>; book: cell }
struct SaleCaps { softCap: coins; hardCap: coins; minContribution: coins; maxContribution: coins; saleSupply: coins }
struct SaleVesting { beneficiary: address; amount: coins; cliff: uint32; duration: uint32; period: uint32 }
struct SaleTerms { projectMaster: address; lpRecipient: address; xDecimals: uint8; startTime: uint32; endTime: uint32; seedBin: int32;
    caps: Cell<SaleCaps>; pricing: cell; vesting: Cell<SaleVesting>? }
struct FixedPricing { price: coins }
struct BondingPricing { curveKind: uint8; basePrice: coins; slopeNumerator: coins; slopeDenominator: coins }
struct AuctionPricing { startPrice: coins; reservePrice: coins; decayInterval: uint32; tickSize: coins }
struct T3Profile { walletGas: uint32; walletGram: coins; budget: Cell<JettonWalletBudget> }
struct SalePeers { feeSink: address; lpVault: address; vestingVault: address? }
struct SaleConfig { feeBps: uint16; peers: Cell<SalePeers>; terms: Cell<SaleTerms>; settlementReserve: coins }
struct SaleEntry { paid: coins; tokens: coins }
// nominee: the project wallet the master last named; it binds only through its own first notification.
struct SaleBook { ready: uint8; phase: uint8; inventory: coins; raised: coins; sold: coins; t3Due: coins; tokDue: coins; openEntries: uint16; entries: map<address, SaleEntry>; nominee: address? }
struct (0x53494e49) SaleInit { feeBps: uint16; t3Master: address; profile: Cell<T3Profile>; peers: Cell<SalePeers>; terms: Cell<SaleTerms>; settlementReserve: coins; prepaidRent: coins }
struct (0x43524459) ChildReady { role: uint8 }
struct (0x53434f4e) SaleContribute { minTokens: coins }
struct (0x5346494e) SaleFinalize { queryId: uint64 }
struct (0x53464455) SaleDue { tick: uint64 }
struct (0x53504f4b) SalePoke { tick: uint64; lease: uint64; payer: address }
struct (0x53534348) SaleSchedule { tick: uint64; closed: bool; payer: address }
struct (0x534c4846) SaleLpHandoff {tick:uint64; payer:address; creator:address; nonce:uint64; kind:uint8}
struct (0x4c565051) LpPlanQuery {payer:address}
struct (0x4c56504c) LpSeedPlan {t3:coins; x:coins; payer:address}
struct (0x53434c4d) SaleClaim { queryId: uint64 }
struct (0x5343414e) SaleCancel { queryId: uint64 }
struct (0x4c56474f) LpResult { success: bool }
struct (0x56565253) VestResult { success: bool }
struct (0x53455654) SaleEvent { queryId: uint64; kind: uint8; owner: address?; a: coins; b: coins }

fun ChildStorage.load(): ChildStorage { return ChildStorage.fromCell(contract.getData()); }
fun ChildStorage.save(self) { contract.setData(self.toCell()); }
fun ChildStorage.ledger(self):JettonLedger{return self.jetton.load().ledger;}
fun ChildStorage.setLedger(mutate self,ledger:JettonLedger){var m=self.jetton.load();m.ledger=ledger;self.jetton=m.toCell();}
fun ChildStorage.initRecovery(mutate self){var m=self.jetton.load();val slot=m.ledger.slots.get(0);if(slot.isFound&&slot.loadValue().budget.load().creditProtection){m.recovery.slots.set(0,jetton_empty_recovery());}self.jetton=m.toCell();}
fun ChildStorage.dispatch(mutate self,slot:uint8,amount:coins){var m=self.jetton.load();m.recovery.dispatch(slot,amount);self.jetton=m.toCell();}
fun ChildStorage.handled(mutate self,slot:uint8,amount:coins){var m=self.jetton.load();m.recovery.handled(slot,amount);self.jetton=m.toCell();}
fun ChildStorage.restored(mutate self,slot:uint8,amount:coins){var m=self.jetton.load();m.recovery.restored(slot,amount);self.jetton=m.toCell();}
fun ChildStorage.protected(self,slot:uint8):bool{return self.jetton.load().recovery.get(slot)!=null;}
fun launchpad_return(to: address) { createMessage({bounce:BounceMode.NoBounce,dest:to,value:0}).send(128 | 2); }
fun launchpad_reserve(value: coins) { reserveGramsOnBalance(max(contract.getOriginalBalance()-value,0),RESERVE_MODE_EXACT_AMOUNT); }
fun launchpad_control_value(): coins { return calculateGasFee(BASECHAIN, LAUNCHPAD_CONTROL_GAS)+calculateForwardFee(BASECHAIN,1300,2); }
// One bounded indexed lookup per tick. Only the sale creator finances terminal transfers.
const LP_LOCK_SECONDS = 7776000
const SALE_QUEUE_MAX = 4096
const SALE_QUEUE_LEASE = 600
const SALE_QUEUE_GAS = 95000
const SALE_POKE_GAS = 45000
// LP and vesting children know their immutable factory. The factory supplies its pinned FeeRouter.
fun sale_child_notice_value(): coins {
    return calculateGasFee(BASECHAIN, LAUNCHPAD_CONTROL_GAS) + activity_pool_cost();
}
fun sale_child_notice_cost(): coins { return sale_child_notice_value() + activity_forward_fee(); }
fun sale_child_notice(id: SaleIdentity, payer: address, onFailure: int = SEND_MODE_BOUNCE_ON_ACTION_FAIL) {
    createMessage({bounce:BounceMode.NoBounce,dest:id.factory,value:sale_child_notice_value(),
        body:PlatformActivity{refundTo:activity_refund(payer,id.creator)}}).send(SEND_MODE_PAY_FEES_SEPARATELY | onFailure);
}
fun sale_queue_fee(): coins { return calculateForwardFee(BASECHAIN,1200,2); }
fun sale_schedule_value(): coins { return calculateGasFee(BASECHAIN,SALE_QUEUE_GAS)+sale_queue_fee(); }
fun sale_poke_value(): coins { return calculateGasFee(BASECHAIN,SALE_POKE_GAS)+2*sale_queue_fee()+max(sale_schedule_value(),pool_seed_query_value()); }
fun sale_tick_value(): coins { return calculateGasFee(BASECHAIN,SALE_QUEUE_GAS)+2*sale_queue_fee()+sale_poke_value(); }
// Both Patricia indices plus their forks are financed for the child custody-rent horizon.
fun sale_qualified_storage(seconds:int,bits:int,cells:int):coins{
    val live=calculateStorageFee(BASECHAIN,seconds,bits,cells);
    return max(live,mul_div_round_up(live,4000005,calculateGasFeeWithoutFlatPrice(BASECHAIN,10000)));
}
fun sale_row_rent(endTime:int): coins {
    return max(calculateStorageFee(BASECHAIN,LAUNCHPAD_RENT_SECONDS,1800,8),
        sale_qualified_storage(max(0,endTime-blockchain.now())+LP_LOCK_SECONDS,1800,8));
}
fun sale_extra_child_rent(endTime:int,duration:int):coins{
    val horizon=max(0,endTime-blockchain.now())+duration;
    return max(0,sale_qualified_storage(horizon,400000,1200)-launchpad_rent(duration));
}
fun sale_signal(factory:address,tick:uint64,closed:bool,payer:address){
    createMessage({bounce:BounceMode.NoBounce,dest:factory,value:sale_schedule_value(),body:SaleSchedule{tick,closed,payer}}).send(17);
}
// A protected source wallet retains five years of its own state. Its two sequential
// uint64 frontiers contain at most 128 entries and 254 nodes (t3/wallet_budget.tolk).
// A price rise can leave a previously funded source below this floor. Its wallet
// retains only the actual deficit and returns any excess to the transfer payer.
fun sale_source_allowance(p:JettonWalletBudget):coins{
    if(!p.creditProtection){return 0;}
    return calculateStorageFee(BASECHAIN,p.rentSeconds,p.rentBits+292*128,p.rentCells+254);
}
fun lp_seed_leg_budget(slot:uint8,gas:int,gram:coins,p:JettonWalletBudget):coins{
    val floor=2*(calculateGasFee(BASECHAIN,ADD_GAS_MAX+POOL_REFUND_TAIL_GAS)+pool_liq_log_fee()+pool_liq_aux_value(1)
        +jetton_leg_value(gas,gram,p,swap_notify_value(),112,1,POOL_BOUNCE_GAS));
    return jetton_leg_value(gas,gram,p,floor,1016,3,SALE_BOUNCE_GAS)+sale_source_allowance(p)
        +calculateGasFee(BASECHAIN,SALE_FIN_GAS)+4*sale_queue_fee();
}
fun lp_seed_reserve(profile:T3Profile):(coins,coins,coins){
    val a=lp_seed_leg_budget(0,profile.walletGas,profile.walletGram,profile.budget.load());
    val b=lp_seed_leg_budget(1,POOL_PUBLIC_WALLET_GAS_X,0,jetton_standard_budget(POOL_PUBLIC_WALLET_GAS_X).load());
    // Both positive legs plus one full retry of the dearer side if the bin changes in transit.
    val live=a+b+max(a,b);
    return(max(live,mul_div_round_up(live,4000005,calculateGasFeeWithoutFlatPrice(BASECHAIN,10000))),a,b);
}
fun sale_settlement_budget(profile:T3Profile,vesting:bool):coins{
    val notify=jetton_notify_value(); val t=profile.budget.load(); val x=jetton_standard_budget(POOL_PUBLIC_WALLET_GAS_X).load();
    return launchpad_control_value()+sale_queue_fee()+sale_source_allowance(t)+calculateGasFee(BASECHAIN,SALE_FIN_GAS)+8*calculateForwardFee(BASECHAIN,1300,2)
        +launchpad_control_value()*(vesting?2:1)
        +2*jetton_leg_value(profile.walletGas,profile.walletGram,t,notify,0,0,SALE_BOUNCE_GAS)
        +jetton_leg_value(profile.walletGas,profile.walletGram,t,0,0,0,SALE_BOUNCE_GAS)
        +jetton_leg_value(POOL_PUBLIC_WALLET_GAS_X,0,x,notify,0,0,SALE_BOUNCE_GAS)
        +jetton_leg_value(POOL_PUBLIC_WALLET_GAS_X,0,x,0,0,0,SALE_BOUNCE_GAS);
}
// Qualified x6 price of 10,000 gas, rounded upward at both quote endpoints. Escrow stays with the creator throughout. The ceiling
// is recomputed for the immutable wallet profile instead of hardcoding one release's balance.
fun sale_creator_reserve(profile:T3Profile,vesting:bool):coins{
    val live=sale_settlement_budget(profile,vesting);
    val unit=calculateGasFeeWithoutFlatPrice(BASECHAIN,10000);
    return max(live,mul_div_round_up(live,4000005,unit));
}
// These code/data envelopes are qualified against the compiled children in the gas suite.
fun launchpad_rent(duration: int): coins { return calculateStorageFee(BASECHAIN, LAUNCHPAD_RENT_SECONDS+duration,400000,1200); }
fun launchpad_init_value(duration: int): coins { return launchpad_rent(duration)+calculateGasFee(BASECHAIN,LAUNCHPAD_INIT_GAS)
    +jetton_min_discover(1)+2*launchpad_control_value(); }
fun launchpad_initial(identity: SaleIdentity, book: cell): cell { return ChildStorage{identity:identity.toCell(),config:null,
    jetton:JettonManagedLedger{ledger:JettonLedger{slots:createEmptyMap(),owed:createEmptyMap(),debts:0},recovery:JettonRecoveries{slots:createEmptyMap()}}.toCell(),book}.toCell(); }
fun sale_empty_book(): cell { return SaleBook{ready:0,phase:0,inventory:0,raised:0,sold:0,t3Due:0,tokDue:0,openEntries:0,entries:createEmptyMap(),nominee:null}.toCell(); }
fun sale_bond_cost(p: BondingPricing, sold: int): int {
    return mul_div_round_up(sold,2*p.slopeDenominator*p.basePrice+p.slopeNumerator*sold,2*p.slopeDenominator*LAUNCHPAD_PRICE_SCALE);
}
fun sale_bond_safe(p: BondingPricing, sold: int): bool {
    return p.slopeNumerator*sold <= p.slopeDenominator*(LAUNCHPAD_MAX_PRICE-p.basePrice);
}
fun sale_price(kind: int, terms: SaleTerms, at: int): coins {
    if(kind==0){return FixedPricing.fromCell(terms.pricing).price;}
    if(kind==1){return BondingPricing.fromCell(terms.pricing).basePrice;}
    val p=AuctionPricing.fromCell(terms.pricing);
    return max(p.reservePrice,p.startPrice-max(at-terms.startTime,0)/p.decayInterval*p.tickSize);
}
fun sale_quote(kind: int, terms: SaleTerms, sold: coins, payment: coins, at: int): (coins, coins, coins) {
    val price=sale_price(kind,terms,at);
    if(kind!=1){val n=launchpad_tokens_for_payment(payment,price);return(n,launchpad_payment_for_tokens(n,price),price);}
    val p=BondingPricing.fromCell(terms.pricing);val cap=terms.caps.load();val start=sale_bond_cost(p,sold);
    var low=0;var high=cap.saleSupply-sold;
    while(low<high){val mid=low+(high-low+1)/2;if(sale_bond_cost(p,sold+mid)-start<=payment){low=mid;}else{high=mid-1;}}
    return(low,sale_bond_cost(p,sold+low)-start,price);
}
fun sale_terms_valid(kind: int, terms: SaleTerms): bool {
    val c=terms.caps.load();
    if(c.toCell().hash()!=terms.caps.hash()){return false;}
    if(kind>2 || terms.projectMaster.getWorkchain()!=0 || terms.lpRecipient.getWorkchain()!=0 || terms.xDecimals>18
        || !dlmm_bin_valid(terms.seedBin,POOL_PUBLIC_BIN_SPACING,terms.xDecimals)
        || terms.startTime<blockchain.now()+300 || terms.endTime<terms.startTime+900 || terms.endTime-terms.startTime>7776000
        || c.softCap<10000000000 || c.softCap>c.hardCap || c.minContribution==0 || c.minContribution>c.maxContribution
        || c.maxContribution>c.hardCap || c.minContribution*SALE_MAX_ENTRIES<c.hardCap || c.saleSupply==0 || c.saleSupply>=(1<<118)){return false;}
    if(terms.vesting!=null){val v=terms.vesting!.load();if(v.toCell().hash()!=terms.vesting!.hash()){return false;}if(v.beneficiary.getWorkchain()!=0||v.amount==0||v.cliff>v.duration||v.duration>315360000||v.period==0||v.period>v.duration){return false;}}
    if(kind==1){val p=BondingPricing.fromCell(terms.pricing);return p.toCell().hash()==terms.pricing.hash()&& p.curveKind==1&&p.basePrice>0&&p.basePrice<=LAUNCHPAD_MAX_PRICE&&p.slopeDenominator>0
        &&sale_bond_safe(p,c.saleSupply)&&sale_bond_cost(p,c.saleSupply)>=c.softCap;}
    var low:coins=0;var high:coins=0;
    if(kind==0){val p=FixedPricing.fromCell(terms.pricing);if(p.toCell().hash()!=terms.pricing.hash()){return false;}low=p.price;high=p.price;}
    else{val p=AuctionPricing.fromCell(terms.pricing);if(p.toCell().hash()!=terms.pricing.hash()){return false;}if(p.decayInterval==0||p.tickSize==0){return false;}low=p.reservePrice;high=p.startPrice;}
    return low>0&&low<=high&&high<=LAUNCHPAD_MAX_PRICE&&launchpad_tokens_for_payment(c.minContribution,high)>0&&launchpad_payment_for_tokens(c.saleSupply,low)>=c.softCap;
}

struct VestConfig { sale: address; terms: Cell<SaleVesting> }
// 256-bit cumulative counters: tokens recycled through a schedule can never overflow them.
// sweeps: the vault's JettonSweeps probe state (vesting_vault.tolk), null before the first VVSY.
struct VestBook { deposited: uint256; claimed: uint256; returned: uint256; start: uint32; failed: bool; sweeps: cell? }
struct (0x5656494e) VestInit { sale: address; projectMaster: address; terms: Cell<SaleVesting>; prepaidRent: coins }
fun vest_empty_book():cell{return VestBook{deposited:0,claimed:0,returned:0,start:0,failed:false,sweeps:null}.toCell();}
struct LpPeers { sale: address; lpRecipient: address; dlmmFactory: address }
struct LpAutoLeg { remaining:coins; id:uint64; sent:coins }
struct LpAuto { fund:coins; planned:bool; closed:bool; nextSide:uint8; seq:uint64; t3:Cell<LpAutoLeg>; x:Cell<LpAutoLeg> }
struct LpConfig { peers: Cell<LpPeers>; seedBin: int32; poolId: cell; automation:Cell<LpAuto> }
struct LpBook { pool: address?; armedAt: uint32; unlockAt: uint32; t3Bal: coins; tokenBal: coins }
struct LpInitMore { dlmmFactory: address; t3Master: address; projectMaster: address; profile: Cell<T3Profile> }
struct (0x4c56494e) LpInit { sale: address; lpRecipient: address; seedBin: int32; more: Cell<LpInitMore>; poolId: cell; prepaidRent: coins; seedReserve:coins }
fun lp_empty_book():cell{return LpBook{pool:null,armedAt:0,unlockAt:0,t3Bal:0,tokenBal:0}.toCell();}

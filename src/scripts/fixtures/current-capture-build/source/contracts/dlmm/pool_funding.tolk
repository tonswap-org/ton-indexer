tolk 1.5.0

import "@stdlib/gas-payments";
import "./constants";
import "../shared/platform_activity";
import "./pool_state_init";
import "../shared/jetton/jetton_quotes";
import "../shared/dex/swap_payload";

const POOL_RENT_SECONDS = 63072000;

fun pool_rent_target(binCount: int, positionCount: int, campaignCount: int): coins {
    val cells = 9000 + 2 * binCount + 3 * positionCount + 4 * campaignCount;
    return calculateStorageFee(BASECHAIN, POOL_RENT_SECONDS, 500 * cells, cells);
}
fun pool_tip(binCount: int, positionCount: int, campaignCount: int, before: coins): coins {
    return pool_tip_for_target(pool_rent_target(binCount, positionCount, campaignCount), before);
}
@inline
fun pool_tip_for_target(target: coins, before: coins): coins {
    return before < target ? target / 1024 : 0;
}
fun pool_init_balance(): coins { return pool_rent_target(0, 0, 0) / 4; }
fun pool_liq_log_fee(): coins { return calculateForwardFee(BASECHAIN, 1039, 2); }
fun pool_liq_aux_value(count: int): coins {
    return swap_notify_value() + calculateForwardFee(BASECHAIN, 247 + count * 289, 1 + count);
}
// PRDY, PLS3 and PCN3 carry an identity and its referenced wallet budget.
fun pool_registration_forward_fee(): coins { return calculateForwardFee(BASECHAIN, 1500, 3); }
fun pool_register_value(): coins {
    return calculateGasFee(BASECHAIN, FACTORY_READY_GAS) + 2 * pool_registration_forward_fee();
}
fun pool_init_value(walletGramX: coins): coins {
    // PINI and both TEP-89 TAKE handlers run on the child. Its final TAKE writes
    // the ready event and sends PRDY with the factory's budget attached.
    return pool_init_balance() + calculateGasFee(BASECHAIN, POOL_INIT_GAS)
        + 2 * calculateGasFee(BASECHAIN, POOL_DISCOVERY_REPLY_GAS)
        + jetton_discover_value(0) + jetton_discover_value(walletGramX)
        + swap_log_fee() + pool_registration_forward_fee() + pool_register_value();
}
fun pool_factory_target(codeBits: int, codeCells: int): coins {
    return calculateStorageFee(BASECHAIN, POOL_RENT_SECONDS, codeBits + 50000, codeCells + 100);
}
fun pool_factory_keep(codeBits: int, codeCells: int, before: coins): coins {
    val target = pool_factory_target(codeBits, codeCells);
    return before < target ? target / 32 : 0;
}
fun pool_factory_create_value(s: PoolFactoryStorage, walletGramX: coins, before: coins): coins {
    // A fresh-wallet pool with option marks has 13 data cells and 4249 bits
    // before the StateInit and message. Allow maximum-width wallet coin fields.
    return calculateGasFee(BASECHAIN, FACTORY_CREATE_GAS)
        + calculateForwardFee(BASECHAIN, s.poolCodeBits + 6000, s.poolCodeCells + 18)
        + calculateForwardFee(BASECHAIN, 0, 0)  // empty excess refund
        + pool_init_value(walletGramX) + pool_factory_keep(s.poolCodeBits, s.poolCodeCells, before);
}
fun pool_factory_relay_value(): coins {
    return calculateGasFee(BASECHAIN, FACTORY_RELAY_GAS) + calculateForwardFee(BASECHAIN, 600, 1)
        + calculateGasFee(BASECHAIN, POOL_ADMIN_GAS_MAX) + swap_log_fee() + activity_pool_cost();
}

fun pool_seed_query_value():coins{
    return calculateGasFee(BASECHAIN,ADD_GAS_MAX+85000)+2*calculateForwardFee(BASECHAIN,1200,2);
}

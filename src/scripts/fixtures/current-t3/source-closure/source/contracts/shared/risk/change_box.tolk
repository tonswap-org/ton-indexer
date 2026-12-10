tolk 1.5.0

import "@stdlib/gas-payments"

// A TEP-74 response address must be basechain (JettonLedger.sendTransfer), so a settlement payer on any other
// workchain is named through its change box: the basechain account whose StateInit is this code and the payer's
// address. The whole program: any inbound message sends the box's entire balance to that payer, with mode 128 + 2,
// so a balance that cannot pay the forward waits for the next message. Nothing else can move the balance, an
// external message is never accepted, and the box never deletes itself, so value that reaches it before or after
// its deployment goes to the payer.
fun rv_change_box_code(): cell asm "<{ SETCP0 c4 PUSH CTOS NEWC b{010000} STSLICECONST STSLICE 111 PUSHINT STZEROES ENDC 130 PUSHINT SENDRAWMSG }>c PUSHREF";

fun rv_change_box(payer: address): AutoDeployAddress {
    return { workchain: BASECHAIN, stateInit: { code: rv_change_box_code(), data: beginCell().storeAddress(payer).endCell() } };
}

// A box run measures 1,365 gas (tests/risk/RiskVaultSettlementPayer.spec.ts); the deployment carries 2,000.
const RV_CHANGE_BOX_GAS = 2000

// The deployment message: the box's gas and the forward of its StateInit (two cells of 160 and 267 bits).
fun rv_change_box_value(): coins {
    return calculateGasFee(BASECHAIN, RV_CHANGE_BOX_GAS) + calculateForwardFee(BASECHAIN, 600, 3);
}

// The native return fits in the message root. Its only forwarding charge is the destination tariff's lump price.
fun rv_box_forward(payer: address): coins {
    return calculateForwardFee(payer.getWorkchain() == MASTERCHAIN ? MASTERCHAIN : BASECHAIN, 0, 0) + 1;
}

// Fresh boxes contain the account storage root, fixed code and payer data. The qualified network admits
// no extra currencies. Cover even a receipt delayed to the end of the uint32 timestamp domain.
fun rv_box_rent(): coins {
    return calculateStorageFee(BASECHAIN, 0xffffffff, 1023 + 160 + 267, 3);
}

// Both inputs to an active box can arrive last. Fund each forward independently, plus the native RVSH return.
fun rv_settlement_surcharge(payer: address): coins {
    if (payer.getWorkchain() == BASECHAIN) { return 0; }
    return calculateGasFee(BASECHAIN, RV_CHANGE_BOX_GAS) + 3 * rv_box_forward(payer) + 2 * rv_box_rent();
}

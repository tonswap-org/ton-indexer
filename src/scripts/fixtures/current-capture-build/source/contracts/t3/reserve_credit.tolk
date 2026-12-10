tolk 1.5.0

import "recovery_types";
import "hub_record_types";
import "wallet_budget";

// A credit certificate names a deposit into the hub's reserve wallet (its balance rose by amount, from an
// internal transfer of owner) that the hub never registered: its notification aborted at the hub, or the
// reserve wallet sent none. The deposit's key is the receipt transaction's LT, as for a notification, so its
// record refuses a second registration. Evidence older than T3_EVIDENCE_SECONDS is refused: the record, which
// keeps a year of rent, outlives it.
fun t3_credit_certificate(sender: address, config: Cell<ProofConfig>, proofCode: cell, pinnedProofHash: uint256,
        hub: address, master: address, wallet: address, reserveCodeHash: uint256): (uint64, T3ReserveCredit) {
    assert (sender == t3_checked_proof_address(config,proofCode,pinnedProofHash)) throw 979;
    val cfg = config.load(); val c = cfg.credit.load(); var ids = c.identities.beginParse();
    val owner = ids.loadAddress();
    assert (ids.loadAddress() == hub && ids.loadAddress() == master) throw 971; ids.assertEnd();
    assert (owner.getWorkchain() == 0 && owner != hub) throw 971;
    var wallets = c.wallets.beginParse();
    assert (wallets.loadAddress() == wallet && wallets.loadAddress() == hub) throw 972;
    val queryId = wallets.loadUint(64); val amount = wallets.loadCoins(); val receiptAt = wallets.loadUint(32); wallets.assertEnd();
    assert (amount > 0) throw 973;
    assert (c.codeHash == reserveCodeHash) throw 974;
    val receipt = cfg.targets.load().source.load(); assert (receipt.lt > 0) throw 975;
    assert (blockchain.now() <= receiptAt + T3_EVIDENCE_SECONDS) throw 976;
    return (receipt.lt, { owner, queryId: queryId as uint64, amount, intent: c.intent });
}

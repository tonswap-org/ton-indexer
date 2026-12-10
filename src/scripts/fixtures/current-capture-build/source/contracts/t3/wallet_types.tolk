tolk 1.5.0

import "../generated/op/t3";

// The payload cell retains the entire original Either encoding, including its tag.
struct WalletDetails { queryId: uint64; response: address?; forwardValue: coins; forwardPayload: cell; customPayload: cell? }
struct WalletTerms { owner: address; recipient: address; burn: bool; amount: coins; details: Cell<WalletDetails> }
// sentAt: when this attempt was sent, by the wallet (attempt 0) or by the transfer's record (later attempts).
struct WalletAttempt { id: uint64; originLt: uint64; attempt: uint64; sentAt: uint32; terms: Cell<WalletTerms> }
struct WalletConfig { owner: address; master: address; proofCodeHash: uint256 }
struct T3WalletState { config: Cell<WalletConfig>; balance: coins; nextId: uint65; protectedCredits: uint256; acceptedTransfers: uint256 }

@inline_ref
fun t3_wallet_initial_state(owner: address, master: address, proofCodeHash: uint256): Cell<T3WalletState> {
    val config: WalletConfig = { owner, master, proofCodeHash };
    return T3WalletState { config: config.toCell(), balance: 0, nextId: 0, protectedCredits: 0, acceptedTransfers: 0 }.toCell();
}
fun t3_wallet_init(owner: address, master: address, proofCodeHash: uint256, code: cell): AutoDeployAddress {
    return { workchain: 0, stateInit: { code, data: t3_wallet_initial_state(owner, master, proofCodeHash) } };
}
@inline_ref
fun t3_wallet_attempt_body(attempt: Cell<WalletAttempt>): cell {
    return beginCell().storeUint(attempt.load().terms.load().burn ? OP_T3_WALLET_BURN : OP_T3_WALLET_DELIVERY, 32)
        .storeRef(attempt).endCell();
}
fun t3_wallet_mint_body(queryId: uint64, amount: coins, mintIdentity: cell, response: address?): cell {
    return beginCell().storeUint(OP_T3_WALLET_MINT, 32).storeUint(queryId, 64).storeCoins(amount)
        .storeRef(mintIdentity).storeAddressOpt(response).endCell();
}

// One account per failed outgoing transfer: the recovery state of the transfer `id` that `wallet` started at
// logical time `originLt`, and nothing else. The logical time keeps ids of a redeployed wallet, which restart at
// zero, from reaching an earlier incarnation's records. `number` and `terms` (the hash of the terms cell) identify
// the current attempt. walletCells and
// walletBits are the wallet's code geometry, with which the record prices a dispatch exactly as the wallet does.
const T3_RECORD_EMPTY = 0;
const T3_RECORD_FAILED = 1;
const T3_RECORD_SENT = 2;
const T3_RECORD_CANCELLED = 3;
struct T3RecordState { wallet: address; id: uint64; phase: uint2; number: uint64; originLt: uint64; terms: uint256; walletCells: uint16; walletBits: uint32 }

fun t3_record_initial_state(wallet: address, id: uint64, originLt: uint64): Cell<T3RecordState> {
    return T3RecordState { wallet, id, phase: T3_RECORD_EMPTY, number: 0, originLt, terms: 0, walletCells: 0, walletBits: 0 }.toCell();
}
fun t3_record_init(wallet: address, id: uint64, originLt: uint64, code: cell): AutoDeployAddress {
    return { workchain: 0, stateInit: { code, data: t3_record_initial_state(wallet, id, originLt) } };
}
// A record's request to its wallet (WalletDispatch, WalletRestore): the same shape as a delivery or burn body.
fun t3_record_request(op: int, attempt: Cell<WalletAttempt>): cell {
    return beginCell().storeUint(op, 32).storeRef(attempt).endCell();
}

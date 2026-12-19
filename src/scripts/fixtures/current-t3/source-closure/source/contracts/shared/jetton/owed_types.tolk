tolk 1.5.0

// Shared by a jetton holder (jetton_slots.tolk) and its debt accounts (owed_account.tolk).
import "@stdlib/gas-payments"
import "@stdlib/exotic-cells"

const OWED_EMPTY = 0
const OWED_OPEN = 1
const OWED_CLAIMED = 2
// The holder accepted the dispatch. Its OwedPaid or its journal authenticates this terminal phase.
const OWED_PAID = 3
// Allowance for a claim or a refused claim with a small payload.
const OWED_ACCOUNT_GAS = 20000
// OwedOpen keeps the debt by reference regardless of payload size.
const OWED_OPEN_GAS = 5000
// Gas of a holder's OwedPay up to and including its value check: what a refused claim costs the holder.
const OWED_PAY_CHECK_GAS = 40000
// Both a claim at the account and the holder's check size the debt, which loads each of its cells once: more gas
// per cell (a cell load), so a debt of 257 cells is priced as such.
const OWED_CELL_GAS = 100
// Gas of the account's OwedPaid, which the holder's payout funds.
const OWED_PAID_GAS = 5000
const OWED_REPAIR_GAS = 50000
const OWED_REPAIR_BATCH = 8
const JETTON_WALLET_RENT_SECONDS = 157680000
const JETTON_OWED_KEEP_SECONDS = 3155760000
const JETTON_OWED_DELETE_DUE = 1000000000

fun owed_storage_rent(bits: int, cells: int): coins {
    return max(calculateStorageFee(BASECHAIN, JETTON_WALLET_RENT_SECONDS, bits, cells),
        calculateStorageFee(BASECHAIN, JETTON_OWED_KEEP_SECONDS, bits, cells) - JETTON_OWED_DELETE_DUE);
}

// The account's data beside the debt cell (holder, id, phase, Maybe bit, claimer, kept) at full width,
// and the debt cell's own fields at full width.
const OWED_ACCOUNT_DATA_BITS = 267 + 64 + 2 + 1 + 267 + 124 + 1
const OWED_DEBT_BITS = 8 + 267 + 124 + 64 + 124
// OwedOpen beside the debt: op, id and the StateInit's data cell (whose code cell graph is counted separately).
const OWED_OPEN_BITS = 32 + 64 + 5 + OWED_ACCOUNT_DATA_BITS
// OwedOpen without a StateInit (owedDefer) beside the debt: op and id.
const OWED_DEFER_BITS = 32 + 64

// One payout a holder could not make: for whom, how much, and the query id, forward value and forward
// payload the payout carried (an empty cell when it had none). A claim pays exactly this from the holder's
// own jetton wallet, the payload wrapped in the claim receipt.
struct OwedDebt { slot: uint8; owner: address; amount: coins; queryId: uint64; forward: coins; payload: cell }
// While CLAIMED: whom the claim's GRAM goes back to and what the account held before (its rent), for the
// refusal of the request.
struct OwedRepair { nonce: uint64; head: uint256 }
struct OwedAccount { holder: address; id: uint64; phase: uint2; debt: Cell<OwedDebt>?; claimer: address?; kept: coins; repair: Cell<OwedRepair>? = null }

struct (0x4f574f50) OwedOpen { id: uint64; debt: Cell<OwedDebt> }
// The claimer names who gets the GRAM back: the payout's excess, or the value of a request the holder refuses.
struct (0x4f57434c) OwedClaim { excessTo: address }
// A claim by the debt's recorded owner that names who is paid instead: for an owner the holder cannot pay (its
// wallet refuses the payout, or it is one of the holder's own slot wallets or masters).
struct (0x4f574354) OwedClaimTo { excessTo: address; payee: address }
struct (0x4f575059) OwedPay { id: uint64; excessTo: address; debt: Cell<OwedDebt> }
struct (0x4f575254) OwedReturned { id: uint64 }
// The holder's acceptance of the account's request, sent from the transaction that pays the debt.
struct (0x4f575044) OwedPaid { id: uint64 }
// The holder hashes these entries in transaction order. A null debt records an accepted dispatch.
struct OwedJournalEntry { id: uint64; prev: uint256; debt: Cell<OwedDebt>? }
struct OwedJournalBatch { entry: Cell<OwedJournalEntry>; next: cell? }
// kind 0 starts at the account, 1 requests the holder's snapshot, 2 returns it, 3 advances the proof.
struct (0x4f574644) OwedFund { kind: uint2; tail: RemainingBitsAndRefs }

fun owed_account_init(holder: address, id: uint64, code: cell): AutoDeployAddress {
    return { workchain: BASECHAIN, stateInit: { code, data: OwedAccount { holder, id, phase: OWED_EMPTY, debt: null, claimer: null, kept: 0 }.toCell() } };
}

// What the holder's OwedPaid costs it: the account's compute and the message's forward.
fun owed_paid_value(): coins {
    return calculateGasFee(BASECHAIN, OWED_PAID_GAS) + calculateForwardFee(BASECHAIN, 32 + 64, 0);
}

// What a claim must bring before it touches the debt: its own compute and that of its bounce, both
// forwards of the request and the holder's refusal. So a refused claim never spends the account's rent.
fun owed_claim_floor(debtBits: int, debtCells: int): coins {
    return calculateGasFee(BASECHAIN, OWED_ACCOUNT_GAS + OWED_CELL_GAS * debtCells) + calculateGasFee(BASECHAIN, OWED_ACCOUNT_GAS)
        + calculateGasFee(BASECHAIN, OWED_PAY_CHECK_GAS + OWED_CELL_GAS * debtCells)
        + 2 * calculateForwardFee(BASECHAIN, debtBits + 32 + 64 + 267 + 1000, debtCells + 1);
}

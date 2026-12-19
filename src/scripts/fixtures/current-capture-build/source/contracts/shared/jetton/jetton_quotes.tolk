tolk 1.5.0

// Runtime fee quotes shared by ledger holders and the order intake path.
import "@stdlib/gas-payments"
import "@stdlib/exotic-cells"
import "owed_types"
import "@gen/owed_account_code"

const JETTON_V21_WALLET_GAS = 14000
const JETTON_DEFAULT_WALLET_GAS = 30000
// Includes scans of all 16 ready slots, including optional-slot discovery retries.
const JETTON_DSCW_GAS = 100000
const JETTON_NOTIFY_GAS = 45000
// The master forwards its remainder to a full-ledger checkTake/commitTake reply.
const JETTON_PROVIDE_GAS = 100000
// A holder's OwedPay: authenticating the debt account, pricing the payout and sending it.
const JETTON_OWED_PAY_GAS = 60000
const JETTON_REFUND_TAIL_GAS = 350000
// Immutable measurements of one wallet implementation, supplied by its deployment profile.
struct JettonWalletBudget {
    senderGas: uint32;
    walletBounceGas: uint32;
    burnWalletGas: uint32;
    smallPayloadCells: uint16;
    largeWalletGas: uint32;
    largeSenderGas: uint32;
    rentSeconds: uint32;
    rentBits: uint32;
    rentCells: uint16;
    initBits: uint32;
    initCells: uint16;
    initCopies: uint8;
    transferBits: uint16;
    transferCells: uint8;
    transferCopies: uint8;
    creditProtection: bool;
}

fun jetton_standard_budget(senderGas: int): Cell<JettonWalletBudget> {
    return JettonWalletBudget { senderGas: senderGas as uint32, walletBounceGas: 0, burnWalletGas: senderGas as uint32, smallPayloadCells: 65535,
        largeWalletGas: senderGas as uint32, largeSenderGas: senderGas as uint32,
        rentSeconds: JETTON_WALLET_RENT_SECONDS, rentBits: 1100, rentCells: 3,
        initBits: 8500, initCells: 18, initCopies: 1,
        transferBits: 880, transferCells: 1, transferCopies: 3, creditProtection: false }.toCell();
}

fun jetton_budget_try_parse(c: cell): JettonWalletBudget? {
    val (s, exotic) = c.beginParseSpecial();
    if (exotic || s.remainingBitsCount() != 345 || s.remainingRefsCount() != 0) { return null; }
    return JettonWalletBudget.fromSlice(s);
}

fun jetton_budget_valid(p: JettonWalletBudget, walletGas: int): bool {
    return p.senderGas >= 10000 && p.senderGas <= walletGas
        && p.smallPayloadCells > 0
        && p.largeSenderGas >= p.senderGas && p.largeWalletGas >= walletGas
        && p.largeSenderGas <= p.largeWalletGas && p.largeWalletGas <= 2000000 && p.walletBounceGas <= 500000 && p.burnWalletGas >= p.senderGas && p.burnWalletGas <= 2000000 && p.rentSeconds > 0
        && p.rentBits > 0 && p.rentCells > 0 && p.initBits > 0 && p.initCells > 0
        && p.initCopies > 0 && p.initCopies <= 4 && p.transferBits >= 880
        && p.transferCells > 0 && p.transferCopies >= 3 && p.transferCopies <= 8;
}

fun jetton_leg_bounds(walletGas: int, walletGram: coins, p: JettonWalletBudget,
    payloadBits: int, payloadCells: int, bounceGas: int): (coins, coins) {
    val fwd = calculateForwardFee(BASECHAIN, p.transferBits + payloadBits, p.transferCells + payloadCells);
    val large = payloadCells > p.smallPayloadCells;
    // The source wallet's compute, priced once: an accepted transfer and the source's own refusal both spend it.
    val senderGas = large ? p.largeSenderGas : p.senderGas;
    val sender = calculateGasFee(BASECHAIN, senderGas);
    // Each transaction has its own flat price, including a conservatively zero
    // remainder when a standard profile allocates all gas to the source.
    val largeWalletGas: int = p.largeWalletGas;
    val own = sender + calculateGasFee(BASECHAIN, (large ? largeWalletGas : walletGas) - senderGas)
        + calculateStorageFee(BASECHAIN, p.rentSeconds, p.rentBits, p.rentCells);
    val accepted = p.transferCopies * fwd
        + p.initCopies * calculateForwardFeeWithoutLumpPrice(BASECHAIN, p.initBits, p.initCells)
        + max(own, walletGram) + 1;
    // Recipient failure cannot commit its forwarded value. It can instead fund
    // the source wallet's authenticated failure journal.
    val downstream: coins = p.walletBounceGas == 0 ? 0 : accepted + calculateGasFee(BASECHAIN, p.walletBounceGas);
    if (bounceGas == 0) { return (accepted, downstream); }
    // Own-wallet refusal and accepted downstream delivery are exclusive. A refusal
    // returns the unused forward value; budget its source compute and full rich body.
    // Four envelopes cover the command, rich refusal, holder log and excess. A leg without a payload (0 cells) is
    // owed with an empty cell: its opening counts one.
    val refused = sender + calculateGasFee(BASECHAIN, bounceGas)
        + jetton_owed_open_value(payloadBits, max(payloadCells, 1)) + 4 * calculateForwardFee(BASECHAIN, 1238 + payloadBits, 3 + payloadCells) + 1;
    return (accepted, max(refused, downstream));
}

fun jetton_leg_value(walletGas: int, walletGram: coins, p: JettonWalletBudget,
    forwardGram: coins, payloadBits: int, payloadCells: int, bounceGas: int): coins {
    val (accepted, refused) = jetton_leg_bounds(walletGas, walletGram, p, payloadBits, payloadCells, bounceGas);
    return max(forwardGram + accepted, refused);
}

// The forward of OwedOpen with the canonical account StateInit.
fun jetton_owed_open_forward(payloadBits: int, payloadCells: int): coins {
    return calculateForwardFee(BASECHAIN, JETTON_OWED_CODE_BITS + OWED_OPEN_BITS + OWED_DEBT_BITS + payloadBits, JETTON_OWED_CODE_CELLS + 3 + payloadCells);
}

// The forward of OwedOpen without a StateInit, counting its body as a cell of its own.
fun jetton_owed_defer_forward(payloadBits: int, payloadCells: int): coins {
    return calculateForwardFee(BASECHAIN, OWED_DEFER_BITS + OWED_DEBT_BITS + payloadBits, 2 + payloadCells);
}

// The full rent of a debt account, for a debt whose payload has this size: the larger of five years' rent
// (active that long, frozen only when the due passes the freeze limit after it) and 100 years' rent less the delete
// limit (deleted no sooner). The second binds only for large payloads: above about 150 payload cells at today's
// prices, about 25 at six times them.
fun jetton_owed_rent(payloadBits: int, payloadCells: int): coins {
    val bits = JETTON_OWED_CODE_BITS + OWED_ACCOUNT_DATA_BITS + OWED_DEBT_BITS + payloadBits;
    val cells = JETTON_OWED_CODE_CELLS + 2 + payloadCells;
    return owed_storage_rent(bits, cells);
}

// Five years' rent of the same account: the term every debt account is opened with at least.
fun jetton_owed_term_rent(payloadBits: int, payloadCells: int): coins {
    val bits = JETTON_OWED_CODE_BITS + OWED_ACCOUNT_DATA_BITS + OWED_DEBT_BITS + payloadBits;
    val cells = JETTON_OWED_CODE_CELLS + 2 + payloadCells;
    return calculateStorageFee(BASECHAIN, JETTON_WALLET_RENT_SECONDS, bits, cells);
}

// The rent an opening sends: the full rent when the value at hand covers it, exactly the value at hand below that,
// and never less than the five-year term. A holder spends its own balance on a debt only to keep that term, so an
// entitlement is never lost for lack of rent, and never on the longer durability of someone else's debt. OwedFund
// tops an account up later.
fun jetton_owed_opening_rent(term: int, full: int, atHand: int): int {
    return max(term, min(full, atHand));
}

// Gas a handler may still spend after measuring the value at hand for an opening: the opening itself, the excess
// and the handler's own bookkeeping and save.
const JETTON_OWED_TAIL_GAS = 40000

// The value at hand for an opening in a handler that returns the rest of `value` in one excess: `value` less the
// handler's gas so far, JETTON_OWED_TAIL_GAS more and that excess's forward.
fun jetton_owed_at_hand(value: int): int {
    return value - calculateGasFee(BASECHAIN, getGasConsumedAtTheMoment() + JETTON_OWED_TAIL_GAS) - calculateForwardFee(BASECHAIN, 0, 0);
}

// The external OwedCredited log of an opening.
fun jetton_owed_log_fee(): coins {
    return calculateForwardFee(BASECHAIN, 32 + 64 + 8 + 267 + 124 + 64 + 8, 0);
}

// What OwedOpen carries: the opening compute and the rent, given the value at hand for the opening. The holder
// pays the forward and the log separately; they come out of the value at hand first.
fun jetton_owed_account_value(payloadBits: int, payloadCells: int, atHand: int): coins {
    val gas = calculateGasFee(BASECHAIN, OWED_OPEN_GAS);
    val rent = jetton_owed_opening_rent(jetton_owed_term_rent(payloadBits, payloadCells), jetton_owed_rent(payloadBits, payloadCells),
        atHand - gas - jetton_owed_open_forward(payloadBits, payloadCells) - jetton_owed_log_fee());
    return gas + rent;
}

// The full opening, which quotes collect: with it at hand an opening sends the full rent.
fun jetton_owed_open_value(payloadBits: int, payloadCells: int): coins {
    return calculateGasFee(BASECHAIN, OWED_OPEN_GAS) + jetton_owed_rent(payloadBits, payloadCells)
        + jetton_owed_open_forward(payloadBits, payloadCells) + jetton_owed_log_fee();
}

fun jetton_notify_value(): coins {
    return calculateGasFee(BASECHAIN, JETTON_NOTIFY_GAS);
}

fun jetton_discover_value(walletGram: coins): coins {
    return max(calculateGasFee(BASECHAIN, JETTON_PROVIDE_GAS), walletGram)
        + 2 * calculateForwardFee(BASECHAIN, 1000, 2);
}

fun jetton_min_discover(sends: int): coins {
    return sends * jetton_discover_value(0) + calculateGasFee(BASECHAIN, JETTON_DSCW_GAS);
}

fun jetton_owed_floor(handlerGas: int, spent: coins, payloadBits: int, payloadCells: int): coins {
    return spent + calculateGasFee(BASECHAIN, handlerGas) + jetton_owed_open_value(payloadBits, payloadCells);
}


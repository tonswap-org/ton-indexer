tolk 1.5.0

// Wrapped GRAM: a TEP-74 and TEP-89 jetton whose every unit is one nanogram held by this minter, so a DLMM pool
// can pair native GRAM with T3. There is no admin, pause or upgrade. Supply grows only by a deposit and falls
// only by a burn or a failed mint, and each of those moves exactly the same amount of native GRAM. The minter
// keeps its balance at least its supply plus its own rent reserve; storage rent is the one thing that can draw
// that reserve down, and every mint refills it while it is below its target.
// Wallets run the vendored jetton v2.1 code unchanged (contracts/vendor/jetton-v2.1/JettonWallet.tolk).

import "@stdlib/gas-payments"
import "@stdlib/exotic-cells"
import "@gen/JettonWallet.code"
import "@gen/op/tep"
import "@gen/op/wgram"
import "@gen/op/restricted_jetton_top_up"
import "../shared/jetton/tep74_codec"
import "../shared/utils/rich_bounce"

const ERR_WGRAM = 3110;
// A v2.1 wallet lives in its owner's shard (contracts/vendor/jetton-v2.1/sharding.tolk).
const WGRAM_SHARD_DEPTH = 8;
// Measured handler bounds with headroom (tests/dex/WrappedGram.spec.ts).
const WGRAM_MINT_GAS = 12000;
const WGRAM_BURN_GAS = 7000;
// The qualified gas bound of a v2.1 wallet handler (JETTON_V21_WALLET_GAS in contracts/shared/jetton/jetton_quotes.tolk).
const WGRAM_WALLET_GAS = 14000;
// A new wallet keeps five years of rent for 1026 bits in 3 cells (calculateJettonWalletMinStorageFee in
// contracts/vendor/jetton-v2.1/fees-management.tolk) and returns the rest of a mint to its response address.
const WGRAM_WALLET_RENT_SECONDS = 157680000;
const WGRAM_WALLET_RENT_BITS = 1026;
const WGRAM_WALLET_RENT_CELLS = 3;
// The internal transfer that deploys a wallet: the wallet code (5325 bits in 10 cells), the data and StateInit
// cells and a full body root cell, which holds any inline forward payload.
const WGRAM_DEPLOY_BITS = 7000;
const WGRAM_DEPLOY_CELLS = 13;
// A full root cell: the wallet's transfer notification with any inline payload, and the WGWR request in a getter quote.
const WGRAM_ROOT_BITS = 1023;
// The wallet's excess, and this minter's release or refund.
const WGRAM_REPLY_BITS = 230;
// The wallet's burn notification (MESSAGE_SIZE_BURN_NOTIFICATION_* in fees-management.tolk).
const WGRAM_BURN_NOTE_BITS = 754;
// The minter's own rent reserve: five years of its code and data within this bound (WRAPPED_GRAM_STATE_BOUND in the wrapper).
const WGRAM_RENT_SECONDS = 157680000;
const WGRAM_YEAR = 31536000;
const WGRAM_STATE_BITS = 32000;
const WGRAM_STATE_CELLS = 64;

struct WgramStorage {
    totalSupply: coins;
    metadata: cell;
}

// The empty storage of a v2.1 wallet (WalletStorage in contracts/vendor/jetton-v2.1/storage.tolk).
struct WgramWalletStorage {
    balance: coins;
    owner: address;
    minter: address;
}

struct (0x57475752) WrapGram {
    queryId: uint64;
    amount: coins;
    recipient: address;
    responseTo: address?;
    forwardGram: coins;
    forwardPayload: RemainingBitsAndRefs;
}

struct (0x5747524c) GramReleased {
    queryId: uint64;
    amount: coins;
}

struct (0x57475246) GramRefunded {
    queryId: uint64;
    amount: coins;
}

// burn_notification#7bdd97de after its opcode, as the v2.1 wallet writes it.
struct WgramBurnNotification {
    queryId: uint64;
    amount: coins;
    owner: address;
    responseTo: address?;
}

// provide_wallet_address#2c76b973 after its opcode.
struct WgramProvideWallet {
    queryId: uint64;
    owner: address;
    includeOwner: bool;
}

fun WgramStorage.load(): WgramStorage { return WgramStorage.fromCell(contract.getData()); }
fun WgramStorage.save(self) { contract.setData(self.toCell()); }

fun wgram_wallet(owner: address): AutoDeployAddress {
    val data = WgramWalletStorage { balance: 0, owner, minter: contract.getAddress() };
    return { workchain: BASECHAIN, stateInit: { code: jettonWalletCompiledCode(), data: data.toCell() },
        toShard: { fixedPrefixLength: WGRAM_SHARD_DEPTH, closeTo: owner } };
}

fun wgram_rent_target(): coins {
    return calculateStorageFee(BASECHAIN, WGRAM_RENT_SECONDS, WGRAM_STATE_BITS, WGRAM_STATE_CELLS);
}

// While the reserve above supply is below its target, each mint keeps a thirty-second of the target.
fun wgram_keep(base: coins, supply: coins): coins {
    val target = wgram_rent_target();
    return base < supply + target ? target / 32 : 0;
}

// What a mint costs beyond the minted amount: this handler, the wallet's deployment message, the wallet's handler
// and five-year rent, its excess and, with a forward, the notification and its value. A payload with references
// adds `payloadFee` to each message that carries it. The wallet returns what it does not spend to the response
// address.
fun wgram_mint_value(forwardGram: coins, payloadFee: coins, keep: coins): coins {
    val notify: coins = forwardGram == 0 ? 0 as coins : forwardGram + calculateForwardFee(BASECHAIN, WGRAM_ROOT_BITS, 1) + payloadFee;
    return calculateGasFee(BASECHAIN, WGRAM_MINT_GAS)
        + calculateForwardFee(BASECHAIN, WGRAM_DEPLOY_BITS, WGRAM_DEPLOY_CELLS) + payloadFee
        + calculateGasFee(BASECHAIN, WGRAM_WALLET_GAS)
        + calculateStorageFee(BASECHAIN, WGRAM_WALLET_RENT_SECONDS, WGRAM_WALLET_RENT_BITS, WGRAM_WALLET_RENT_CELLS)
        + calculateForwardFee(BASECHAIN, WGRAM_REPLY_BITS, 1)
        + notify + keep;
}

// The balance before this message's value, after its storage phase: rent comes out of the reserve, never out of
// a deposit or a release.
fun wgram_base(value: coins): coins {
    return max(contract.getOriginalBalance() - value, 0);
}

// Keeps the old balance, the deposit and any rent keep, and sends the rest of the attachment with the internal
// transfer. Its bounce returns the body's root cell, which holds the amount and the depositor, so a wallet that
// refuses it returns the deposit through onBouncedMessage at a cost that no payload can raise.
fun wgram_mint(s: WgramStorage, reserve: coins, queryId: uint64, amount: coins, recipient: address, responseTo: address?,
    forwardGram: coins, forwardPayload: slice, initiator: address) {
    assert (amount > 0 && recipient.getWorkchain() == BASECHAIN) throw ERR_WGRAM;
    var st = s;
    st.totalSupply += amount;
    st.save();
    reserveGramsOnBalance(reserve + amount, RESERVE_MODE_EXACT_AMOUNT | RESERVE_MODE_BOUNCE_ON_ACTION_FAIL);
    val body = beginCell().storeUint(OP_TEP74_INTERNAL_TRANSFER, 32).storeUint(queryId, 64).storeCoins(amount)
        .storeAddress(initiator).storeAddressOpt(responseTo).storeCoins(forwardGram).storeSlice(forwardPayload).endCell();
    createMessage({ bounce: BounceMode.RichBounceOnlyRootCell, dest: wgram_wallet(recipient), value: 0, body })
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
}

// TEP-74 Either Cell ^Cell: a reference form carries nothing after its reference.
fun wgram_payload_valid(payload: slice): bool {
    if (payload.remainingBitsCount() < 1) { return false; }
    if (payload.preloadUint(1) == 0) { return true; }
    return payload.remainingBitsCount() == 1 && payload.remainingRefsCount() == 1;
}

fun onInternalMessage(in: InMessage) {
    var body = in.body;
    if (body.remainingBitsCount() >= 32) {
        val op = body.loadUint(32);
        if (op == OP_TEP74_BURN_NOTIFICATION) {
            val note = lazy WgramBurnNotification.fromSlice(body);
            assert (in.senderAddress == wgram_wallet(note.owner).calculateAddress()) throw ERR_WGRAM;
            var s = lazy WgramStorage.load();
            s.totalSupply -= note.amount;
            s.save();
            // A wallet's minimum attachment leaves this handler about 4071 gas (GAS_CONSUMPTION_BURN_NOTIFICATION in
            // fees-management.tolk), and neither a refusal nor an out-of-gas end could pay for its bounce. So a
            // genuine burn is never refused: this minter buys the rest of its gas and the release repays it,
            // because the reserve keeps the old balance less the burned amount. Dust below that gas, burned with
            // less than that gas, cannot repay it: its supply goes and its GRAM stays here as reserve.
            val gasFee = calculateGasFee(BASECHAIN, WGRAM_BURN_GAS);
            if (note.amount < gasFee && in.valueCoins < gasFee) { return; }
            setGasLimit(WGRAM_BURN_GAS);
            val base = wgram_base(in.valueCoins);
            reserveGramsOnBalance(max(base - note.amount, 0), RESERVE_MODE_EXACT_AMOUNT);
            createMessage({ bounce: BounceMode.NoBounce, dest: note.responseTo == null ? note.owner : note.responseTo!,
                value: 0, body: GramReleased { queryId: note.queryId, amount: note.amount } })
                .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
            return;
        }
        if (op == OP_GRAM_WRAP) {
            val req = WrapGram.fromSlice(in.body);
            assert (wgram_payload_valid(req.forwardPayload)) throw ERR_WGRAM;
            // References are forwarded with the deployment and again with any notification; this request carried
            // them once, so its own forward fee bounds each of those.
            val payloadFee: coins = req.forwardPayload.remainingRefsCount() == 0 ? 0 as coins : in.originalForwardFee;
            val base = wgram_base(in.valueCoins);
            val s = WgramStorage.load();
            val keep = wgram_keep(base, s.totalSupply);
            assert (in.valueCoins >= req.amount + wgram_mint_value(req.forwardGram, payloadFee, keep)) throw ERR_WGRAM;
            wgram_mint(s, base + keep, req.queryId, req.amount, req.recipient, req.responseTo, req.forwardGram, req.forwardPayload, in.senderAddress);
            return;
        }
        if (op == OP_TEP89_PROVIDE_WALLET_ADDRESS) {
            val req = WgramProvideWallet.fromSlice(body);
            val wallet: address? = req.owner.getWorkchain() == BASECHAIN ? wgram_wallet(req.owner).calculateAddress() : null;
            val reply = beginCell().storeUint(OP_TEP89_TAKE_WALLET_ADDRESS, 32).storeUint(req.queryId, 64).storeAddressOpt(wallet)
                .storeMaybeRef(req.includeOwner ? beginCell().storeAddress(req.owner).endCell() : null).endCell();
            createMessage({ bounce: BounceMode.NoBounce, dest: in.senderAddress, value: 0, body: reply })
                .send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_BOUNCE_ON_ACTION_FAIL);
            return;
        }
        if (op == OP_JETTON_TOP_UP) { return; }
        // Otherwise only a text comment, which wraps like an empty body.
        assert (op == 0) throw ERR_WGRAM;
    } else {
        assert (body.isEmpty()) throw ERR_WGRAM;
    }
    // An empty body or a text comment wraps the whole attachment, less the fixed mint cost, into the sender's wallet.
    val base = wgram_base(in.valueCoins);
    val s = WgramStorage.load();
    val keep = wgram_keep(base, s.totalSupply);
    wgram_mint(s, base + keep, 0, in.valueCoins - wgram_mint_value(0, 0, keep), in.senderAddress, in.senderAddress,
        0, beginCell().storeBool(false).endCell().beginParse(), in.senderAddress);
}

// Only the internal transfer is bounceable, with its body's root cell. A refused mint never existed: its supply goes
// and its deposit returns to the depositor with what is left of the bounced value. A body of another shape changes
// nothing. The network clears the bounced flag of every message a contract sends, so a bounce here is one of this
// minter's own transfers. Its body does not name the recipient, so the sender, the recipient's wallet, can only be
// checked to be a basechain account like every wallet this minter deploys.
fun onBouncedMessage(in: InMessageBounced) {
    if (!rich_bounce_is_canonical(in.bouncedBody) || in.senderAddress.getWorkchain() != BASECHAIN) { return; }
    var (s, exotic) = RichBounceBody.fromSlice(in.bouncedBody).originalBody.beginParseSpecial();
    if (exotic || s.remainingBitsCount() < 96 || s.loadUint(32) != OP_TEP74_INTERNAL_TRANSFER) { return; }
    val queryId = s.loadUint(64) as uint64;
    val amount = s.tryLoadCoins();
    val depositor = s.tryLoadStdAddress();
    var st = WgramStorage.load();
    if (amount == null || depositor == null || amount! > st.totalSupply) { return; }
    st.totalSupply -= amount!;
    st.save();
    reserveGramsOnBalance(max(wgram_base(in.valueCoins) - amount!, 0), RESERVE_MODE_EXACT_AMOUNT);
    createMessage({ bounce: BounceMode.NoBounce, dest: depositor!, value: 0, body: GramRefunded { queryId, amount: amount! } })
        .send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
}

get fun get_jetton_data(): (coins, bool, any_address, cell, cell) {
    val s = WgramStorage.load();
    // Any deposit mints, and no admin exists.
    return (s.totalSupply, true, createAddressNone(), s.metadata, jettonWalletCompiledCode());
}

get fun get_wallet_address(owner: address): address {
    return wgram_wallet(owner).calculateAddress();
}

// The attachment of WGWR beyond its amount, for a forward of this value and a payload whose references hold
// `payloadBits` in `payloadCells` (0 and 0 for no payload or a payload of bits only). An empty or text transfer
// mints its value less get_mint_min_value(0, 0, 0).
get fun get_mint_min_value(forwardGram: coins, payloadBits: int, payloadCells: int): coins {
    // The request's own forward fee when it carries references: a full root cell and those references.
    val payloadFee: coins = payloadCells == 0 ? 0 as coins : calculateForwardFee(BASECHAIN, WGRAM_ROOT_BITS + payloadBits, 1 + payloadCells);
    return wgram_mint_value(forwardGram, payloadFee, wgram_keep(contract.getOriginalBalance(), WgramStorage.load().totalSupply));
}

// The attachment of a burn to a wallet for a release of at least the burned amount: the wallet's handler, its
// notification, this minter's handler and the release message. A wallet accepts less (calcMinimalBurnAmount in
// fees-management.tolk); the release then pays the difference out of the burned amount.
get fun get_burn_min_value(): coins {
    return calculateGasFee(BASECHAIN, WGRAM_WALLET_GAS) + calculateForwardFee(BASECHAIN, WGRAM_BURN_NOTE_BITS, 1)
        + calculateGasFee(BASECHAIN, WGRAM_BURN_GAS) + calculateForwardFee(BASECHAIN, WGRAM_REPLY_BITS, 1);
}

// The reserve above supply and one year of rent for the state bound, the runway pair deploy/check.ts reads. Mints
// keep refilling the reserve up to five years of that rent.
get fun get_rent_runway(): (int, coins) {
    return (contract.getOriginalBalance() - WgramStorage.load().totalSupply,
        calculateStorageFee(BASECHAIN, WGRAM_YEAR, WGRAM_STATE_BITS, WGRAM_STATE_CELLS));
}

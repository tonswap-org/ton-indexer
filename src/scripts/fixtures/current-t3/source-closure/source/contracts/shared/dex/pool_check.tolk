tolk 1.5.0

import "@stdlib/gas-payments"

// Anyone may ask the release's DLMM pool factory whether `pool` is the public-tier pool it makes for the jetton
// `xMaster` with `xDecimals` decimals, paired with T3. The factory answers the sender with the rest of the value,
// returning `echo`, the asker's own continuation of one cell without references, untouched. The factory derives the
// address from its own pool code and initial data, as it does when a pool reports ready, so no asker needs either.
struct (0x4650434b) FactoryPoolCheck { queryId: uint64; pool: address; xMaster: address; xDecimals: uint8; echo: cell }
struct (0x46504341) FactoryPoolChecked { queryId: uint64; pool: address; xMaster: address; isPublic: bool; echo: cell }

// 1.2 times the factory's worst-case check and answer (18,631 gas: a yes, which derives the pool's address).
const POOL_CHECK_GAS_MAX: int = 23000;

// What a check must carry: the factory's compute and the answer with a full echo.
fun pool_check_value(): coins {
    return calculateGasFee(BASECHAIN, POOL_CHECK_GAS_MAX) + calculateForwardFee(BASECHAIN, 32 + 64 + 267 + 267 + 1 + 1023, 2);
}

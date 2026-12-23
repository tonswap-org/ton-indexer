tolk 1.5.0

// Contract-wave pool bounds. Funding constants are qualified by SwapBudget before release.
const MAX_SWAP_BINS = 7;
// Bins beyond the active one that pool_depth reads on each side: the whole 500 bps band at the public
// spacing (20 bins of 0.25% below the price, 19 above), a lower bound on finer ones.
const POOL_DEPTH_BINS = 20;
const MAX_LIQ_ADD_BINS = 1;
const MAX_LIQ_REMOVE_BINS = 2;
const MAX_BINS = 8192;
const MAX_POSITIONS = 12288;
const MAX_CAMPAIGNS = 32;
const POOL_PUBLIC_BIN_SPACING = 2500;
const POOL_PUBLIC_FEE_PIPS = 3000;
const POOL_PUBLIC_WALLET_GAS_X = 30000;
const POOL_PUBLIC_WALLET_GRAM_X = 0;
const STEP_GAS_MAX = 30000;
const SWAP_PREWALK_GAS_MAX = 58000;
// Every handler that records an observation walks the book for health (pool_depth_healthy), at most
// 2 * POOL_DEPTH_BINS dictionary steps. The walk added at most 34,208 gas to a measured handler (the
// seven-bin swap) and 27,860 to a one-bin swap; each budget below grows by this.
const POOL_HEALTH_GAS_MAX = 36000;
const APPLY_TAIL_GAS_MAX = 80000 + POOL_HEALTH_GAS_MAX;
// 1.2 times the worst seven-bin swap with a full health walk (261,728), with room for the costliest keys.
const SWAP_GAS_MAX = 316000;
const SWAP_FLOOR_GAS = 70000;
const POOL_REFUND_TAIL_GAS = 350000;
const POOL_REFUND_SEND_TAIL_GAS = 45000;
// Committing a refused credit as a debt whose opening carries no value: the event, the debt and the save.
const POOL_DEFER_TAIL_GAS = 20000;
const ADD_GAS_MAX = 300000 + POOL_HEALTH_GAS_MAX;
const ADD_TAIL_GAS_MAX = 85000 + POOL_HEALTH_GAS_MAX;
const REMOVE_GAS_MAX = 300000 + POOL_HEALTH_GAS_MAX;
const FARM_GAS_MAX = 190000;
const POOL_ADMIN_GAS_MAX = 80000 + POOL_HEALTH_GAS_MAX;
const FACTORY_CREATE_GAS = 38000;
const FACTORY_RELAY_GAS = 10000;
// The release factory authenticates a full PoolId and can send both PLS3 and PCN3.
const FACTORY_READY_GAS = 35000;
const POOL_INIT_GAS = 30000;
const POOL_DISCOVERY_REPLY_GAS = 35000;
const MIN_ADD_VALUE = 1000000000;
const SWEEP_MIN = 1000000000;
const FARM_CLAIM_WINDOW = 2592000;
const POOL_SWEEP_WIRED = true;

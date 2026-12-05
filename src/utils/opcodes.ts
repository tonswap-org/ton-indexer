export type OpcodeSets = {
  /** Forward payload operations of a jetton transfer or notification that make it a swap. */
  swap: Set<number>;
  /** Forward payload operations of a jetton transfer or notification that make it a liquidity deposit. */
  lpDeposit: Set<number>;
  /** Plain message operations that make a transaction a liquidity withdrawal. */
  lpWithdraw: Set<number>;
  jettonTransfer: Set<number>;
  jettonNotify: Set<number>;
};

/** Wire operations of the candidate contracts: the TEP-74 transfer and notification that the vendor jetton
 * v2.1 wallet and the T3 wallet exchange (contracts/vendor/jetton-v2.1/messages.tolk,
 * contracts/shared/jetton/tep74_codec.tolk), the spot swap request a pool takes as a forward payload
 * (contracts/shared/dex/swap_payload.tolk) and the DLMM liquidity requests (contracts/dlmm/pool_state_init.tolk).
 * A pool takes swaps and deposits only from a jetton notification; a withdrawal is a plain message to it.
 * Classification is part of this decoder's code; release configuration cannot add meanings to opcodes. */
export const OPCODES = Object.freeze({
  SWAP: 0x53575033,
  LIQ_ADD: 0x4c514133,
  LIQ_SEED_ADD: 0x4c515341,
  LIQ_REMOVE: 0x4c515233,
  JETTON_TRANSFER: 0x0f8a7ea5,
  JETTON_TRANSFER_NOTIFICATION: 0x7362d09c,
});

export const loadOpcodes = (): OpcodeSets => ({
  swap: new Set([OPCODES.SWAP]),
  lpDeposit: new Set([OPCODES.LIQ_ADD, OPCODES.LIQ_SEED_ADD]),
  lpWithdraw: new Set([OPCODES.LIQ_REMOVE]),
  jettonTransfer: new Set([OPCODES.JETTON_TRANSFER]),
  jettonNotify: new Set([OPCODES.JETTON_TRANSFER_NOTIFICATION]),
});

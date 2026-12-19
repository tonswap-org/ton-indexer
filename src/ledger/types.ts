import type { Network, TxAction, TxKind } from "../models";

export type LedgerAsset = {
  kind:
    | "native"
    | "jetton"
    | "lp_position"
    | "option_position"
    | "unknown";
  id: string;
  master?: string;
  wallet?: string;
  owner?: string;
  controller?: string;
  custody?: "t3_receiver";
  symbol?: string;
  decimals?: number;
  pool?: string;
  binId?: number;
  factory?: string;
  seriesId?: string;
  positionId?: string;
};

export type LedgerEvidenceRef = {
  account: string;
  lt: string;
  hash: string;
  utime: number;
};
export type LedgerRelatedAccount = {
  account: string;
  headLt?: string | null;
  headHash?: string | null;
  atBoundary?: boolean;
  generation: string | null;
  historyComplete: boolean;
  role:
    | "owner"
    | "owned_jetton_wallet"
    | "controlled_contract"
    | "counterparty"
    | "pool";
};

export type LedgerMovement = {
  id: string;
  direction: "in" | "out" | "fee";
  purpose?:
    | "option_premium"
    | "option_collateral"
    | "option_payout"
    | "option_refund"
    | "option_right_retired"
    | "t3_collateral"
    | "t3_mint"
    | "t3_burn"
    | "t3_payout"
    | "t3_refund"
    | "perps_collateral"
    | "perps_payout"
    | "perps_counterparty_profit"
    | "launchpad_refund"
    | "launchpad_participation";
  asset: LedgerAsset;
  amountRaw: string;
  source?: string;
  destination?: string;
  evidence: {
    getter?: {
      account: string;
      method: "redemption_identity" | "vault_payout_identity" | "refund_queue_item" | "vault_payout_state";
      args: string[];
      result: string[];
      observedAt: string;
    };
    messageIndex?: number;
    opcode?: number;
    bodyHash?: string;
    requestBodyHash?: string;
    queryId?: string;
    transactions?: LedgerEvidenceRef[];
    stateBeforeHash?: string;
    stateAfterHash?: string;
    beforeSeqno?: number;
    afterSeqno?: number;
  } & ({
    /** Terminal result of exactly this physical transaction, not the event anchor. */
    kind: "native_message" | "transaction_fee" | "message_forward_fee";
    transactionStatus: "success" | "failed";
    transactions: [LedgerEvidenceRef];
  } | {
    transactionStatus?: never;
    kind:
      | "jetton_notification"
      | "jetton_internal_transfer"
      | "jetton_transfer"
      | "lp_position_delta"
      | "option_position_delta"
      | "t3_mint"
      | "t3_burn"
      | "t3_payout"
      | "t3_refund";
  });
};

/** Every stable code a ledger `issues` field can carry: LedgerEvent.issues, the
 * owner and perps-range coverage issues (including the stored failure code of an
 * owner sync, an unpublished owner cycle or a perps range collection) and current
 * Launchpad economics issues. Published as the OpenAPI enum of those fields;
 * openapi-test.ts checks that it equals the codes the ledger source emits. Market
 * pages publish their own market_* and metadata_* codes. */
export const LEDGER_ISSUE_CODES = [
  "account_behind",
  "account_missing",
  "binding_unresolved",
  "boundary_behind",
  "configured_wallet_discovery_unresolved",
  "dlmm_cash_debit_message_unresolved",
  "dlmm_current_discovery_unavailable",
  "dlmm_current_evidence_incomplete",
  "dlmm_current_order_discovery_unavailable",
  "dlmm_physical_payout_pending",
  "head_conflict",
  "head_unavailable",
  "history_chain_unverified",
  "history_cursor_stalled",
  "history_incomplete",
  "history_not_indexed",
  "history_predecessor_unavailable",
  "history_source_unavailable",
  "invalid_native_amount",
  "jetton_counterparty_identity_unresolved",
  "jetton_debit_request_unverified",
  "jetton_decimals_unresolved",
  "jetton_identity_unresolved",
  "jetton_message_invalid",
  "jetton_settlement_unconfirmed",
  "launchpad_current_discovery_unavailable",
  "launchpad_current_evidence_incomplete",
  "launchpad_lp_share_boundary_required",
  "launchpad_physical_payout_pending",
  "ledger_storage_unavailable",
  "message_body_invalid",
  "message_body_missing",
  "mint_purpose_unresolved",
  "multiple_protocol_operations_grouped",
  "option_current_discovery_unavailable",
  "option_current_evidence_incomplete",
  "option_current_wallet_identity_unresolved",
  "option_identity_or_cash_settlement_unverified",
  "option_physical_payout_pending",
  "outgoing_forward_fee_invalid",
  "outgoing_forward_fee_unavailable",
  "owner_cycle_unavailable",
  "owner_history_unavailable",
  "owner_projection_metadata_invalid",
  "owner_projection_pending",
  "page_allowance",
  "perps_current_discovery_unavailable",
  "perps_current_evidence_incomplete",
  "perps_current_release_binding_unconfigured",
  "perps_physical_payout_pending",
  "perps_position_settlement_unverified",
  "perps_range_account_identity_conflict",
  "perps_range_binding_unconfigured",
  "perps_range_capacity_exceeded",
  "perps_range_chain_unverified",
  "perps_range_cursor_stalled",
  "perps_range_expired",
  "perps_range_head_not_ready",
  "perps_range_head_unavailable",
  "perps_range_original_state_unavailable",
  "perps_range_pending",
  "perps_range_predecessor_unavailable",
  "perps_range_time_unverified",
  "perps_range_wallet_identity_unverified",
  "publication_checkpoint_invalid",
  "related_account_coverage_unverified",
  "related_account_history_incomplete",
  "related_account_limit_reached",
  "related_account_refresh_pending",
  "settlement_not_decoded",
  "source_unavailable",
  "t3_cancel_history_incomplete",
  "t3_hub_identity_or_reserve_unresolved",
  "t3_identity_or_settlement_unverified",
  "t3_physical_settlement_incomplete",
  "t3_transfer_history_incomplete",
  "transaction_fee_unavailable",
  "transaction_not_decoded",
  "watch_capacity_reached",
] as const;

/** Why a current DLMM operation is published incomplete, in order of
 * precedence: a cash debit that cannot be tied to exactly one outgoing message
 * of its original wallet transaction (that debit is not published as DLMM cash;
 * its amount stays in settlement.currentDlmm.cash); a payout still pending
 * (pendingOutT3Raw or pendingOutXRaw is not zero); any other missing original
 * or related evidence. */
export type CurrentDlmmIssue =
  | "dlmm_cash_debit_message_unresolved"
  | "dlmm_physical_payout_pending"
  | "dlmm_current_evidence_incomplete";

/** Account-level chain evidence. Actions are decoding hints, never a tax classification or proof of order settlement. */
export type LedgerEvent = {
  id: string;
  network: Network;
  account: string;
  lt: string;
  hash: string;
  txId: string;
  utime: number;
  status: "success" | "failed" | "pending";
  kind:
    | TxKind
    | "option_operation"
    | "t3_mint"
    | "t3_redeem"
    | "perps_operation"
    | "dlmm_operation"
    | "launchpad_operation";
  totalFeesRaw: string | null;
  movements: LedgerMovement[];
  actions: TxAction[];
  /** Stable codes for what is missing or unverified. An incomplete current
   * DLMM operation names one CurrentDlmmIssue. */
  issues: string[];
  /** Authenticated partial lifecycle facts; never proof of target execution or physical cash. */
  protocolObservations?: import("./currentProtocolEvents").CurrentProtocolObservation[];
  settlement?: {
    status: "confirmed" | "incomplete";
    protocol: "dlmm" | "jetton" | "options" | "t3" | "perps" | "launchpad";
    operation:
      | "swap"
      | "lp_deposit"
      | "lp_withdraw"
      | "transfer"
      | "option_operation"
      | "t3_mint"
      | "t3_redeem"
      | "perps_operation"
      | "dlmm_operation"
      | "launchpad_operation";
    currentPerps?: import("./currentPerps").CurrentPerpsEconomics;
    currentDlmm?: import("./currentDlmmEconomics").CurrentDlmmEconomics;
    currentLaunchpad?: import("./currentLaunchpad").CurrentLaunchpadEconomics;
    currentOptions?: import("./currentOptions").CurrentOptionsEconomics;
    t3?: {
      hub: string;
      root: string;
      owner: string;
      recipient: string;
      queryId: string;
      amountRaw: string | null;
      mintedRaw?: string;
      stage: "minted" | "redeemed" | "refunded" | "swapped" | "cancelled" | "claimable" | "unresolved";
      reserveRoots: string[];
      basketRaw: string[];
      deliveredRaw: string[];
      feeBreakdown: "verified" | "unavailable";
      feeAmountsRaw?: string[];
      feeEvidence?: LedgerMovement["evidence"];
      /** The hub's identity of the operation: a deposit's slot (0..2) and vault transaction, or slot 3 and the
       * hub's burn transaction of a redemption; and the owner's original request. */
      identity?: { slot: number; key: string;
        request: { sourceWallet: string | null; bodyHash: string | null; owner: string; queryId: string; amountRaw: string; intentHash: string | null } };
      /** A burn the owner cancelled: its T3WalletRecord restored the amount to the wallet. */
      walletRecovery?: { wallet: string; record: string; id: string; originLt: string; status: 'cancelled'; restoredRaw: string; requestBodyHash: string | null; recoveryBodyHash: string };
      localNetworkFees: {
        transaction: LedgerEvidenceRef;
        amountRaw: string | null;
        includedInOwnerFeeMovements: boolean;
      }[];
    };
    pool?: string;
    factory?: string;
    seriesId?: string;
    positionId?: string;
    queryId?: string;
    evidence: LedgerEvidenceRef[];
  };
};

export type LedgerProjectionScope = {
  kind: "owner";
  owner: string;
  /** Exact canonical physical-account set included by this projection, including quiet custody. */
  physicalAccounts: string[];
};

export type LedgerProjection = {
  events: LedgerEvent[];
  projectionScope: LedgerProjectionScope;
};

export type LedgerRangeCoverage = {
  scope: "perps";
  fromUtime: number;
  toUtime: number;
  complete: boolean;
  status: "pending" | "running" | "complete" | "failed";
  retryAfter: string | null;
};
export type LedgerCoverage = {
  boundary?: { seqno: number; utime: number } | null;
  refreshPending?: string[];
  range?: LedgerRangeCoverage;
  projectionScope: LedgerProjectionScope | null;
  generation: string | null;
  publishedAt: string | null;
  headObservedAt: string | null;
  checkedAt: string | null;
  snapshotComplete: boolean;
  historyComplete: boolean;
  decodingComplete: boolean;
  syncing: boolean;
  oldestUtime: number | null;
  newestUtime: number | null;
  syncedAt: string | null;
  issues: string[];
  relatedAccounts?: LedgerRelatedAccount[];
  discoveryScope?: "configured_roots_and_observed_wallets";
};

export type LedgerPage = {
  network: Network;
  account: string;
  events: LedgerEvent[];
  nextCursor: string | null;
  coverage: LedgerCoverage;
};

export type LedgerQuery = {
  /** Internal immutable generation selection; never accepted from public query parameters. */
  generation?: string;
  scope?: "perps";
  fromUtime?: number;
  toUtime?: number;
  limit?: number;
  cursor?: string;
};

/** Publication discovery is separate from chain execution and notification eligibility. */
export type LedgerDiscoveryQuery = { since: string; afterRevision?: string; cursor?: string; limit?: number };
export type LedgerDiscoveryPage = {
  network: Network;
  account: string;
  since: string;
  throughRevision: string;
  revisions: Array<{ revision: string; generation: string; discoveredAt: string; evidenceUtime: number; event: LedgerEvent }>;
  nextCursor: string | null;
  coverage: LedgerCoverage;
};

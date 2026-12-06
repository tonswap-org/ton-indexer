import type { Network, TxAction, TxKind } from "../models";

export type LedgerAsset = {
  kind:
    | "native"
    | "jetton"
    | "lp_position"
    | "option_position"
    | "perps_balance"
    | "unknown";
  id: string;
  master?: string;
  wallet?: string;
  owner?: string;
  controller?: string;
  engine?: string;
  balanceType?: "collateral" | "funding" | "payout";
  custody?: "t3_receiver";
  symbol?: string;
  decimals?: number;
  pool?: string;
  binId?: number;
  factory?: string;
  series?: string;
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
    | "protocol_fee"
    | "option_excess"
    | "option_payout"
    | "option_refund"
    | "option_right_retired"
    | "t3_collateral"
    | "t3_mint"
    | "t3_burn"
    | "t3_payout"
    | "t3_refund"
    | "perps_collateral"
    | "perps_funding"
    | "perps_payout"
    | "perps_counterparty_profit"
    | "launchpad_refund"
    | "launchpad_participation";
  asset: LedgerAsset;
  amountRaw: string;
  source?: string;
  destination?: string;
  evidence: {
    optionPosition?: {
      factory: string;
      factoryCodeHash: string;
      seriesId: string;
      positionId: string;
      owner: string;
      sourceWallet: string;
      notionalRaw: string;
      premiumRaw: string;
      collateralRaw: string;
      seriesWireId: string;
      custodyWireId: string;
      protocolFeeRaw: string;
      excessRaw: string;
      beforeBuyStateRaw: string;
      buyStateRaw: string;
    };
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
      | "option_activation"
      | "option_position_delta"
      | "option_payout"
      | "option_refund"
      | "t3_mint"
      | "t3_burn"
      | "t3_payout"
      | "t3_refund"
      | "perps_account_delta"
      | "perps_payout";
  });
};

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
    | "option_buy"
    | "option_exercise"
    | "option_refund"
    | "t3_mint"
    | "t3_redeem"
    | "perps_operation"
    | "dlmm_operation"
    | "launchpad_operation"
    | "launchpad_refund"
    | "launchpad_participation";
  totalFeesRaw: string | null;
  movements: LedgerMovement[];
  actions: TxAction[];
  issues: string[];
  launchpadRequests?: import("./launchpadRequests").LaunchpadRequestIdentity[];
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
      | "option_buy"
      | "option_exercise"
      | "option_refund"
      | "t3_mint"
      | "t3_redeem"
      | "perps_operation"
      | "dlmm_operation"
      | "launchpad_operation"
      | "launchpad_refund"
      | "launchpad_participation";
    launchpad?: import("./launchpad").LaunchpadRefundMetadata;
    launchpadParticipation?: import("./launchpadContributions").LaunchpadParticipationMetadata;
    currentPerps?: import("./currentPerps").CurrentPerpsEconomics;
    currentDlmm?: import("./currentDlmmEconomics").CurrentDlmmEconomics;
    currentLaunchpad?: import("./currentLaunchpad").CurrentLaunchpadEconomics;
    currentOptions?: import("./currentOptions").CurrentOptionsEconomics;
    optionLifecycle?: import("./optionLifecycle").OptionLifecycleMetadata;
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
      receipt?: { slot: number; key: string; hash: string; recordBoc: string; root: string; phase: number | null; committed: true;
        request: { sourceWallet: string | null; bodyHash: string | null; owner: string; queryId: string; amountRaw: string; intentHash: string | null } };
      walletRecovery?: { wallet: string; id: string; attempt: string; originLt: string; recordHash: string; rootBefore: string; rootAfter: string; status: 'cancelled'; restoredRaw: string; requestBodyHash: string | null; recoveryBodyHash: string };
      localNetworkFees: {
        transaction: LedgerEvidenceRef;
        amountRaw: string | null;
        includedInOwnerFeeMovements: boolean;
      }[];
    };
    pool?: string;
    factory?: string;
    series?: string;
    seriesId?: string;
    positionId?: string;
    wireId?: string;
    positionHash?: string;
    notionalRaw?: string;
    referrer?: string | null;
    premiumRaw?: string;
    collateralRaw?: string;
    protocolFeeRaw?: string;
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

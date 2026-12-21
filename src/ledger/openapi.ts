import { LEDGER_ISSUE_CODES } from "./types";

const rawAmount = { type: "string", pattern: "^(0|[1-9][0-9]*)$" };
const nullableDate = { type: ["string", "null"], format: "date-time" };
const evidenceRef = {
  type: "object",
  required: ["account", "lt", "hash", "utime"],
  properties: {
    account: { type: "string" },
    lt: rawAmount,
    hash: { type: "string" },
    utime: { type: "integer" },
  },
};
const hash256 = { type: "string", pattern: "^[0-9a-f]{64}$" };
const nullableHash256 = { ...hash256, type: ["string", "null"] };
const signedAmount = { type: "string", pattern: "^(0|-?[1-9][0-9]*)$" };
const productAddress = { type: "string", maxLength: 100 };
const nullableAddress = { type: ["string", "null"], maxLength: 100 };
const nullableRaw = { type: ["string", "null"], pattern: "^(0|[1-9][0-9]*)$" };
const side = { type: "integer", enum: [0, 1] };
/** A stable ledger issue code; consumers map each to a sentence for people. */
const ledgerIssueCode = { type: "string", enum: [...LEDGER_ISSUE_CODES] };
const strict = (required: string[], properties: Record<string, unknown>, description?: string) =>
  ({ type: "object", additionalProperties: false, ...(description ? { description } : {}), required, properties });
/** Fields every current product economics record carries. */
const productCommon = {
  owner: productAddress, queryId: rawAmount, requestBodyHash: hash256,
  dispatch: strict(["lt", "hash"], { lt: rawAmount, hash: hash256 }),
  evidenceHashes: { type: "array", maxItems: 1000, items: hash256 },
  aggregateOwed: { type: "boolean" },
};
const productCommonRequired = ["owner", "queryId", "requestBodyHash", "dispatch", "evidenceHashes", "aggregateOwed"];
const cashLegProperties = {
  direction: { type: "string", enum: ["in", "out"] }, amountRaw: rawAmount, ownerTransaction: hash256,
  debitTransaction: hash256, creditTransaction: hash256, wallet: productAddress, otherOwner: productAddress,
};
const cashLegRequired = ["direction", "amountRaw", "ownerTransaction", "debitTransaction", "creditTransaction", "wallet", "otherOwner"];
const shareChange = { binId: { type: "integer", minimum: -200000, maximum: 200000 }, beforeRaw: rawAmount, afterRaw: rawAmount, deltaRaw: signedAmount };
const routeAmount = { ...rawAmount, maxLength: 120 };
const routeAddress = { ...productAddress, pattern: "^(0|-?[1-9][0-9]*):[0-9a-f]{64}$" };
const currentDlmmRouteHop = strict(
  ["pool", "side", "poolTransactionHash", "status", "reason", "amountInRaw", "amountOutRaw", "grossFeeT3Raw", "protocolFeeT3Raw"],
  { pool: routeAddress, side, poolTransactionHash: hash256, status: { type: "string", enum: ["executed", "refunded", "owed"] },
    reason: { type: "integer", minimum: 0, maximum: 255 }, amountInRaw: routeAmount, amountOutRaw: routeAmount, grossFeeT3Raw: routeAmount, protocolFeeT3Raw: routeAmount },
  "One pool of a route, as that pool's SWE3 log and committed reserves record it. side 1 pays the pool's X token, side 0 pays T3.");
const currentDlmmEconomics = strict(
  [...productCommonRequired, "kind", "outcome", "pool", "t3Root", "side", "paidInRaw", "paidOutT3Raw", "paidOutXRaw", "pendingOutT3Raw", "pendingOutXRaw",
    "grossFeeT3Raw", "protocolFeeT3Raw", "lpFeeT3Raw", "farmId", "shares", "cash"],
  { ...productCommon,
    kind: { type: "string", enum: ["add", "farm-create", "farm-action", "remove", "swap", "order"] },
    outcome: { type: "string", enum: ["unresolved", "accepted", "delivered", "refunded"],
      description: "delivered: the swap output (or a withdrawal payout) reached the owner; refunded: the input came back, or a route stopped at its second pool and the owner holds T3; accepted: a deposit, farm or order operation was accepted; unresolved: evidence is missing or pending and must never be shown as success." },
    pool: productAddress,
    t3Root: { ...productAddress, description: "The pool's T3 root, from the release binding that buckets the credits: the owner credits (cash legs with direction in) whose root equals t3Root sum to paidOutT3Raw, all other credits to paidOutXRaw. Every route hop trades against the same T3." },
    side, paidInRaw: rawAmount, paidOutT3Raw: rawAmount, paidOutXRaw: rawAmount,
    pendingOutT3Raw: rawAmount, pendingOutXRaw: rawAmount, grossFeeT3Raw: rawAmount, protocolFeeT3Raw: rawAmount, lpFeeT3Raw: rawAmount,
    farmId: nullableRaw,
    shares: { type: "array", maxItems: 1000, items: strict(["binId", "beforeRaw", "afterRaw", "deltaRaw"], shareChange) },
    cash: { type: "array", maxItems: 1000, items: strict([...cashLegRequired, "root", "originTransaction"],
      { ...cashLegProperties, root: productAddress, originTransaction: hash256 }) },
    order: strict(["address", "nonce", "fundedInRaw", "consumedInRaw", "receivedOutRaw", "refundedInRaw", "executedSlices", "closeReason"],
      { address: productAddress, nonce: rawAmount, fundedInRaw: rawAmount, consumedInRaw: rawAmount, receivedOutRaw: rawAmount,
        refundedInRaw: rawAmount, executedSlices: { type: "integer", minimum: 0 }, closeReason: { type: "integer", minimum: 0 } }),
    route: { ...strict(["coordinator", "pool2", "outputRoot", "minIntermediateRaw", "minOutRaw", "stage", "hops"],
      { coordinator: routeAddress, pool2: routeAddress, outputRoot: routeAddress, minIntermediateRaw: routeAmount, minOutRaw: routeAmount,
        stage: { type: "string", enum: ["pending", "delivered", "first-refunded", "second-refunded", "coordinator-refunded"],
          description: "delivered: the second pool paid outputRoot to the owner; first-refunded: the first pool returned the input; second-refunded: the first hop executed and the second pool returned its T3 to the owner (outcome refunded); coordinator-refunded: the first hop executed and the SwapCoordinator refused the second hop and returned the T3 to the owner itself, the second pool never ran (outcome refunded, see coordinatorRefusal); pending: a step is not yet proved." },
        hops: { type: "array", maxItems: 2, items: currentDlmmRouteHop },
        coordinatorRefusal: strict(["reason", "plain", "amountRaw", "coordinatorTransactionHash"],
          { reason: { type: "integer", enum: [1, 4, 5, 6, 11], description: "The coordinator's RTE3 reason: 1 the route continuation or its second swap request did not parse, 4 deadline passed, 5 an address check failed, 6 the forwarded value could not pay the second hop, 11 the second swap request exceeded the size limit." },
            plain: { type: "boolean", description: "true: REFUND_PLAIN, the refund carried no SwapResult receipt and no forward value." },
            amountRaw: routeAmount, coordinatorTransactionHash: hash256 },
          "Present only with stage coordinator-refunded.") },
      "Present on a swap sent through the release SwapCoordinator: the first pool swaps into T3, the coordinator forwards it, the second pool swaps T3 into outputRoot."),
      if: { properties: { stage: { const: "coordinator-refunded" } } },
      then: { required: ["coordinatorRefusal"] },
      else: { not: { required: ["coordinatorRefusal"] } },
    } },
  "Current DLMM economics from the owner's original dispatch, each pool's notification, SWE3 log and committed reserves, and the physical wallet credits. Cash entries annotate the same LedgerMovement values and must never be added to them. Missing evidence remains unresolved.");
const perpsPosition = { type: ["object", "null"], additionalProperties: false,
  required: ["generation", "leverageBps", "sizeRaw", "marginRaw", "entryNotionalRaw", "lastFundingIndexRaw", "reservedRaw", "pendingFundingRaw", "collectedLossRaw", "remainingEntitlementRaw"],
  properties: { generation: rawAmount, leverageBps: { type: "integer", enum: [10000, 20000, 30000, 50000, 100000] }, sizeRaw: signedAmount, marginRaw: rawAmount, entryNotionalRaw: rawAmount, lastFundingIndexRaw: signedAmount,
    reservedRaw: rawAmount, pendingFundingRaw: rawAmount, collectedLossRaw: rawAmount, remainingEntitlementRaw: rawAmount } };
const currentPerpsEconomics = strict(
  [...productCommonRequired, "kind", "outcome", "engine", "riskVault", "marketId", "generation", "positionBefore", "positionAfter", "depositRaw", "feeRaw", "fundFeeRaw", "orderRefundRaw", "fill",
    "fundingAccruedRaw", "fundingCollectedRaw", "fundingCancelledRaw", "unpaidLossRaw", "realizedLossRaw", "fillPriceRaw", "entryNotionalDeltaRaw",
    "lpPayoutRaw", "localPayoutRaw", "paidInRaw", "paidOutRaw", "pendingOutRaw", "cash"],
  { ...productCommon,
    kind: { type: "string", enum: ["open", "increase", "close", "addMargin", "removeMargin", "funding"] },
    outcome: { type: "string", enum: ["unresolved", "accepted", "confirmed", "refunded", "rejected"] },
    engine: productAddress, riskVault: productAddress, marketId: { type: "integer", minimum: 1, maximum: 4294967294 }, generation: nullableRaw,
    positionBefore: perpsPosition, positionAfter: perpsPosition, depositRaw: rawAmount, feeRaw: rawAmount, fundFeeRaw: rawAmount, orderRefundRaw: nullableRaw,
    fill: { type: ["object", "null"], additionalProperties: false, required: ["fillAt", "servedAt", "priceRaw", "retried"],
      properties: { fillAt: { type: "integer", minimum: 1 }, servedAt: rawAmount, priceRaw: rawAmount, retried: { type: "boolean" } } }, fundingAccruedRaw: signedAmount,
    fundingCollectedRaw: rawAmount, fundingCancelledRaw: rawAmount, unpaidLossRaw: rawAmount, realizedLossRaw: rawAmount, fillPriceRaw: rawAmount,
    entryNotionalDeltaRaw: signedAmount, lpPayoutRaw: rawAmount, localPayoutRaw: rawAmount, paidInRaw: rawAmount, paidOutRaw: rawAmount, pendingOutRaw: rawAmount,
    cash: { type: "array", maxItems: 1000, items: strict([...cashLegRequired, "aggregateOwed"], { ...cashLegProperties, aggregateOwed: { type: "boolean" } }) },
    issue: { type: "string", maxLength: 2048 } },
  "Current native Perps economics from the owner's original dispatch, the engine and RiskVault boundaries and the physical T3 payments. Position fields are the engine's committed state before and after, at one ladder level. orderRefundRaw is, for a refused open or increase, the order's own deposit less its charge: it is less than localPayoutRaw only when a liquidation overtook the order and closed the position, which pays the refund and the position's remainder as one transfer; null otherwise. feeRaw is the trading fee, or what a refused order's refund is short of its deposit by; fundFeeRaw is the insurance fund's part of it. fill is the historical pool evidence an open or increase was filled on. Cash entries annotate the same LedgerMovement values and must never be added to them.");
const tokenAmounts = { type: "object", maxProperties: 32, additionalProperties: rawAmount, description: "Atomic amounts keyed by token root." };
const currentLaunchpadEconomics = strict(
  [...productCommonRequired, "kind", "outcome", "factory", "child", "creator", "nonce", "model", "role", "projectRoot", "contributionRaw",
    "allocationAcquiredRaw", "allocationRetiredRaw", "contributionRetiredRaw", "inventorySuppliedRaw", "feeAllocatedRaw", "lpFundingAllocatedRaw",
    "creatorProceedsAllocatedRaw", "recoveredAccountingRaw", "owedRetiredRaw", "recoveryBeneficiary", "owedCreditedRaw", "owedCredits", "lpShares", "paidIn", "paidOut", "pendingOut", "cash", "issues"],
  { ...productCommon,
    kind: { type: "string", enum: ["vest-supply", "contribute", "supply", "claim", "finalize", "cancel", "lp-seed", "lp-seed-automatic", "lp-release", "vest-claim", "vest-return", "vest-sync", "holder-claim"] },
    outcome: { type: "string", enum: ["unresolved", "accepted", "delivered", "refunded", "owed", "superseded", "bounced"] },
    factory: productAddress, child: productAddress, creator: nullableAddress, nonce: nullableRaw,
    model: { type: ["integer", "null"], minimum: 0, maximum: 2 }, role: { type: ["integer", "null"], minimum: 0, maximum: 2 },
    projectRoot: nullableAddress, contributionRaw: rawAmount, allocationAcquiredRaw: rawAmount, allocationRetiredRaw: rawAmount,
    contributionRetiredRaw: rawAmount, inventorySuppliedRaw: rawAmount, feeAllocatedRaw: rawAmount, lpFundingAllocatedRaw: rawAmount,
    creatorProceedsAllocatedRaw: rawAmount, recoveredAccountingRaw: rawAmount, owedRetiredRaw: rawAmount, recoveryBeneficiary: nullableAddress,
    owedCreditedRaw: { ...rawAmount, description: "Atomic T3 from this purchase credited to the buyer as an owed claim, including unused change." },
    owedCredits: { type: "array", maxItems: 1000, items: strict(["holder", "root", "beneficiary", "amountRaw", "creditTransaction"],
      { holder: productAddress, root: productAddress, beneficiary: productAddress, amountRaw: rawAmount, creditTransaction: hash256 }) },
    lpShares: { type: "array", maxItems: 1000, items: strict(["owner", "pool", "binId", "beforeRaw", "afterRaw", "deltaRaw"], { owner: productAddress, pool: productAddress, ...shareChange }) },
    lpSeed: strict(["beneficiary", "unlockAt", "side", "amountRaw", "reserveBeforeRaw", "reserveAfterDispatchRaw"],
      { beneficiary: productAddress, unlockAt: { type: "integer", minimum: 0 }, side, amountRaw: rawAmount, reserveBeforeRaw: rawAmount, reserveAfterDispatchRaw: rawAmount },
      "Present on a proved automatic LP seed: the side and amount the sale's automation sent to the pool, and its fund before and after."),
    paidIn: tokenAmounts, paidOut: tokenAmounts, pendingOut: tokenAmounts,
    cash: { type: "array", maxItems: 1000, items: strict(["root", "from", "to", "amountRaw", "debitTransaction", "creditTransaction", "sourceWallet", "targetWallet"],
      { root: productAddress, from: productAddress, to: productAddress, amountRaw: rawAmount, debitTransaction: hash256, creditTransaction: hash256,
        sourceWallet: productAddress, targetWallet: productAddress }) },
    issues: { type: "array", maxItems: 100, items: ledgerIssueCode } },
  "Current native Launchpad economics from the owner's original dispatch, the factory and sale child boundaries and the physical token payments. Accounting fields and cash are independent facts; cash entries annotate the same LedgerMovement values and must never be added to them.");
const t3RecoveryWallet = {
  type: "object",
  required: ["balanceRaw", "owner", "root", "journal", "dataHash"],
  properties: {
    balanceRaw: rawAmount,
    owner: { type: "string" },
    root: { type: "string" },
    dataHash: hash256,
    journal: {
      type: "object",
      required: ["status", "queryId", "amountRaw", "requestHash", "response"],
      properties: {
        status: { type: "integer", minimum: 0, maximum: 5 },
        queryId: rawAmount,
        amountRaw: rawAmount,
        requestHash: hash256,
        response: { type: ["string", "null"] },
      },
    },
  },
};
const t3RecoveryRoot = {
  type: "object",
  required: [
    "enabled",
    "withdrawalsOnly",
    "totalSupplyRaw",
    "emitter",
    "walletCodeHash",
    "receiptHash",
    "pendingHash",
    "negativeHash",
    "acceptedHash",
    "wireWalletHash",
    "wireQueryId",
    "wireIntentHash",
    "wireAmountRaw",
    "dataHash",
  ],
  properties: {
    enabled: { type: "integer", enum: [0, 1] },
    withdrawalsOnly: { type: "integer", enum: [0, 1] },
    totalSupplyRaw: rawAmount,
    emitter: { type: ["string", "null"] },
    walletCodeHash: hash256,
    receiptHash: nullableHash256,
    pendingHash: nullableHash256,
    negativeHash: nullableHash256,
    acceptedHash: nullableHash256,
    wireWalletHash: nullableHash256,
    wireQueryId: { ...rawAmount, type: ["string", "null"] },
    wireIntentHash: nullableHash256,
    wireAmountRaw: { ...rawAmount, type: ["string", "null"] },
    dataHash: hash256,
  },
};
const t3RecoveryHub = {
  type: "object",
  required: ["root", "enabled", "proof", "dataHash"],
  properties: {
    root: { type: "string" },
    enabled: { type: "integer", enum: [0, 1] },
    dataHash: hash256,
    proof: {
      type: ["object", "null"],
      required: [
        "queryId",
        "wireId",
        "owner",
        "recipient",
        "amountRaw",
        "slippage",
        "mode",
        "outputToken",
        "payoutId",
        "consumed",
        "referrer",
      ],
      properties: {
        queryId: rawAmount,
        wireId: rawAmount,
        owner: { type: "string" },
        recipient: { type: "string" },
        amountRaw: rawAmount,
        slippage: { type: "integer" },
        mode: { type: "integer" },
        outputToken: { type: "integer" },
        payoutId: rawAmount,
        consumed: { type: "integer", enum: [0, 1] },
        referrer: { type: ["string", "null"] },
      },
    },
  },
};
const t3RecoveryBoundary = (state: object) => ({
  type: "object",
  required: ["before", "after", "evidence"],
  properties: {
    before: state,
    after: state,
    evidence: {
      type: "object",
      required: [
        "kind",
        "stateBeforeHash",
        "stateAfterHash",
        "beforeSeqno",
        "afterSeqno",
        "transactions",
      ],
      properties: {
        kind: { type: "string", enum: ["t3_burn"] },
        stateBeforeHash: hash256,
        stateAfterHash: hash256,
        beforeSeqno: { type: "integer" },
        afterSeqno: { type: "integer" },
        transactions: { type: "array", items: evidenceRef },
      },
    },
  },
});
export const ledgerSchemas = {
  LedgerReadiness: {
    type: 'object', additionalProperties: false,
    required: ['schema', 'ecosystem', 'network', 'chainId', 'serviceId', 'publicBaseUrl', 'release', 'build', 'database', 'checkedAt'],
    properties: {
      schema: { const: 'tonswap-native-ledger-readiness-v1' }, ecosystem: { const: 'ton' },
      network: { enum: ['testnet', 'mainnet'] }, chainId: { enum: ['ton:testnet', 'ton:mainnet'] },
      serviceId: { type: 'string' }, publicBaseUrl: { type: 'string', format: 'uri' },
      release: { type: 'object', additionalProperties: false, required: ['releaseId', 'manifestHash'],
        properties: { releaseId: { type: 'string' }, manifestHash: hash256 } },
      build: { type: 'object', additionalProperties: false, required: ['sha256', 'sqlSha256'],
        properties: { sha256: hash256, sqlSha256: hash256 } },
      database: { type: 'object', additionalProperties: false, required: ['schema', 'manifestHash'],
        properties: { schema: { type: 'string', pattern: '^tonswap_[0-9a-f]{55}$' }, manifestHash: hash256 } },
      checkedAt: { type: 'string', format: 'date-time' },
    },
  },
  LedgerAsset: {
    type: "object",
    required: ["kind", "id"],
    properties: {
      kind: {
        type: "string",
        enum: [
          "native",
          "jetton",
          "lp_position",
          "option_position",
          "unknown",
        ],
      },
      id: { type: "string" },
      master: { type: "string" },
      wallet: { type: "string" },
      owner: { type: "string" },
      controller: { type: "string" },
      custody: { type: "string", enum: ["t3_receiver"] },
      symbol: { type: "string" },
      decimals: { type: "integer", minimum: 0, maximum: 255 },
      pool: { type: "string" },
      binId: { type: "integer" },
      factory: { type: "string" },
      seriesId: rawAmount,
      positionId: rawAmount,
    },
  },
  LedgerMovement: {
    type: "object",
    required: ["id", "direction", "asset", "amountRaw", "evidence"],
    properties: {
      id: { type: "string" },
      direction: { type: "string", enum: ["in", "out", "fee"] },
      purpose: {
        type: "string",
        enum: [
          "option_premium",
          "option_collateral",
          "option_payout",
          "option_refund",
          "option_right_retired",
          "t3_collateral",
          "t3_mint",
          "t3_burn",
          "t3_payout",
          "t3_refund",
          "perps_collateral",
          "perps_payout",
          "perps_counterparty_profit",
          "launchpad_refund",
          "launchpad_participation",
        ],
      },
      asset: { $ref: "#/components/schemas/LedgerAsset" },
      amountRaw: rawAmount,
      source: { type: "string" },
      destination: { type: "string" },
      evidence: {
        type: "object",
        required: ["kind"],
        allOf: [{
          if: { properties: { kind: { enum: ["native_message", "transaction_fee", "message_forward_fee"] } }, required: ["kind"] },
          then: { required: ["transactionStatus", "transactions"], properties: { transactions: { minItems: 1, maxItems: 1 } } },
          else: { not: { required: ["transactionStatus"] } },
        }],
        properties: {
          transactionStatus: { type: "string", enum: ["success", "failed"], description: "Terminal outcome of the movement's single original physical transaction. Independent of the enclosing grouped event status." },
          kind: {
            type: "string",
            enum: [
              "native_message",
              "transaction_fee",
              "message_forward_fee",
              "jetton_notification",
              "jetton_internal_transfer",
              "jetton_transfer",
              "lp_position_delta",
              "option_position_delta",
              "t3_mint",
              "t3_burn",
              "t3_payout",
              "t3_refund",
            ],
          },
          messageIndex: { type: "integer", minimum: -1, description: "Message that carries the movement, counted among the outgoing messages of the transaction that sent it; -1 is the transaction's own incoming message. A token debit, including every T3 transfer and burn, names the debiting wallet transaction's outgoing message that carries the transfer or burn. A token credit that knows the sending transfer repeats the sender's index; an unmatched token receipt is -1; other credits omit it, since a receiving wallet transaction has one incoming message. A native movement names its own message." },
          opcode: { type: "integer" },
          bodyHash: { type: "string" },
          requestBodyHash: { type: "string", pattern: "^[0-9a-f]{64}$" },
          queryId: { type: "string", pattern: "^(0|[1-9][0-9]*)$" },
          transactions: { type: "array", uniqueItems: true, items: evidenceRef, description: "Original physical transactions behind the movement, each named once. A token credit names exactly one transaction at the credited wallet, the one that received it; a T3 transfer credit also names the sender's original and retry transactions at the sending wallet. A T3 send to oneself leaves and reaches the same wallet in two transactions: the debit names the dispatching one and the credit only the receiving one." },
          stateBeforeHash: { type: "string" },
          stateAfterHash: { type: "string" },
          beforeSeqno: { type: "integer" },
          afterSeqno: { type: "integer" },
        },
      },
    },
  },
  LedgerEvent: {
    type: "object",
    required: [
      "id",
      "network",
      "account",
      "lt",
      "hash",
      "txId",
      "utime",
      "status",
      "kind",
      "totalFeesRaw",
      "movements",
      "actions",
      "issues",
    ],
    properties: {
      id: { type: "string" },
      network: { type: "string", enum: ["mainnet", "testnet", "localnet"] },
      account: { type: "string" },
      lt: rawAmount,
      hash: { type: "string" },
      txId: { type: "string" },
      utime: { type: "integer" },
      status: { type: "string", enum: ["success", "failed", "pending"] },
      kind: { type: "string" },
      totalFeesRaw: {
        type: ["string", "null"],
        description:
          "Sum of native transaction fees across grouped owned accounts, also represented by transaction_fee movements. Never sum both. Outgoing message forwarding fees are separate fee movements. TVM12 extraFlagsRaw is message metadata with no cash value. 保有アカウントの取引手数料の合計です。同じ手数料は transaction_fee にも記録されるため、二重に加算しないでください。送信メッセージの転送手数料は別に計上します。TVM12 の extraFlagsRaw は金額を表しません。",
      },
      movements: {
        type: "array",
        items: { $ref: "#/components/schemas/LedgerMovement" },
      },
      actions: {
        type: "array",
        items: { type: "object" },
        description:
          "Classifier hints; these do not certify downstream settlement.",
      },
      issues: { type: "array", items: ledgerIssueCode,
        description: "Stable codes for what is missing or unverified. An incomplete current DLMM operation names one, in this order of precedence: dlmm_cash_debit_message_unresolved (a cash debit cannot be tied to exactly one outgoing message of its original wallet transaction; it is not published as DLMM cash and its amount stays in settlement.currentDlmm.cash), dlmm_physical_payout_pending (pendingOutT3Raw or pendingOutXRaw is not zero), dlmm_current_evidence_incomplete (other original or related evidence is missing)." },
      protocolObservations: { type: "array",
        items: strict(["schema", "role", "source", "name", "opcode", "fields", "bodyHash", "codeHash", "transaction", "evidence"], {
          schema: { type: "string", const: "tonswap-contract-observation-v1" },
          role: { type: "string", description: "The release contract role (or DlmmPool) whose pinned code produced the observation." },
          source: { type: "string", enum: ["external-log", "successful-call", "proposal-action"],
            description: "external-log: an event the contract logged; successful-call: a message body the contract accepted (guardian-pause is a GHLT the guardian sent Governance, with its pausing actions); proposal-action: a self-action of the Governance proposal this transaction executed, shown in the after state (governance-guardian is a GGRD change of the pause guardian)." },
          name: { type: "string" }, opcode: { type: "string", pattern: "^0x[0-9a-f]{8}$" },
          fields: { type: "object", additionalProperties: { type: ["string", "number", "boolean", "null"] } },
          bodyHash: hash256, codeHash: hash256, transaction: evidenceRef, evidence: { type: "array", items: evidenceRef } }),
        description: "Authenticated partial lifecycle facts from release contracts connected to the owner's transactions; never proof of target execution or physical cash, and they create no movements." },
      settlement: {
        type: "object",
        required: ["status", "protocol", "operation", "evidence"],
        properties: {
          status: { type: "string", enum: ["confirmed", "incomplete"] },
          protocol: {
            type: "string",
            enum: ["dlmm", "jetton", "options", "t3", "perps", "launchpad"],
          },
          operation: {
            type: "string",
            enum: [
              "swap",
              "lp_deposit",
              "lp_withdraw",
              "transfer",
              "option_operation",
              "t3_mint",
              "t3_redeem",
              "perps_operation",
              "dlmm_operation",
              "launchpad_operation",
            ],
          },
          currentDlmm: currentDlmmEconomics,
          currentPerps: currentPerpsEconomics,
          currentLaunchpad: currentLaunchpadEconomics,
          currentOptions: {
            type: "object", additionalProperties: false,
            description: "Current native Options economics from original authenticated owner dispatch and factory/vault/child boundaries. Right retirement, protocol accounting and physical T3 delivery are independent facts. Cash entries annotate the same LedgerMovement values and must never be added to them. aggregateOwed identifies a combined claim without inventing its original economic source; on a refunded buy or fund with paidOutRaw 0 it means the vault kept the refund as the owner's owed balance, which a later owed claim pays. Missing evidence or the bounded proof limit remains incomplete.",
            required: ["kind","outcome","factory","vault","owner","seriesId","positionId","queryId","requestBodyHash","dispatch","amountRequestedRaw","premiumNetRaw","protocolFeeRaw","writerBackingRaw","writerPremiumRaw","rightAcquiredRaw","rightRetiredRaw","paidInRaw","paidOutRaw","pendingOutRaw","aggregateOwed","cash","evidenceHashes"],
            properties: {
              kind: {type:"string",enum:["buy","fund","withdraw","payout"]},
              outcome: {type:"string",enum:["unresolved","rejected","accepted","delivered","refunded"]},
              factory: {type:"string"}, vault: {type:"string"}, owner: {type:"string"},
              seriesId: rawAmount, positionId: {type:["string","null"],pattern:"^[0-9]+$"},queryId:rawAmount,
              requestBodyHash:{type:"string",pattern:"^[0-9a-f]{64}$"},
              dispatch:{type:"object",additionalProperties:false,required:["lt","hash"],properties:{lt:rawAmount,hash:{type:"string",pattern:"^[0-9a-f]{64}$"}}},
              amountRequestedRaw:rawAmount,premiumNetRaw:rawAmount,protocolFeeRaw:rawAmount,writerBackingRaw:rawAmount,writerPremiumRaw:rawAmount,
              rightAcquiredRaw:rawAmount,rightRetiredRaw:rawAmount,paidInRaw:rawAmount,paidOutRaw:rawAmount,pendingOutRaw:rawAmount,aggregateOwed:{type:"boolean"},
              cash:{type:"array",items:{type:"object",additionalProperties:false,required:["direction","amountRaw","ownerTransaction","debitTransaction","creditTransaction","wallet","otherOwner"],properties:{direction:{type:"string",enum:["in","out"]},amountRaw:rawAmount,ownerTransaction:{type:"string"},debitTransaction:{type:"string"},creditTransaction:{type:"string"},wallet:{type:"string"},otherOwner:{type:"string"}}}},
              evidenceHashes:{type:"array",uniqueItems:true,items:{type:"string",pattern:"^[0-9a-f]{64}$"}},
            },
          },
          t3: {
            type: "object",
            required: [
              "hub",
              "root",
              "owner",
              "recipient",
              "queryId",
              "amountRaw",
              "stage",
              "reserveRoots",
              "basketRaw",
              "deliveredRaw",
              "feeBreakdown",
              "localNetworkFees",
            ],
            description: "Fresh T3 hub/master settlement. Current receipt membership and SENT/FAILED phases are claims, not cash. Mint credits and reserve payouts require exact authenticated wallet balance transitions and physical message links; absent proof remains incomplete.",
            properties: {
              hub: { type: "string" },
              root: { type: "string" },
              owner: { type: "string" },
              recipient: { type: "string" },
              queryId: rawAmount,
              amountRaw: { type: ["string", "null"] },
              mintedRaw: rawAmount,
              stage: { type: "string", enum: ["minted","redeemed","refunded","swapped","cancelled","claimable","unresolved"] },
              identity: { type: "object", required: ["slot","key","request"], properties: {
                slot: {type:"integer",minimum:0,maximum:3}, key:rawAmount, request:{type:"object",required:["sourceWallet","bodyHash","owner","queryId","amountRaw","intentHash"],properties:{sourceWallet:{type:["string","null"]},bodyHash:{type:["string","null"]},owner:{type:"string"},queryId:rawAmount,amountRaw:rawAmount,intentHash:{type:["string","null"]}} } } },
              reserveRoots: {
                type: "array",
                minItems: 3,
                maxItems: 3,
                items: { type: "string" },
              },
              basketRaw: {
                type: "array",
                minItems: 3,
                maxItems: 3,
                items: rawAmount,
              },
              deliveredRaw: {
                type: "array",
                minItems: 3,
                maxItems: 3,
                items: rawAmount,
              },
              feeBreakdown: {
                type: "string",
                enum: ["verified", "unavailable"],
              },
              feeAmountsRaw: {
                type: "array",
                minItems: 3,
                maxItems: 3,
                items: rawAmount,
              },
              feeEvidence: {
                type: "object",
                required: [
                  "kind",
                  "stateBeforeHash",
                  "stateAfterHash",
                  "beforeSeqno",
                  "afterSeqno",
                  "transactions",
                ],
                properties: {
                  kind: { type: "string", enum: ["t3_mint", "t3_burn"] },
                  stateBeforeHash: { type: "string" },
                  stateAfterHash: { type: "string" },
                  beforeSeqno: { type: "integer" },
                  afterSeqno: { type: "integer" },
                  transactions: { type: "array", items: evidenceRef },
                },
              },
              walletRecovery: {type:"object",required:["wallet","record","id","originLt","status","restoredRaw","requestBodyHash","recoveryBodyHash"],properties:{wallet:{type:"string"},record:{type:"string"},id:rawAmount,originLt:rawAmount,status:{const:"cancelled"},restoredRaw:rawAmount,requestBodyHash:{type:["string","null"]},recoveryBodyHash:hash256}},
              localNetworkFees: {
                type: "array",
                items: {
                  type: "object",
                  required: [
                    "transaction",
                    "amountRaw",
                    "includedInOwnerFeeMovements",
                  ],
                  properties: {
                    transaction: evidenceRef,
                    amountRaw: { type: ["string", "null"] },
                    includedInOwnerFeeMovements: { type: "boolean" },
                  },
                },
              },
            },
          },
          pool: { type: "string" },
          factory: { type: "string" },
          seriesId: rawAmount,
          positionId: rawAmount,
          queryId: rawAmount,
          evidence: { type: "array", items: evidenceRef },
        },
      },
    },
  },
  LedgerDiscoveryPage: {
    type: "object",
    required: ["network", "account", "since", "throughRevision", "revisions", "nextCursor", "coverage"],
    properties: {
      network: { type: "string", enum: ["mainnet", "testnet", "localnet"] }, account: { type: "string" },
      since: { type: "string", format: "date-time" }, throughRevision: { type: "string", pattern: "^(0|[1-9][0-9]{0,29})$" },
      revisions: { type: "array", items: { type: "object", required: ["revision", "generation", "discoveredAt", "evidenceUtime", "event"], properties: {
        revision: { type: "string", pattern: "^[1-9][0-9]{0,29}$" }, generation: { type: "string", format: "uuid" },
        discoveredAt: { type: "string", format: "date-time", description: "Publication observation, never chain confirmation time." },
        evidenceUtime: { type: "integer", minimum: 0, description: "Latest canonical transaction reference; a discovery candidate bound, not a completed-stage assertion." },
        event: { $ref: "#/components/schemas/LedgerEvent" },
      } } },
      nextCursor: { type: ["string", "null"] }, coverage: { $ref: "#/components/schemas/LedgerPage/properties/coverage" },
    },
  },
  LedgerPage: {
    type: "object",
    required: ["network", "account", "events", "nextCursor", "coverage"],
    properties: {
      network: { type: "string" },
      account: { type: "string" },
      events: {
        type: "array",
        items: { $ref: "#/components/schemas/LedgerEvent" },
      },
      nextCursor: { type: ["string", "null"] },
      coverage: {
        type: "object",
        required: [
          "generation",
          "publishedAt",
          "headObservedAt",
          "checkedAt",
          "snapshotComplete",
          "historyComplete",
          "decodingComplete",
          "syncing",
          "oldestUtime",
          "newestUtime",
          "syncedAt",
          "issues",
        ],
        properties: {
          range: {
            type: "object", additionalProperties: false,
            required: ["scope", "fromUtime", "toUtime", "complete", "status", "retryAfter"],
            properties: { scope: { type: "string", enum: ["perps"] }, fromUtime: { type: "integer" },
              toUtime: { type: "integer" }, complete: { type: "boolean" },
              status: { type: "string", enum: ["pending", "running", "complete", "failed"] },
              retryAfter: { ...nullableDate, description: "Earliest time an uncursored request may retry collection or admit a replacement generation. Existing cursor snapshots remain immutable." } },
            description: "Complete requested half-open interval for four authenticated perps accounts at one masterchain boundary; never claims older history is complete.",
          },
          generation: { type: ["string", "null"], format: "uuid" },
          publishedAt: nullableDate,
          boundary: { type: ["object", "null"], required: ["seqno", "utime"], properties: {
            seqno: { type: "integer", minimum: 0 }, utime: { type: "integer", minimum: 0 },
          }, description: "Chain boundary of the check; chain time is separate from all server observation timestamps." },
          refreshPending: { type: "array", items: { type: "string" }, description: "Accounts requiring another check. The owner is included for unresolved bindings without a specific pending dependency. Stored history completeness is unchanged." },
          headObservedAt: nullableDate,
          checkedAt: {
            ...nullableDate,
            description:
              "Server-clock time of the latest completed owner check on an uncursored current page. Cursor pages retain their generation observation time; refreshPending reports incomplete refreshes.",
          },
          snapshotComplete: {
            type: "boolean",
            description:
              "Published immutable snapshot. Unpublished runs expose no event pages.",
          },
          historyComplete: {
            type: "boolean",
            description:
              "Observed owner and discovered related account chains link to genesis. Discovery is limited to configured roots and observed wallets; this is not portfolio or tax completeness.",
          },
          decodingComplete: { type: "boolean" },
          syncing: { type: "boolean" },
          oldestUtime: { type: ["integer", "null"] },
          newestUtime: { type: ["integer", "null"] },
          syncedAt: {
            ...nullableDate,
            description: "Generation publication time, equal to publishedAt.",
          },
          issues: { type: "array", items: ledgerIssueCode, description: "Stable codes for what this owner's coverage is missing." },
          discoveryScope: {
            type: "string",
            enum: ["configured_roots_and_observed_wallets"],
          },
          relatedAccounts: {
            type: "array",
            items: {
              type: "object",
              required: ["account", "generation", "historyComplete", "role"],
              properties: {
                account: { type: "string" },
                generation: { type: ["string", "null"] },
                historyComplete: { type: "boolean" },
                headLt: { type: ["string", "null"] }, headHash: { type: ["string", "null"] },
                atBoundary: { type: "boolean" },
                role: {
                  type: "string",
                  enum: [
                    "owner",
                    "owned_jetton_wallet",
                    "controlled_contract",
                    "counterparty",
                    "pool",
                  ],
                },
              },
            },
          },
        },
      },
    },
  },
};
export const ledgerPaths = {
  '/api/indexer/v1/ledger/readiness': {
    get: {
      summary: 'Native durable-ledger deployment readiness for the loaded testnet or mainnet release',
      description: 'Authenticates the pinned running compiled JavaScript and SQL and reads the exact current release namespace, full manifest identity, canonical catalog and table access in one read-only snapshot. Does not enroll accounts or collect history. Response is never cached.',
      responses: {
        200: { description: 'Authenticated compiled build and current canonical PostgreSQL namespace',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/LedgerReadiness' } } } },
        503: { description: 'Durable database, release binding, canonical schema or compiled build unavailable',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      },
    },
  },
  "/api/indexer/v1/accounts/{addr}/ledger/discoveries": {
    get: {
      summary: "Durable publication discovery for owner ledger changes",
      description: "Exact per-owner revisions capture later settlement of old requests. Cursor pins a publication generation and maximum revision; restart with after_revision at the previous throughRevision. Initial candidates include publication since enrollment or chain evidence reaching it. Consumers must independently qualify each stage and its chain timestamp. Unavailable or incomplete coverage cannot advance a consumer checkpoint.",
      parameters: [
        { $ref: "#/components/parameters/addr" },
        { name: "since", in: "query", required: true, schema: { type: "string", format: "date-time" }, description: "Canonical ISO timestamp with milliseconds; immutable enrollment boundary." },
        { name: "after_revision", in: "query", schema: { type: "string", pattern: "^(0|[1-9][0-9]{0,29})$", default: "0" } },
        { name: "cursor", in: "query", schema: { type: "string", maxLength: 2048 } },
        { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 100 } },
      ],
      responses: {
        200: { description: "Immutable discovery revisions and verified dependency coverage", content: { "application/json": { schema: { $ref: "#/components/schemas/LedgerDiscoveryPage" } } } },
        400: { description: "Invalid account, boundary or scoped cursor" },
        503: { description: "Durable ledger unavailable" },
      },
    },
  },
  "/api/indexer/v1/accounts/{addr}/ledger": {
    get: {
      summary:
        "Durable owner ledger with exact settlement evidence and explicit coverage",
      description:
        "Schedules independent PostgreSQL backfill. Poll while syncing; unpublished snapshots have no events. Atomic amounts are strings. Cursor generations are fixed and retain their date bounds. No fiat valuation or tax classification is implied.",
      parameters: [
        { $ref: "#/components/parameters/addr" },
        { name: "scope", in: "query", schema: { type: "string", enum: ["perps"] },
          description: "Independent perps settlement interval; requires both date bounds. Poll unchanged bounds while pending/running." },
        {
          name: "from_utime",
          in: "query",
          description: "Inclusive UTC Unix seconds",
          schema: { type: "integer", minimum: 0 },
        },
        {
          name: "to_utime",
          in: "query",
          description: "Exclusive UTC Unix seconds",
          schema: { type: "integer", minimum: 0 },
        },
        {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 500, default: 100 },
        },
        {
          name: "cursor",
          in: "query",
          schema: { type: "string", maxLength: 2048 },
        },
      ],
      responses: {
        200: {
          description: "Ledger snapshot and coverage",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/LedgerPage" },
            },
          },
        },
        400: { description: "Invalid account, date bounds, or cursor" },
        503: { description: "PostgreSQL ledger not configured or unavailable" },
      },
    },
  },
};

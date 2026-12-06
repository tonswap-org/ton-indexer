import { projectCurrentLaunchpad, type CurrentLaunchpadLedgerOperation } from './currentLaunchpadProjection';
import { projectCurrentProtocolObservations } from './currentProtocolEvents';
import { currentDlmmMessage, projectCurrentDlmm, type CurrentDlmmLedgerOperation } from './currentDlmmProjection';
import { projectCurrentPerps, type CurrentPerpsLedgerOperation } from './currentPerpsProjection';
import { CURRENT_OPTIONS_USER_OPS } from './currentOptions';
import { projectCurrentOptions, type CurrentOptionLedgerOperation } from './currentOptionsProjection';
import { decodeLaunchpadRefunds, type LaunchpadRefundOperation } from "./launchpad";
import { decodeLaunchpadContributions, type LaunchpadParticipationOperation } from "./launchpadContributions";
import type { LedgerLaunchpadSale } from "./launchpadModels";
import { readLaunchpadRequests } from "./launchpadRequests";
import { PERPS_OP } from "./currentPerpsState";
import {
  decodeOptionExercises,
  type OptionLifecycleOperation,
} from "./optionLifecycle";
import { decodeOptionRefunds } from "./optionRefunds";
import { decodeOptionAborts } from "./optionAborts";
import { OPTION_OWNER_ABORT } from "./optionAbortWire";
import {
  OPTION_EXERCISE,
  OPTION_CLAIM_RECEIPT,
  OPTION_CLAIM_RETRY,
  OPTION_NATIVE_REFUND,
} from "./optionLifecycleWire";
import { decodeT3, type LedgerT3Hub, type T3LedgerOperation } from "./t3";
import { CURRENT_T3_OPS, T3_MINT, T3_PAIR, T3_SWAP, T3_HUB_PAYOUT, T3_WALLET_DELIVERY, t3Attempt } from "./currentT3Wire";
import {
  decodeOptionPurchases,
  type LedgerOptionFactory,
  type OptionLedgerOperation,
} from "./options";
import { createHash } from "node:crypto";
import type { RawMessage, RawTransaction } from "../data/dataSource";
import type { Network } from "../models";
import { classifyTransaction } from "../utils/txClassifier";
import type { OpcodeSets } from "../utils/opcodes";
import {
  canonicalLedgerAddress,
  canonicalLedgerHash,
  normalizeLedgerEvent,
} from "./normalize";
import type {
  LedgerAsset,
  LedgerEvent,
  LedgerEvidenceRef,
  LedgerMovement,
  LedgerProjection,
  LedgerProjectionScope,
  LedgerRelatedAccount,
} from "./types";
import type { LedgerStateSnapshot } from "./archive";
import { matchPhysicalJettonFlow } from "./jettonFlow";
import {
  INTERNAL,
  TOKEN_CONTROL_OPS,
  bodyCell,
  businessOpcode,
  nativeFundingRefund,
  messageKey,
  opcode,
  unresolvedPerpsForward,
  unresolvedLaunchpadForward,
  tokenWire,
  type TokenWire,
} from "./wire";

export type LedgerChain = LedgerRelatedAccount & {
  transactions: RawTransaction[];
  checkedAt?: string | null;
  /** Complete linked interval at one pinned masterchain boundary, not older history. */
  verifiedRange?: { fromUtime: number; toUtime: number };

};
export function chainCoversTransaction(chain: LedgerChain | undefined, tx: RawTransaction): boolean {
  return Boolean(chain && (chain.historyComplete || (chain.verifiedRange &&
    tx.utime >= chain.verifiedRange.fromUtime && tx.utime < chain.verifiedRange.toUtime)));
}
/** Complete history supports absence only when it also reaches this cycle's boundary. */
export function chainAtBoundary(chain: LedgerChain | undefined): boolean {
  return Boolean(chain && chain.historyComplete && chain.atBoundary !== false && !chain.verifiedRange);
}
export type ProjectionInput = {
  currentProtocolRelease?: import("../config/runtimeManifest").RuntimeReleaseManifest;
  currentDlmmBinding?: import("./currentDlmmPhysical").CurrentDlmmProofBinding;
  currentLaunchpadBinding?: import("./currentLaunchpadProof").CurrentLaunchpadBinding;
  currentPerpsBinding?: import("./currentPerpsProof").NativePerpsProofBinding;
  currentOptionsBinding?: import("./currentOptionsProof").NativeOptionProofBinding;
  network: Network;
  owner: string;
  launchpadSales?: Map<string, LedgerLaunchpadSale>;
  launchpadControllers?: string[];
  t3Hubs?: Map<string, LedgerT3Hub>;
  chains: Map<string, LedgerChain>;
  wallets: Map<string, LedgerAsset>;
  /** Unused and always empty. Kept only because the frozen src/scripts/support
   * fixtures still pass `pools: new Map()`; remove once they are re-recorded. */
  pools?: ReadonlyMap<string, unknown>;
  opcodes: OpcodeSets;
  optionFactories?: Map<string, LedgerOptionFactory>;
  /** Configured controllers remain known protocol scope even when qualification fails. */
  optionControllers?: string[];
  stateAt: (
    account: string,
    lt: string,
    hash: string,
    successor?: RawTransaction,
  ) => Promise<LedgerStateSnapshot | null>;
};
export type Node = {
  account: string;
  raw: RawTransaction;
  id: string;
  event?: LedgerEvent;
};
export type Flow = {
  id: string;
  source: Node;
  recipient: Node;
  sourceAsset: LedgerAsset;
  recipientAsset: LedgerAsset;
  wire: TokenWire;
  outIndex: number;
  confirmed: boolean;
};
const address = (value?: string) => {
  try {
    return value ? canonicalLedgerAddress(value) : null;
  } catch {
    return null;
  }
};
const success = (raw: RawTransaction) =>
  raw.success && (!raw.status || raw.status === "success");
const ref = (n: Node): LedgerEvidenceRef => ({
  account: n.account,
  lt: n.raw.lt,
  hash: canonicalLedgerHash(n.raw.hash),
  utime: n.raw.utime,
});
const uniqueRefs = (refs: LedgerEvidenceRef[]) => [
  ...new Map(
    refs.map((item) => [`${item.account}:${item.lt}:${item.hash}`, item]),
  ).values(),
];
const nodeId = (account: string, raw: RawTransaction) =>
  `${account}:${raw.lt}:${canonicalLedgerHash(raw.hash)}`;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const basicIssues = new Set([
  "settlement_not_decoded",
  "related_account_coverage_unverified",
  "transaction_not_decoded",
]);
// Vocabulary only: the original transaction/state/cash verifier must separately
// confirm the operation. These current oracle, risk and custody messages do not
// authorize settlement by opcode or make an unknown grouped message disappear.
const currentPerpsMessages = new Set<number>([
  ...Object.values(PERPS_OP), ...CURRENT_T3_OPS,
  0x4f515259, 0x4f524553, // OQRY / ORES
  0x52565447, 0x52565441, 0x52565354, 0x52565348, // RVTG / RVTA / RVST / RVSH
  0x434c4d4a, // independently verified aggregate owed claim
]);
function knownCurrentPerpsMessage(message: RawMessage): boolean {
  if (currentPerpsMessages.has(businessOpcode(message)!)) return true;
  // A failed delivery can be followed by a separately proved successful retry.
  // Recognize only its full current VM bounce, never a prefix or foreign body.
  try {
    const cell = bodyCell(message);
    if (!message.bounced || !cell || cell.isExotic || ![73, 137].includes(cell.bits.length) || cell.refs.length !== 2) return false;
    const s = cell.beginParse();
    if (s.loadUint(32) !== 0xfffffffe) return false;
    const original = s.loadRef(), infoCell = s.loadRef();
    if (original.isExotic || infoCell.isExotic) return false;
    const info = infoCell.beginParse();
    info.loadCoins(); if (info.loadBit()) info.loadRef();
    info.loadUintBig(64); info.loadUint(32); info.endParse();
    s.loadUint(8); s.loadInt(32);
    if (s.loadBit()) { s.loadUint(32); s.loadUint(32); } s.endParse();
    const body = original.beginParse();
    if (body.loadUint(32) !== T3_WALLET_DELIVERY) return false;
    t3Attempt(body.loadRef()); body.endParse();
    return true;
  } catch { return false; }
}

export async function projectOwnerLedger(
  input: ProjectionInput,
): Promise<LedgerProjection> {
  const { network, owner, chains, wallets, opcodes } = input;
  const owned = new Set([
    owner,
    ...[...chains.values()]
      .filter((c) => c.role === "controlled_contract")
      .map((c) => c.account),
    ...[...wallets]
      .filter(
        ([, asset]) => asset.owner === owner || asset.controller === owner,
      )
      .map(([wallet]) => wallet),
  ]);
  // This is the same set used below to admit physical nodes, including owned wallets with no observed transactions.
  // Discovery roles such as owned_jetton_wallet alone do not establish projection ownership.
  const projectionScope: LedgerProjectionScope = {
    kind: "owner",
    owner,
    physicalAccounts: [...owned].sort(),
  };
  if (projectionScope.physicalAccounts.some((account) => canonicalLedgerAddress(account) !== account))
    throw new Error("Projection accounts must use canonical raw TON addresses.");
  const ownsAsset = (asset: LedgerAsset) =>
    asset.owner === owner || asset.controller === owner;
  const pendingTokenEvidence = new Map<string, LedgerMovement[]>();
  const nodes: Node[] = [];
  const incoming = new Map<string, Node[]>();
  const parents = new Map<string, string>();
  const find = (id: string): string => {
    const p = parents.get(id);
    if (!p || p === id) return id;
    const root = find(p);
    parents.set(id, root);
    return root;
  };
  const merge = (a: Node, b: Node) => {
    if (!a.event || !b.event) return;
    const ra = find(a.id),
      rb = find(b.id);
    if (ra !== rb) parents.set(rb, ra);
  };
  const mark = (n: Node, issue: string) => {
    if (n.event && !n.event.issues.includes(issue)) n.event.issues.push(issue);
  };
  for (const chain of chains.values())
    for (const raw of chain.transactions) {
      const node: Node = {
        account: chain.account,
        raw,
        id: nodeId(chain.account, raw),
      };
      if (owned.has(chain.account)) {
        node.event = await normalizeLedgerEvent(
          network,
          chain.account,
          raw,
          opcodes,
          async (wallet) => wallets.get(wallet) ?? null,
        );
        node.event.account = owner;
        // Owner notifications repeat the credit already recorded in the controlled wallet.
        pendingTokenEvidence.set(
          node.id,
          node.event.movements.filter((m) => m.asset.kind !== "native"),
        );
        node.event.movements = node.event.movements.filter(
          (m) =>
            m.asset.kind === "native" &&
            !(
              m.source &&
              m.destination &&
              owned.has(m.source) &&
              owned.has(m.destination)
            ),
        );

      }
      nodes.push(node);
      parents.set(node.id, node.id);
      const key = messageKey(raw.inMessage);
      if (key) incoming.set(key, [...(incoming.get(key) ?? []), node]);
    }
  const receiptFor = (node: Node, index: number) => {
    const key = messageKey(node.raw.outMessages[index]);
    const matches = key ? incoming.get(key) : null;
    return matches?.length === 1 ? matches[0] : null;
  };
  // Physical owner/custody message edges preserve fees and every transaction hash.
  for (const n of nodes)
    if (n.event)
      n.raw.outMessages.forEach((_msg, index) => {
        const r = receiptFor(n, index);
        if (r?.event) merge(n, r);
      });
  const creditedNodes = new Set<string>();
  const flows: Flow[] = [];
  const settlementSeen = new Map<string, Flow>();
  const touched = new Set<string>();
  for (const source of nodes) {
    const sourceAsset = wallets.get(source.account);
    if (!sourceAsset) continue;
    for (const [index, msg] of source.raw.outMessages.entries()) {
      const physical = matchPhysicalJettonFlow(source, index, wallets, receiptFor(source, index));
      if (physical.kind === 'irrelevant') continue;
      if (physical.kind === 'unresolved') {
        mark(source, physical.issue);
        if (physical.recipient) mark(physical.recipient, physical.issue);
        continue;
      }
      const { wire, request, destination, recipientAsset, recipient, typed } = physical;
      if (!ownsAsset(sourceAsset) && !ownsAsset(recipientAsset)) continue;
      if (sourceAsset.decimals === undefined) {
        mark(source, "jetton_decimals_unresolved");
        mark(recipient, "jetton_decimals_unresolved");
      }
      const id = sha(
        `${network}:${source.account}:${destination}:${typed ? "settlement:" + wire.queryId : messageKey(msg)}`,
      );
      const previous = typed ? settlementSeen.get(id) : null;
      creditedNodes.add(recipient.id);
      if (previous) {
        if (
          previous.wire.amountRaw !== wire.amountRaw ||
          previous.wire.forward.hash().compare(wire.forward.hash()) !== 0
        ) {
          mark(previous.source, "jetton_replay_conflict");
          mark(previous.recipient, "jetton_replay_conflict");
          previous.confirmed = false;
        }
        if (source.event) {
          merge(previous.source, source);
          touched.add(source.id);
        }
        if (recipient.event) {
          merge(previous.recipient, recipient);
          touched.add(recipient.id);
        }
        continue;
      }
      const confirmed = Boolean(
        chainCoversTransaction(chains.get(source.account), source.raw) &&
          chainCoversTransaction(chains.get(recipient.account), recipient.raw),
      );
      const flow: Flow = {
        id,
        source,
        recipient,
        sourceAsset,
        recipientAsset,
        wire,
        outIndex: index,
        confirmed,
      };
      flows.push(flow);
      if (typed) settlementSeen.set(id, flow);
      const evidence = {
        kind: "jetton_transfer" as const,
        messageIndex: index,
        opcode: wire.op,
        bodyHash: bodyCell(msg)!.hash().toString("hex"),
        requestBodyHash: bodyCell(source.raw.inMessage)!.hash().toString("hex"),
        queryId: request.queryId,
        transactions: [ref(source), ref(recipient)],
      };
      if (ownsAsset(sourceAsset) && !ownsAsset(recipientAsset) && source.event)
        source.event.movements.push({
          id: `${id}:out`,
          direction: "out",
          asset: sourceAsset,
          amountRaw: wire.amountRaw,
          source: sourceAsset.owner,
          destination: recipientAsset.owner,
          evidence,
        });
      if (
        ownsAsset(recipientAsset) &&
        !ownsAsset(sourceAsset) &&
        recipient.event
      )
        recipient.event.movements.push({
          id: `${id}:in`,
          direction: "in",
          asset: recipientAsset,
          amountRaw: wire.amountRaw,
          source: sourceAsset.owner,
          destination: recipientAsset.owner,
          evidence,
        });
      if (source.event) touched.add(source.id);
      if (recipient.event) touched.add(recipient.id);
      if (!confirmed) {
        mark(source, "related_account_history_incomplete");
        mark(recipient, "related_account_history_incomplete");
      }
    }
  }
  // A source-root mint is accepted only by a verified canonical recipient wallet;
  // its economic purpose remains unresolved for rewards and derivatives.
  for (const node of nodes)
    if (node.event && wallets.get(node.account)?.owner === owner) {
      const asset = wallets.get(node.account)!;
      const wire = tokenWire(node.raw.inMessage);
      if (
        wire?.op === INTERNAL &&
        success(node.raw) &&
        address(node.raw.inMessage?.source) === asset.master
      ) {
        node.event.movements.push({
          id: `${node.event.id}:mint-credit`,
          direction: "in",
          asset,
          amountRaw: wire.amountRaw,
          source: asset.master,
          destination: owner,
          evidence: {
            kind: "jetton_internal_transfer",
            opcode: INTERNAL,
            bodyHash: bodyCell(node.raw.inMessage)!.hash().toString("hex"),
            transactions: [ref(node)],
          },
        });
        mark(node, "mint_purpose_unresolved");
        touched.add(node.id);
      }
    }
  const operations: (
    | CurrentDlmmLedgerOperation
    | CurrentLaunchpadLedgerOperation
    | CurrentOptionLedgerOperation
    | OptionLedgerOperation
    | OptionLifecycleOperation
    | T3LedgerOperation
    | CurrentPerpsLedgerOperation
    | LaunchpadRefundOperation
    | LaunchpadParticipationOperation
  )[] = [];
  const usedFlows = new Set<string>();
  const attach = (a: Node, b: Node) => {
    merge(a, b);
    touched.add(a.id);
    touched.add(b.id);
  };
  const optionResults = await decodeOptionPurchases(
    input,
    nodes,
    flows,
    receiptFor,
    attach,
  );
  operations.push(...optionResults.operations);
  for (const id of optionResults.usedFlows) usedFlows.add(id);
  const optionLifecycle = await decodeOptionExercises(
    input,
    nodes,
    flows,
    receiptFor,
    attach,
  );
  operations.push(...optionLifecycle.operations);
  for (const id of optionLifecycle.usedFlows) usedFlows.add(id);
  const optionRefunds = await decodeOptionRefunds(
    input,
    nodes,
    flows,
    receiptFor,
    attach,
  );
  operations.push(...optionRefunds.operations);
  for (const id of optionRefunds.usedFlows) usedFlows.add(id);
  const optionAborts = await decodeOptionAborts(
    input,
    nodes,
    flows,
    receiptFor,
    merge,
  );
  for (let i = operations.length - 1; i >= 0; i--)
    if (
      operations[i].kind === "option_buy" &&
      !operations[i].confirmed &&
      optionAborts.supersededPurchaseAnchors.includes(operations[i].anchor.id)
    )
      operations.splice(i, 1);
  operations.push(...optionAborts.operations);
  for (const id of optionAborts.usedFlows) usedFlows.add(id);
  const t3Results = await decodeT3(input, nodes, flows, receiptFor, attach);
  operations.push(...t3Results.operations);
  for (const id of t3Results.usedFlows) usedFlows.add(id);
  const currentOptions = await projectCurrentOptions(input, nodes, attach);
  if (currentOptions.length) {
    const owned = new Set(currentOptions.flatMap(o => o.evidence.map(r => `${r.account}:${r.lt}:${canonicalLedgerHash(r.hash)}`)));
    for (let i = operations.length - 1; i >= 0; i--) {
      const op = operations[i];
      if (op.kind === 'transfer' && op.settlement?.protocol === 't3' && op.evidence.every(r => owned.has(`${r.account}:${r.lt}:${canonicalLedgerHash(r.hash)}`))) operations.splice(i, 1);
    }
    operations.push(...currentOptions);
  }
  const currentDlmm = await projectCurrentDlmm(input,nodes,attach);
  if(currentDlmm.length){
    const owned=new Set(currentDlmm.flatMap(o=>o.evidence.map(r=>`${r.account}:${r.lt}:${canonicalLedgerHash(r.hash)}`)));
    for(let i=operations.length-1;i>=0;i--){const op=operations[i];if(op.kind==='transfer'&&op.settlement?.protocol==='t3'&&op.evidence.every(r=>owned.has(`${r.account}:${r.lt}:${canonicalLedgerHash(r.hash)}`)))operations.splice(i,1);}
    operations.push(...currentDlmm);
  }
  const currentPerps = await projectCurrentPerps(input, nodes, attach);
  if (currentPerps.length) {
    const owned = new Set(currentPerps.flatMap(o => o.evidence.map(r => `${r.account}:${r.lt}:${canonicalLedgerHash(r.hash)}`)));
    for (let i = operations.length - 1; i >= 0; i--) {
      const op = operations[i];
      if (op.kind === 'transfer' && op.settlement?.protocol === 't3' && op.evidence.every(r => owned.has(`${r.account}:${r.lt}:${canonicalLedgerHash(r.hash)}`))) operations.splice(i, 1);
    }
    operations.push(...currentPerps);
  }
  const currentLaunchpad=await projectCurrentLaunchpad(input,nodes,attach);
  if(currentLaunchpad.length){
    const owned=new Set(currentLaunchpad.flatMap(o=>o.evidence.map(r=>`${r.account}:${r.lt}:${canonicalLedgerHash(r.hash)}`)));
    for(let i=operations.length-1;i>=0;i--){const op=operations[i];if(op.kind==='transfer'&&op.settlement?.protocol==='t3'&&op.evidence.every(r=>owned.has(`${r.account}:${r.lt}:${canonicalLedgerHash(r.hash)}`)))operations.splice(i,1);}
    operations.push(...currentLaunchpad);
  }
  if(!input.currentLaunchpadBinding){
  const participationResults = await decodeLaunchpadContributions(input, nodes, flows, receiptFor, attach);
  operations.push(...participationResults.operations);
  for (const id of participationResults.usedFlows) usedFlows.add(id);
  const launchpadResults = await decodeLaunchpadRefunds(input, nodes, flows, receiptFor, attach);
  operations.push(...launchpadResults.operations);
  for (const id of launchpadResults.usedFlows) usedFlows.add(id);
  }
  // Retain unmatched exact receipt evidence, including unknown asset amounts.
  // Discard a notification only when its exact emitting wallet transaction is
  // represented by a verified credit or root mint, never merely by the same query ID.
  for (const n of nodes)
    if (n.event) {
      const replacements =
        creditedNodes.has(n.id) ||
        n.event.movements.some(
          (m) =>
            m.id.endsWith(":mint-credit") ||
            m.evidence.kind === "t3_mint",
        );
      const emittedByCoveredWallet = nodes.some(
        (sender) =>
          sender.event &&
          wallets.get(sender.account)?.owner === owner &&
          touched.has(sender.id) &&
          sender.raw.outMessages.some(
            (_, index) => receiptFor(sender, index)?.id === n.id,
          ),
      );
      if (!replacements && !emittedByCoveredWallet)
        n.event.movements.push(
          ...(pendingTokenEvidence.get(n.id) ?? []).map((m) => ({
            ...m,
            evidence: { ...m.evidence, transactions: [ref(n)] as [LedgerEvidenceRef] },
          })),
        );
    }
  const protocolObservations = await projectCurrentProtocolObservations(input, nodes);
  const grouped = new Map<string, Node[]>();
  for (const n of nodes)
    if (n.event) {
      const root = find(n.id);
      grouped.set(root, [...(grouped.get(root) ?? []), n]);
    }
  const result: LedgerEvent[] = [];
  for (const [root, members] of grouped) {
    members.sort((a, b) =>
      BigInt(a.raw.lt) < BigInt(b.raw.lt)
        ? -1
        : BigInt(a.raw.lt) > BigInt(b.raw.lt)
          ? 1
          : a.id.localeCompare(b.id),
    );
    const first = members[0],
      event = first.event!;
    const groupOps = operations.filter((op) => find(op.anchor.id) === root);
    const hasToken = members.some((n) => touched.has(n.id));
    const knownMessages = members.every((n) =>
      [n.raw.inMessage, ...n.raw.outMessages].every(
        (msg) =>
          !msg?.source ||
          !msg.destination ||
          msg.value === undefined ||
          [null, 0].includes(opcode(msg)) ||
          TOKEN_CONTROL_OPS.has(businessOpcode(msg)!) ||
          nativeFundingRefund(msg) !== null ||
          (groupOps.some(op => op.kind === 'option_operation') &&
            (CURRENT_OPTIONS_USER_OPS.has(businessOpcode(msg)!) || CURRENT_T3_OPS.has(businessOpcode(msg)!) || (msg.bounced === true && opcode(msg) === 0xfffffffe))) ||
          (groupOps.some((op) => op.kind === "launchpad_refund") && opcode(msg) === 0x434c414d) ||
          (groupOps.some((op) => op.settlement?.currentPerps) &&
            knownCurrentPerpsMessage(msg)) ||
          (input.currentDlmmBinding !== undefined && groupOps.some((op) => op.settlement?.currentDlmm) &&
            currentDlmmMessage(msg, input.currentDlmmBinding)) ||
          (groupOps.some(
            (op) => op.settlement?.protocol === "t3",
          ) &&
            CURRENT_T3_OPS.has(businessOpcode(msg)!)) ||
          (groupOps.some((op) =>
            ["option_buy", "option_exercise", "option_refund"].includes(
              op.kind,
            ),
          ) &&
            [
              OPTION_EXERCISE,
              OPTION_OWNER_ABORT,
              OPTION_CLAIM_RECEIPT,
              OPTION_CLAIM_RETRY,
              OPTION_NATIVE_REFUND,
            ].includes(opcode(msg)!)),
      ),
    );
    const issues = new Set(
      members
        .flatMap((n) => n.event!.issues)
        .filter(
          (issue) =>
            !(
              knownMessages &&
              (hasToken || (groupOps.length > 0 && groupOps.every(op => op.confirmed))) &&
              basicIssues.has(issue)
            ),
        ),
    );
    const movements = [
      ...new Map(
        members.flatMap((n) => n.event!.movements).map((m) => [m.id, m]),
      ).values(),
    ];
    const fees = members.map((n) => n.event!.totalFeesRaw);
    const totalFeesRaw = fees.every((fee) => fee !== null)
      ? fees.reduce((sum, fee) => sum + BigInt(fee!), 0n).toString()
      : null;
    const groupFlows = flows.filter(
      (flow) =>
        (flow.source.event && find(flow.source.id) === root) ||
        (flow.recipient.event && find(flow.recipient.id) === root),
    );
    const unresolvedPerps = groupFlows.some(
      (flow) =>
        !usedFlows.has(flow.id) && unresolvedPerpsForward(flow.wire.forward),
    );
    if (unresolvedPerps) issues.add("perps_position_settlement_unverified");
    const unresolvedT3 = groupFlows.some(
      (flow) =>
        !usedFlows.has(flow.id) &&
        flow.wire.forward.bits.length >= 32 &&
        [T3_MINT,T3_PAIR,T3_SWAP,T3_HUB_PAYOUT].includes(
          flow.wire.forward.beginParse().preloadUint(32),
        ),
    );
    if (unresolvedT3) issues.add("t3_identity_or_settlement_unverified");
    const optionControllers = new Set([
      ...(input.optionControllers ?? []),
      ...[...(input.optionFactories?.values() ?? [])].flatMap((f) =>
        [f.address, f.vault].filter((s): s is string => Boolean(s)),
      ),
    ]);
    const unresolvedOptions = groupFlows.some(
      (flow) =>
        !usedFlows.has(flow.id) &&
        ((flow.wire.forward.bits.length >= 32 &&
          flow.wire.forward.beginParse().preloadUint(32) === 0x46425559) ||
          optionControllers.has(flow.sourceAsset.owner!)),
    );
    if (unresolvedOptions)
      issues.add("option_identity_or_cash_settlement_unverified");
    const launchpadControllers = new Set([
      ...(input.launchpadControllers ?? []),
      ...(input.launchpadSales?.keys() ?? []),
    ]);
    const launchpadRequests = members.flatMap(node => readLaunchpadRequests(input, node));
    const unresolvedLaunchpadClaim = !groupOps.some(op => op.kind === "launchpad_refund") && launchpadRequests.some(request => request.kind === "claim");
    if (unresolvedLaunchpadClaim) issues.add("launchpad_claim_settlement_unverified");
    const unresolvedLaunchpadParticipation = !groupOps.some(op => op.kind === "launchpad_participation") && launchpadRequests.some(request => request.kind !== "claim");
    if (unresolvedLaunchpadParticipation) issues.add("launchpad_participation_settlement_unverified");
    const unresolvedLaunchpad = groupFlows.some((flow) =>
      !usedFlows.has(flow.id) && (
        unresolvedLaunchpadForward(flow.wire.forward) ||
        launchpadControllers.has(flow.sourceAsset.owner!) ||
        launchpadControllers.has(flow.recipientAsset.owner!)
      ),
    ) || unresolvedLaunchpadClaim || unresolvedLaunchpadParticipation;
    if (unresolvedLaunchpad) issues.add("launchpad_identity_or_cash_settlement_unverified");
    const merged: LedgerEvent = {
      ...event,
      ...(members.some(n => protocolObservations.has(n.id)) ? {
        protocolObservations: members.flatMap(n => protocolObservations.get(n.id) ?? []),
      } : {}),
      ...(launchpadRequests.length ? { launchpadRequests } : {}),
      account: owner,
      totalFeesRaw,
      movements,
      actions: members.flatMap((n) => n.event!.actions),
      issues: [],
    };
    if (groupOps.length === 1) {
      const op = groupOps[0];
      merged.kind = op.kind;
      merged.settlement = op.settlement;
      if (op.issue) issues.add(op.issue);
    } else if (groupOps.length > 1)
      issues.add("multiple_protocol_operations_grouped");
    else if (hasToken && knownMessages && groupFlows.length > 0) {
      merged.kind = "transfer";
      merged.settlement = {
        status: groupFlows.every((flow) => flow.confirmed)
          ? "confirmed"
          : "incomplete",
        protocol: "jetton",
        operation: "transfer",
        evidence: uniqueRefs(
          groupFlows.flatMap((flow) => [ref(flow.source), ref(flow.recipient)]),
        ),
      };
    }
    // A protocol request remains explicit until the matching verified operation exists.
    if (
      !groupOps.length &&
      members.some(
        (n) =>
          n.event!.kind === "swap" ||
          n.event!.kind === "lp_deposit" ||
          n.event!.kind === "lp_withdraw",
      )
    )
      issues.add("settlement_not_decoded");
    if (
      (unresolvedPerps || unresolvedT3 || unresolvedOptions || unresolvedLaunchpad) &&
      merged.settlement &&
      !groupOps.some((op) => op.kind === "option_exercise" && op.confirmed)
    )
      merged.settlement.status = "incomplete";
    merged.issues = [...issues].sort();
    result.push(merged);
  }
  return { events: result, projectionScope };
}

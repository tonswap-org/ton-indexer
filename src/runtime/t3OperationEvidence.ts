import { loadMessage } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { createJettonWalletReader } from '../data/jettonWallet';
import { deriveT3RedemptionBinding } from '../ledger/runtimeT3Binding';
import { CurrentT3ReceiptReplay, type CurrentT3ReceiptCandidate } from '../ledger/currentT3Receipts';
import { readCurrentT3Hub, readHubFields } from '../ledger/currentT3State';
import { matchPairCreditOpening, findRecordPairActions, type PairCreditOpening } from './t3PairRecordEvidence';
import { orderCell, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { createPhysicalEvidenceReader, PhysicalLookupGap, type PhysicalBoundary, type PhysicalEvidenceStore, type PhysicalGap } from './physicalEvidence';
import { accountReplays } from './accountReplayIndex';
import { T3EvidenceError, t3DepositRequests, type readT3OperationRequest } from './t3OperationRequest';
import { EVIDENCE_ANSWER_BYTES, evidenceAnswerBytes } from './evidenceSize';

export const T3_EVIDENCE_LIMITS = Object.freeze({ receiptCandidates: 32, relatedTransactions: 256, responseBytes: EVIDENCE_ANSWER_BYTES,
  newTransactions: 64, relatedAccounts: 16 });
export type CurrentT3OperationEvidence = { schema: 'tonswap-t3-operation-evidence-v1'; releaseId: string; manifestHash: string;
  asOf: { masterchainSeqno: number; unixTime: number; blockRootHash: string };
  request: { kind: 'mint' | 'pair' | 'swap' | 'redeem'; owner: string; bodyHash: string }; coverage: { complete: boolean; gaps: PhysicalGap[] };
  hub: { address: string; codeBoc: string; dataBoc: string }; receipts: CurrentT3ReceiptCandidate[]; transactions: OrderTransactionEvidence[] };
const identity = (boundary: PhysicalBoundary) => {
  const row = verifyOrderTransaction(boundary.evidence); return `${boundary.evidence.account}:${row.tx.lt}:${row.hash}`;
};
/** Membership candidates and original physical boundaries only. This service
 * never converts receipt status, counters or logs into a cash conclusion. Receipt
 * witnesses come from the hub's replay kept for this store, which a request extends
 * by the hub's transactions since the previous request; the request's own source-wallet
 * transaction is the exact dispatch the web names, and every other row is reached
 * from the operation's own messages at the block that holds them. */
export async function collectT3OperationEvidence(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore,
  parsed: ReturnType<typeof readT3OperationRequest>, signal?: AbortSignal): Promise<CurrentT3OperationEvidence> {
  const { request } = parsed, deposits = t3DepositRequests(parsed), limits = T3_EVIDENCE_LIMITS;
  if (`ton:${source.network}` !== manifest.network) throw new T3EvidenceError(503, 'upstream_unavailable');
  const head = await source.head({ signal }); assertFreshHeadTime(head.utime);
  const binding = await deriveT3RedemptionBinding(manifest, source, { at: head, signal });
  if (!binding) throw new T3EvidenceError(503, 'upstream_unavailable');
  const reader = createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: limits.newTransactions });
  const hubState = await reader.current(binding.hub);
  const pairRecordCode = request.kind === 'pair' ? manifest.templates.T3HubRecord : undefined;
  if (!hubState.codeBoc || !hubState.dataBoc || orderCell(hubState.codeBoc).hash().toString('hex') !== binding.hubCodeHash
    || (pairRecordCode ? readHubFields(hubState.dataBoc, true) : readCurrentT3Hub(hubState.dataBoc)).configHash !== binding.configHash) throw new T3EvidenceError(503, 'upstream_unavailable');
  const response: CurrentT3OperationEvidence = { schema: 'tonswap-t3-operation-evidence-v1', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash,
    asOf: { masterchainSeqno: head.seqno, unixTime: head.utime, blockRootHash: head.rootHashHex },
    request: { kind: request.kind, owner: request.owner, bodyHash: request.bodyHash }, coverage: { complete: false, gaps: [] },
    hub: { address: binding.hub, codeBoc: hubState.codeBoc, dataBoc: hubState.dataBoc }, receipts: [], transactions: [] };
  const gaps = response.coverage.gaps;
  const finish = () => {
    assertFreshHeadTime(head.utime); signal?.throwIfAborted();
    const unique = new Map(gaps.map(gap => [JSON.stringify(gap), gap])); response.coverage.gaps = [...unique.values()];
    response.coverage.complete = response.coverage.gaps.length === 0;
    // Returned whole or refused with evidence_too_large (see evidenceSize.ts), never truncated.
    if (evidenceAnswerBytes(response) > limits.responseBytes) throw new T3EvidenceError(422, 'evidence_too_large');
    return response;
  };
  const tokens = manifest.tokens.map(token => ({ master: token.root, masterCodeHash: token.masterCodeHash, walletCodeHash: token.walletCodeHash }));
  for (const { request: deposit } of deposits) {
    const sourceRoot = deposit.kind !== 'redeem' ? deposit.collateralRoot : binding.hub;
    const sourceAddress = deposit.kind !== 'redeem' ? deposit.sourceWallet : deposit.wallet;
    const selectedWallet = await createJettonWalletReader({ source, tokens }).wallet(sourceRoot, deposit.owner, { at: head, signal });
    if (selectedWallet.status === 'unavailable') throw new T3EvidenceError(503, 'upstream_unavailable');
    if (selectedWallet.wallet !== sourceAddress) throw new T3EvidenceError(400, 'bad_request');
  }
  const current = { seqno: head.seqno, state: hubState };
  const scope = `t3-receipts|${binding.hub}|${binding.hubCodeHash}|${binding.configHash}`;
  const index = pairRecordCode ? undefined : accountReplays(store);
  const indexed = await index?.at(scope, binding.hub,
    () => new CurrentT3ReceiptReplay(binding), reader, current, async replay => {
      replay.settle(current);
      const candidates: CurrentT3ReceiptCandidate[] = [];
      for (const { request: deposit, intent } of deposits) {
        const slot = deposit.kind === 'redeem' ? 3 : deposit.input;
        candidates.push(...await replay.selected(slot, deposit.owner, deposit.queryId, deposit.amountRaw, intent, limits.receiptCandidates + 1));
      }
      const receipts = candidates.slice(0, limits.receiptCandidates);
      const emitters = [];
      for (const receipt of receipts) emitters.push(await replay.firstEmitters(receipt.slot, BigInt(receipt.key)));
      return { receipts, emitters, generation: replay.generation, through: replay.last!.lt,
        overflow: candidates.length > limits.receiptCandidates };
    }, signal);
  if (indexed && !indexed.replay) { gaps.push(...indexed.gaps); return finish(); }
  const replay = indexed?.replay;
  if (replay?.overflow) gaps.push({ code: 'receipt_candidate_limit', account: binding.hub });
  if (replay) response.receipts = replay.receipts;
  const pending: PhysicalBoundary[] = [], selected = new Map<string, PhysicalBoundary>(), origins: PhysicalBoundary[] = [];
  for (const { request: deposit, body } of deposits) {
    const sourceAddress = deposit.kind !== 'redeem' ? deposit.sourceWallet : deposit.wallet;
    // A paired side whose transfer the web has not proven yet has no origin; its other side still collects.
    if (!deposit.dispatch) { if (deposit.kind !== 'pair' && deposit.kind !== 'swap') gaps.push({ code: 'original_request_unobserved', account: sourceAddress }); continue; }
    const isOrigin = (boundary: PhysicalBoundary) => {
      const row = verifyOrderTransaction(boundary.evidence); if (!row.incoming) return false;
      if (row.tx.lt.toString() !== deposit.dispatch?.lt || row.hash !== deposit.dispatch?.hash) return false;
      const message = loadMessage(row.incoming.beginParse());
      return message.info.type === 'internal' && message.info.src.toRawString() === deposit.owner && !message.info.bounced
        && message.body.equals(body) && (deposit.kind === 'redeem' || message.info.value.coins.toString() === deposit.valueNano);
    };
    // The web names the exact source-wallet transaction of the request; it is proven at its own block, so the
    // source wallet's later traffic is never read.
    try {
      const origin = await reader.exact(sourceAddress, deposit.dispatch.lt, deposit.dispatch.hash);
      if (isOrigin(origin)) { origins.push(origin); pending.push(origin); continue; }
    } catch (error) { if (signal?.aborted) throw error; }
    gaps.push({ code: 'original_request_unobserved', account: sourceAddress });
  }
  if (!origins.length) return finish();
  if (request.kind === 'pair' || request.kind === 'swap') {
    // New basket operations bind each original source hop to the full original
    // owner message. Query IDs or notification receipts are never that authority.
    for (const origin of origins) {
      try {
        const owner = await reader.sender(request.owner, origin);
        if (verifyOrderTransaction(owner.evidence).tx.lt < verifyOrderTransaction(origin.evidence).tx.lt) { selected.set(identity(owner), owner); continue; }
      } catch (error) { if (signal?.aborted) throw error; }
      gaps.push({ code: 'original_owner_dispatch_unavailable', account: request.owner });
    }
  }
  const enqueued = new Set(pending.map(identity));
  if (replay && index) {
    for (const [i, candidate] of response.receipts.entries()) {
      // Emitters are immutable. Pin both the generation and the upper LT so an
      // extension during the operation cannot add a future emitter to this head.
      let after: string | null = null, found = false;
      do {
        signal?.throwIfAborted();
        const batch: Awaited<ReturnType<typeof CurrentT3ReceiptReplay.emitters>> = after === null ? replay.emitters[i]
          : await index.readView(scope, binding.hub, replay.generation,
            page => CurrentT3ReceiptReplay.emitters(page, candidate.slot, BigInt(candidate.key), after, replay.through)).catch(() => {
              signal?.throwIfAborted(); throw new T3EvidenceError(503, 'upstream_unavailable');
            });
        for (const { lt, hash } of batch.selected) {
          found = true;
          try {
            const row = await reader.exact(binding.hub, lt, hash), id = identity(row);
            // The first distinct excess row triggers the existing FIFO limit.
            // Later original lookups can still contribute their usual gaps.
            if (!enqueued.has(id) && !selected.has(id) && enqueued.size <= limits.relatedTransactions) { enqueued.add(id); pending.push(row); }
          } catch (error) { if (signal?.aborted) throw error; gaps.push({ code: 'receipt_transaction_unavailable', account: binding.hub, lt }); }
        }
        after = batch.after;
      } while (after);
      if (!found) gaps.push({ code: 'receipt_transaction_unavailable', account: binding.hub });
    }
  }
  const openings = new Map<number, PairCreditOpening>();
  const collectPending = async () => {
    while (pending.length) {
      signal?.throwIfAborted(); const boundary = pending.shift()!, id = identity(boundary); if (selected.has(id)) continue;
      if (selected.size >= limits.relatedTransactions) { gaps.push({ code: 'related_transaction_limit', account: boundary.evidence.account }); break; }
      selected.set(id, boundary);
      for (const raw of verifyOrderTransaction(boundary.evidence).outgoing.values()) {
        const message = loadMessage(raw.beginParse()); if (message.info.type !== 'internal') continue;
        const account = message.info.dest.toRawString();
        if (message.info.dest.workChain !== 0) { gaps.push({ code: 'related_workchain_unavailable', account }); continue; }
        // Every account, shared or the person's own, is reached at the block that holds the message.
        try {
          const child = await reader.consumer(account, raw, boundary);
          pending.push(child);
          if (pairRecordCode) {
            const opening = matchPairCreditOpening(child, boundary, binding, pairRecordCode, deposits);
            if (opening && !openings.has(opening.slot)) openings.set(opening.slot, opening);
          }
        }
        catch (error) {
          if (signal?.aborted) throw error;
          gaps.push(error instanceof PhysicalLookupGap ? { code: error.code, account, lt: message.info.createdLt.toString() }
            : { code: 'related_account_unavailable', account });
        }
      }
    }
  };
  await collectPending();
  if (openings.size === 2 && selected.size < limits.relatedTransactions) {
    const actions = await findRecordPairActions(reader, openings, request.owner, limits.relatedTransactions - selected.size, gaps, signal);
    for (const { owner, action } of actions) {
      if (selected.size >= limits.relatedTransactions) {
        gaps.push({ code: 'related_transaction_limit', account: owner.evidence.account });
        break;
      }
      selected.set(identity(owner), owner);
      pending.push(action);
    }
    await collectPending();
  }
  response.transactions = [...selected.values()].sort((a, b) => a.evidence.account.localeCompare(b.evidence.account)
    || (verifyOrderTransaction(a.evidence).tx.lt < verifyOrderTransaction(b.evidence).tx.lt ? -1 : 1)).map(row => row.evidence);
  return finish();
}

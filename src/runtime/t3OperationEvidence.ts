import { loadMessage } from '@ton/core';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
import type { ChainSource } from '../data/dataSource';
import { assertFreshHeadTime } from '../data/freshHead';
import { createJettonWalletReader } from '../data/jettonWallet';
import { deriveT3RedemptionBinding } from '../ledger/runtimeT3Binding';
import { readT3Hub } from '../ledger/currentT3State';
import { matchCreditRecordOpening, findRecordCreditActions, type CreditRecordOpening } from './t3CreditRecordEvidence';
import { orderCell, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { createPhysicalEvidenceReader, PhysicalLookupGap, type PhysicalBoundary, type PhysicalEvidenceStore, type PhysicalGap } from './physicalEvidence';
import { T3EvidenceError, t3DepositRequests, type readT3OperationRequest } from './t3OperationRequest';
import { EVIDENCE_ANSWER_BYTES, evidenceAnswerBytes } from './evidenceSize';

export const T3_EVIDENCE_LIMITS = Object.freeze({ relatedTransactions: 256, responseBytes: EVIDENCE_ANSWER_BYTES,
  newTransactions: 64, relatedAccounts: 16 });
export type CurrentT3OperationEvidence = { schema: 'tonswap-t3-operation-evidence-v1'; releaseId: string; manifestHash: string;
  asOf: { masterchainSeqno: number; unixTime: number; blockRootHash: string };
  request: { kind: 'mint' | 'pair' | 'swap' | 'redeem'; owner: string; bodyHash: string }; coverage: { complete: boolean; gaps: PhysicalGap[] };
  hub: { address: string; codeBoc: string; dataBoc: string }; transactions: OrderTransactionEvidence[] };
const identity = (boundary: PhysicalBoundary) => {
  const row = verifyOrderTransaction(boundary.evidence); return `${boundary.evidence.account}:${row.tx.lt}:${row.hash}`;
};
/** Return the original messages and account transitions for the named wallet dispatches. The hub keeps no
 * receipts: a deposit opens its own credit record account, whose bounded history identifies later owner
 * commands and their settlement messages. */
export async function collectT3OperationEvidence(manifest: RuntimeReleaseManifest, source: ChainSource, store: PhysicalEvidenceStore,
  parsed: ReturnType<typeof readT3OperationRequest>, signal?: AbortSignal): Promise<CurrentT3OperationEvidence> {
  const { request } = parsed, deposits = t3DepositRequests(parsed), limits = T3_EVIDENCE_LIMITS;
  if (`ton:${source.network}` !== manifest.network) throw new T3EvidenceError(503, 'upstream_unavailable');
  const head = await source.head({ signal }); assertFreshHeadTime(head.utime);
  const binding = await deriveT3RedemptionBinding(manifest, source, { at: head, signal });
  if (!binding) throw new T3EvidenceError(503, 'upstream_unavailable');
  const reader = createPhysicalEvidenceReader(source, store, head, { signal, newTransactions: limits.newTransactions });
  const hubState = await reader.current(binding.hub);
  if (!hubState.codeBoc || !hubState.dataBoc || orderCell(hubState.codeBoc).hash().toString('hex') !== binding.hubCodeHash
    || readT3Hub(hubState.dataBoc).configHash !== binding.configHash) throw new T3EvidenceError(503, 'upstream_unavailable');
  const response: CurrentT3OperationEvidence = { schema: 'tonswap-t3-operation-evidence-v1', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash,
    asOf: { masterchainSeqno: head.seqno, unixTime: head.utime, blockRootHash: head.rootHashHex },
    request: { kind: request.kind, owner: request.owner, bodyHash: request.bodyHash }, coverage: { complete: false, gaps: [] },
    hub: { address: binding.hub, codeBoc: hubState.codeBoc, dataBoc: hubState.dataBoc }, transactions: [] };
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
  // Each original source hop is bound to the full original owner message. Query IDs or notification
  // receipts are never that authority.
  for (const origin of origins) {
    try {
      const owner = await reader.sender(request.owner, origin);
      if (verifyOrderTransaction(owner.evidence).tx.lt < verifyOrderTransaction(origin.evidence).tx.lt) { selected.set(identity(owner), owner); continue; }
    } catch (error) { if (signal?.aborted) throw error; }
    gaps.push({ code: 'original_owner_dispatch_unavailable', account: request.owner });
  }
  const openings = new Map<number, CreditRecordOpening>();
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
          const opening = matchCreditRecordOpening(child, boundary, binding, deposits);
          if (opening && !openings.has(opening.slot)) openings.set(opening.slot, opening);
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
  if (openings.size > 0 && selected.size < limits.relatedTransactions) {
    const actions = await findRecordCreditActions(reader, openings, request.owner, limits.relatedTransactions - selected.size, gaps, signal);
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

import { Address, beginCell, contractAddress } from '@ton/core';
import type { LedgerT3RedemptionBinding } from '../ledger/bindings';
import { verifyOrderTransaction } from '../orders/evidence';
import type { createPhysicalEvidenceReader, PhysicalBoundary, PhysicalGap } from './physicalEvidence';
import type { t3DepositRequests } from './t3OperationRequest';

const OPEN_CREDIT = 0x5433594f;
const PAIR_CREDITS = 0x54335950;
const CREDIT_LEG = 4;

export type PairCreditOpening = { slot: number; key: bigint; boundary: PhysicalBoundary };

/** Only a successful opening reached from the original deposit can select a child history. */
export function matchPairCreditOpening(boundary: PhysicalBoundary, parent: PhysicalBoundary, binding: LedgerT3RedemptionBinding, codeHash: string,
  deposits: ReturnType<typeof t3DepositRequests>): PairCreditOpening | undefined {
  if (parent.evidence.account !== binding.hub) return;
  const row = verifyOrderTransaction(boundary.evidence);
  const message = row.tx.inMessage;
  if (!row.succeeded || message?.info.type !== 'internal' || message.info.bounced
    || message.info.src.toRawString() !== binding.hub || message.body.isExotic
    || message.body.bits.length !== 98 || message.body.refs.length !== 1) return;
  const payload = message.body.beginParse();
  if (payload.loadUint(32) !== OPEN_CREDIT) return;
  const slot = payload.loadUint(2), key = payload.loadUintBig(64), credit = payload.loadRef();
  const hub = verifyOrderTransaction(parent.evidence), notification = hub.tx.inMessage;
  const route = binding.reserveRoutes.find(reserve => reserve.slot === slot);
  if (!hub.succeeded || notification?.info.type !== 'internal' || notification.info.bounced
    || notification.info.src.toRawString() !== route?.vault || notification.info.createdLt - 1n !== key
    || notification.body.isExotic || notification.body.bits.length < 32
    || notification.body.beginParse().loadUint(32) !== 0x7362d09c) return;
  const side = deposits.find(({ request }) => request.kind === 'pair' && request.input === slot && request.dispatch);
  if (!side) return;
  const state = row.after.account?.storage.state;
  if (state?.type !== 'active' || !state.state.code || state.state.code.hash().toString('hex') !== codeHash) return;
  const hubAddress = message.info.src;
  const initial = beginCell().storeAddress(hubAddress).storeUint(slot, 2).storeUint(key, 64)
    .storeUint(CREDIT_LEG, 3).storeUint(0, 2).storeUint(0, 64).storeUint(0, 32).storeMaybeRef(null).endCell();
  if (contractAddress(0, { code: state.state.code, data: initial }).toRawString() !== boundary.evidence.account) return;
  const expected = beginCell().storeAddress(Address.parse(side.request.owner)).storeUint(BigInt(side.request.queryId), 64)
    .storeCoins(BigInt(side.request.amountRaw)).storeRef(side.intent).endCell();
  if (credit.equals(expected)) return { slot, key, boundary };
}

/** Follow later owner commands only on the two authenticated credits. Verify the exact
 * original sender message before tracing settlement, even if the owner's wallet is busy. */
export async function findRecordPairActions(reader: ReturnType<typeof createPhysicalEvidenceReader>,
  openings: ReadonlyMap<number, PairCreditOpening>, owner: string, limit: number, gaps: PhysicalGap[], signal?: AbortSignal) {
  const actions: { owner: PhysicalBoundary; action: PhysicalBoundary }[] = [];
  let remaining = limit;
  for (const opening of openings.values()) {
    const account = opening.boundary.evidence.account;
    const partner = openings.get(1 - opening.slot);
    if (!partner) continue;
    const openHash = verifyOrderTransaction(opening.boundary.evidence).hash;
    const pair = beginCell().storeUint(PAIR_CREDITS, 32).storeUint(partner.key, 64).endCell();
    try {
      const history = await reader.history(account, await reader.current(account), remaining,
        row => verifyOrderTransaction(row.evidence).hash === openHash);
      remaining -= history.rows.length;
      gaps.push(...history.gaps);
      if (!history.rows.some(row => verifyOrderTransaction(row.evidence).hash === openHash)) {
        gaps.push({ code: 'pair_credit_history_unavailable', account });
        continue;
      }
      for (const action of history.rows) {
        const message = verifyOrderTransaction(action.evidence).tx.inMessage;
        if (message?.info.type !== 'internal' || message.info.bounced
          || message.info.src.toRawString() !== owner || !message.body.equals(pair)) continue;
        try {
          actions.push({ owner: await reader.sender(owner, action), action });
        } catch {
          signal?.throwIfAborted();
          gaps.push({ code: 'original_owner_dispatch_unavailable', account: owner });
        }
      }
    } catch {
      signal?.throwIfAborted();
      gaps.push({ code: 'pair_credit_history_unavailable', account });
    }
  }
  return actions;
}

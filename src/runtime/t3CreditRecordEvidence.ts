import { Address, beginCell, Cell, contractAddress } from '@ton/core';
import type { LedgerT3RedemptionBinding } from '../ledger/bindings';
import { verifyOrderTransaction } from '../orders/evidence';
import type { createPhysicalEvidenceReader, PhysicalBoundary, PhysicalGap } from './physicalEvidence';
import type { t3DepositRequests } from './t3OperationRequest';
import { t3RecordOpening } from '../ledger/currentT3Wire';

const PAIR_CREDITS = 0x54335950;
const REFUND_CREDIT = 0x54335944;
const CREDIT_LEG = 4;

export type CreditRecordOpening = { slot: number; key: bigint; boundary: PhysicalBoundary };

/** Only a successful opening reached from the original deposit can select a child history. */
export function matchCreditRecordOpening(boundary: PhysicalBoundary, parent: PhysicalBoundary, binding: LedgerT3RedemptionBinding,
  deposits: ReturnType<typeof t3DepositRequests>): CreditRecordOpening | undefined {
  if (parent.evidence.account !== binding.hub) return;
  const row = verifyOrderTransaction(boundary.evidence);
  const message = row.tx.inMessage;
  if (!row.succeeded || message?.info.type !== 'internal' || message.info.bounced
    || message.info.src.toRawString() !== binding.hub) return;
  // The opening its notification makes is the one that counted the deposit; a reopening comes from a certificate.
  const opening = t3RecordOpening(message.body);
  if (!opening?.counted) return;
  const { slot, key, credit } = opening;
  const hub = verifyOrderTransaction(parent.evidence), notification = hub.tx.inMessage;
  const route = binding.reserveRoutes.find(reserve => reserve.slot === slot);
  // The hub dates the opening with its own transaction's time, which the message carries as its creation time.
  if (opening.sentAt !== hub.tx.now || message.info.createdAt !== hub.tx.now) return;
  if (!hub.succeeded || notification?.info.type !== 'internal' || notification.info.bounced
    || notification.info.src.toRawString() !== route?.vault || notification.info.createdLt - 1n !== key
    || notification.body.isExotic || notification.body.bits.length < 32
    || notification.body.beginParse().loadUint(32) !== 0x7362d09c) return;
  const side = deposits.find(({ request }) => request.kind !== 'redeem' && request.input === slot && request.dispatch);
  if (!side) return;
  const state = row.after.account?.storage.state;
  if (state?.type !== 'active' || !state.state.code || state.state.code.hash().toString('hex') !== binding.hubRecordHash) return;
  const hubAddress = message.info.src;
  const initial = beginCell().storeAddress(hubAddress).storeUint(slot, 2).storeUint(key, 64)
    .storeUint(CREDIT_LEG, 3).storeUint(0, 2).storeUint(0, 64).storeUint(0, 32).storeMaybeRef(null).endCell();
  if (contractAddress(0, { code: state.state.code, data: initial }).toRawString() !== boundary.evidence.account) return;
  const expected = beginCell().storeAddress(Address.parse(side.request.owner)).storeUint(BigInt(side.request.queryId), 64)
    .storeCoins(BigInt(side.request.amountRaw)).storeRef(side.intent).endCell();
  if (credit.equals(expected)) return { slot, key, boundary };
}

/** A refund carries exactly one recipient. A pair command names the other original credit. */
function matchesCreditAction(body: Cell, partnerKey: bigint | undefined): boolean {
  if (body.isExotic || body.bits.length < 32 || body.refs.length) return false;
  const payload = body.beginParse();
  const op = payload.loadUint(32);
  if (op === PAIR_CREDITS) {
    return partnerKey !== undefined && payload.remainingBits === 64 && payload.loadUintBig(64) === partnerKey;
  }
  if (op !== REFUND_CREDIT) return false;
  try {
    const recipient = payload.loadAddress();
    payload.endParse();
    return beginCell().storeUint(REFUND_CREDIT, 32).storeAddress(recipient).endCell().equals(body);
  } catch {
    return false;
  }
}

/** Follow owner commands on the original credit accounts. Verify the sender's outgoing
 * message before gathering settlement, including refunds of a single unpaired deposit. */
export async function findRecordCreditActions(reader: ReturnType<typeof createPhysicalEvidenceReader>,
  openings: ReadonlyMap<number, CreditRecordOpening>, owner: string, limit: number, gaps: PhysicalGap[], signal?: AbortSignal) {
  const actions: { owner: PhysicalBoundary; action: PhysicalBoundary }[] = [];
  let remaining = limit;
  for (const opening of openings.values()) {
    const account = opening.boundary.evidence.account;
    const partner = openings.get(1 - opening.slot);
    const openHash = verifyOrderTransaction(opening.boundary.evidence).hash;
    try {
      const history = await reader.history(account, await reader.current(account), remaining,
        row => verifyOrderTransaction(row.evidence).hash === openHash);
      remaining -= history.rows.length;
      gaps.push(...history.gaps);
      if (!history.rows.some(row => verifyOrderTransaction(row.evidence).hash === openHash)) {
        gaps.push({ code: 'credit_record_history_unavailable', account });
        continue;
      }
      for (const action of history.rows) {
        const message = verifyOrderTransaction(action.evidence).tx.inMessage;
        if (message?.info.type !== 'internal' || message.info.bounced
          || message.info.src.toRawString() !== owner || !matchesCreditAction(message.body, partner?.key)) continue;
        try {
          actions.push({ owner: await reader.sender(owner, action), action });
        } catch {
          signal?.throwIfAborted();
          gaps.push({ code: 'original_owner_dispatch_unavailable', account: owner });
        }
      }
    } catch {
      signal?.throwIfAborted();
      gaps.push({ code: 'credit_record_history_unavailable', account });
    }
  }
  return actions;
}

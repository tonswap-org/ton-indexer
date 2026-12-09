import { Address, beginCell, Cell } from '@ton/core';
import { productRecoveryChild } from '../ledger/currentRecoveryPayments';
import { readCurrentRecordT3Wallet, readCurrentT3RecordState } from '../ledger/currentT3State';
import { t3Attempt, t3DeliveryForWallet } from '../ledger/currentT3Wire';
import { activeOrderAccount, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { boundaryTransaction, canonicalPhysicalMessage, type PhysicalBoundary } from './physicalEvidence';

export type OrderRecordClaimEvidence = {
  account: string; codeBoc: string; dataBoc: string; attemptBoc: string;
  orderTransaction: OrderTransactionEvidence; transferTransaction: OrderTransactionEvidence;
};
type Account = { address: string; codeBoc: string; dataBoc: string };

function check(condition: unknown): asserts condition {
  if (!condition) throw Error('Unverified order transfer record');
}

export async function orderAccountClaims(options: {
  wallet: string; order: string; hub: string; walletCode: string; proofCode: string; recordCode: string;
  walletHistory: PhysicalBoundary[]; orderHistory: PhysicalBoundary[]; limit: number;
  account: (address: string) => Promise<Account>;
}): Promise<OrderRecordClaimEvidence[]> {
  const { wallet, order, walletCode } = options;
  const records = new Map<string, Map<bigint, Cell>>();
  const debits = new Map(options.walletHistory.map(row => {
    const tx = verifyOrderTransaction(row.evidence);
    return [tx.tx.lt, { row, tx }] as const;
  }));
  for (const { tx } of debits.values()) {
    if (!tx.succeeded) continue;
    for (const message of tx.tx.outMessages.values()) {
      const child = productRecoveryChild(message, [], [wallet], undefined, options.recordCode, order);
      if (!child) continue;
      const body = message.body.beginParse();
      body.skip(32);
      const cell = body.loadRef(), attempt = t3Attempt(cell, true);
      check(attempt.owner === order && !attempt.burn);
      const attempts = records.get(child.account) ?? new Map<bigint, Cell>();
      const prior = attempts.get(attempt.attempt);
      check(!prior || prior.equals(cell));
      attempts.set(attempt.attempt, cell);
      records.set(child.account, attempts);
      check(records.size <= options.limit);
    }
  }

  const orderHistory = options.orderHistory.map(row => ({ row, tx: verifyOrderTransaction(row.evidence) }));
  const claims: OrderRecordClaimEvidence[] = [];
  for (const [address, attempts] of records) {
    const child = await options.account(address);
    const state = readCurrentT3RecordState(child.dataBoc);
    check(state.wallet === wallet);
    if (state.phase !== 1 || state.number === (1n << 64n) - 1n) continue;
    const cell = attempts.get(state.number);
    check(cell);
    const attempt = t3Attempt(cell, true);
    check(attempt.id === state.id && attempt.originLt === state.originLt &&
      BigInt('0x' + cell.refs[0].hash().toString('hex')) === state.terms);

    const debit = debits.get(state.originLt);
    check(debit?.tx.succeeded && debit.tx.incoming);
    const incoming = canonicalPhysicalMessage(debit.tx.incoming);
    const emitters = orderHistory.filter(({ tx }) => tx.succeeded && tx.tx.lt < debit.tx.tx.lt &&
      tx.tx.now <= debit.tx.tx.now && tx.outgoing.values().some(out => canonicalPhysicalMessage(out).equals(incoming)));
    const message = debit.tx.tx.inMessage;
    check(emitters.length === 1 && message?.info.type === 'internal' && !message.info.bounced &&
      message.info.src.toRawString() === order && message.info.dest.toRawString() === wallet);
    const originals = boundaryTransaction(debit.row).outMessages.map(raw => t3DeliveryForWallet(raw, true))
      .filter(first => first && first.id === state.id && first.originLt === state.originLt && first.attempt === 0n);
    check(originals.length === 1);
    const first = originals[0]!;
    check(first.sentAt === debit.tx.tx.now && first.owner === order && !first.burn && first.amount === attempt.amount &&
      first.cell.refs[0].refs[0].equals(cell.refs[0].refs[0]));
    if (state.number === 0n) check(first.cell.equals(cell));

    const body = message.body.beginParse();
    check(body.loadUint(32) === 0x0f8a7ea5 && body.loadUintBig(64) === first.queryId && body.loadCoins() === first.amount);
    check(body.loadAddress().equals(Address.parse(first.recipient)) && (body.loadMaybeAddress()?.toRawString() ?? null) === first.response);
    const custom = body.loadMaybeRef();
    check((custom === null) === (first.customPayload === null) && (!custom || custom.equals(first.customPayload!)) &&
      body.loadCoins() === first.forwardValue && beginCell().storeSlice(body).endCell().equals(first.forwardPayload));

    const before = readCurrentRecordT3Wallet(activeOrderAccount(debit.tx.before, walletCode).data);
    const after = readCurrentRecordT3Wallet(activeOrderAccount(debit.tx.after, walletCode).data);
    for (const holder of [before, after]) {
      check(holder.owner === order && holder.master === options.hub && holder.proofCodeHash === options.proofCode);
    }
    check(before.nextId === state.id && after.nextId === state.id + 1n && before.balance - after.balance === attempt.amount);
    claims.push({ account: address, codeBoc: child.codeBoc, dataBoc: child.dataBoc, attemptBoc: cell.toBoc().toString('base64'),
      orderTransaction: emitters[0].row.evidence, transferTransaction: debit.row.evidence });
  }
  return claims;
}

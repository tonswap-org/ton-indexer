import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { currentDlmmFixtureBinding, currentDlmmHistoryOriginals } from './support/currentDlmmFixture';
import { currentDlmmProjectionFixture } from './support/currentDlmmProjectionFixture';
import { decodeCurrentDlmmOperations } from '../ledger/currentDlmmEconomics';
import { beginCell, Cell, loadTransaction, storeShardAccount, storeTransaction, type Transaction } from '@ton/core';
import { orderShard, type OrderTransactionEvidence } from '../orders/evidence';
import { inspectPoolOperation } from '../ledger/currentDlmmProof';
import { currentDlmmPoolBinding, verifyCurrentT3Transaction, verifySpotMessageLink } from '../ledger/currentDlmmPhysical';
import { projectOwnerLedger } from '../ledger/project';

// A plain withdrawal and a refused add on each side, each from its complete original native history (setup, owner,
// wallets, pool and Hub), projected by the ordinary owner ledger: exact physical T3/X cash, confirmed settlement, and
// no confirmed settlement without the archive.
const expected: Record<string, { kind: string; event: string; outcome: string; refund: boolean }> = {
  'remove-default.json': { kind: 'remove', event: 'lp_withdraw', outcome: 'delivered', refund: false },
  'add-refused-0-default.json': { kind: 'add', event: 'lp_deposit', outcome: 'refunded', refund: true },
  'add-refused-1-default.json': { kind: 'add', event: 'lp_deposit', outcome: 'refunded', refund: true },
};
/** The jetton wallets the operation's own evidence moved cash through (owner and pool sides). */
const operation0Wallets = (c: any): string[] => [...new Set<string>(c.transactions.map((t: any) => t.account))].filter(a => a !== c.request.owner && a !== c.request.pool);
/** Synthetic dispatch/receipt pair. Retain the original account commitments and leave out the wallet credits. */
function checkZeroQueryRemoval(c: ReturnType<typeof currentDlmmHistoryOriginals>[number]) {
  const evidence: OrderTransactionEvidence[] = c.transactions;
  const origin = evidence.find(row => verifyCurrentT3Transaction(row).hash === c.request.dispatch.hash)!;
  const sent = verifyCurrentT3Transaction(origin);
  const received = evidence.find(row => row.account === c.request.pool && verifySpotMessageLink(sent, verifyCurrentT3Transaction(row)))!;
  const message = sent.tx.outMessages.get(0)!;
  const slice = message.body.beginParse(), op = slice.loadUint(32);
  slice.skip(64);
  const body = beginCell().storeUint(op, 32).storeUint(0, 64).storeSlice(slice).endCell();

  function replaceMessage(row: OrderTransactionEvidence, change: (tx: Transaction) => void) {
    const tx = loadTransaction(Cell.fromBase64(row.transactionBoc).beginParse());
    change(tx);
    const cell = beginCell().store(storeTransaction(tx)).endCell();
    const after = orderShard(row.afterShardAccountBoc, row.account).shard;
    after.lastTransactionHash = BigInt('0x' + cell.hash().toString('hex'));
    return { ...row, transactionBoc: cell.toBoc().toString('base64'),
      afterShardAccountBoc: beginCell().store(storeShardAccount(after)).endCell().toBoc().toString('base64') };
  }
  const sender = replaceMessage(origin, tx => tx.outMessages.set(0, { ...message, body }));
  const receiver = replaceMessage(received, tx => { tx.inMessage = { ...tx.inMessage!, body }; });
  const binding = currentDlmmFixtureBinding(c);
  const [operation] = decodeCurrentDlmmOperations(c.request.owner, binding, [sender, receiver]);
  assert(operation, 'retain the original withdrawal request with query ID zero');
  assert(operation.request.kind === 'remove');
  assert.equal(operation.request.queryId, '0');
  assert.equal(operation.request.bodyHash, body.hash().toString('hex'));
  assert.equal(operation.economics.outcome, 'unresolved');
  assert.deepEqual(operation.economics.cash, []);
  const pool = currentDlmmPoolBinding(binding, c.request.pool, c.request.owner, 0);
  assert.equal(inspectPoolOperation(operation.request, pool, []).status, 'pending', 'a zero ID is valid while evidence is missing');
}

async function main() {
  const cases = currentDlmmHistoryOriginals();
  checkZeroQueryRemoval(cases.find(c => c.file === 'remove-default.json'));
  assert.deepEqual(cases.map(c => c.file).sort(), Object.keys(expected).sort());
  for (const c of cases) {
    const want = expected[c.file], binding = currentDlmmFixtureBinding(c), pool = binding.pools[0];
    const accounts = new Set(c.completeTransactions.map((t: any) => t.account));
    // The owner, the pool, the T3 Hub (the T3 root) and the operation's wallets each keep their own history.
    for (const account of [c.request.owner, c.request.pool, pool.t3.root, ...operation0Wallets(c)]) assert(accounts.has(account), `${c.file}: no history of ${account}`);
    const input = currentDlmmProjectionFixture({ binding, request: c.request, transactions: c.completeTransactions });
    const operation = decodeCurrentDlmmOperations(c.request.owner, binding, c.completeTransactions).find(o => o.request.dispatch.hash === c.request.dispatch.hash);
    assert(operation, c.file); const e = operation.economics;
    assert.equal(e.kind, want.kind); assert.equal(e.outcome, want.outcome);
    if (want.refund) { assert.equal(BigInt(e.paidOutT3Raw) + BigInt(e.paidOutXRaw), BigInt(e.paidInRaw)); assert.deepEqual(e.shares, []); }
    const result = await projectOwnerLedger(input), event = result.events.find(x => x.settlement?.currentDlmm?.dispatch.hash === c.request.dispatch.hash);
    assert(event, JSON.stringify(result.events.map(x => ({ kind: x.kind, issues: x.issues }))));
    assert.equal(event.kind, want.event);
    const total = (root: string) => event.movements.filter(m => m.asset.master === root && m.direction === 'in'
      && (m.evidence.kind === 'jetton_internal_transfer' || m.evidence.kind === 'jetton_transfer')).reduce((n, m) => n + BigInt(m.amountRaw ?? 0), 0n).toString();
    assert.equal(total(pool.t3.root), e.paidOutT3Raw); assert.equal(total(pool.x.root), e.paidOutXRaw);
    assert.equal(event.settlement!.status, 'confirmed', JSON.stringify(event.issues)); assert(!event.issues.includes('multiple_protocol_operations_grouped'));
    const noArchive = await projectOwnerLedger({ ...input, stateAt: async () => null });
    assert(!noArchive.events.some(x => x.settlement?.currentDlmm && x.settlement.status === 'confirmed'));
    console.log(c.file, event.kind, e.outcome, createHash('sha256').update(JSON.stringify(c.completeTransactions)).digest('hex').slice(0, 12));
  }
  console.log('Current DLMM full histories: a plain withdrawal and both refused adds settle with exact physical T3/X cash; no archive, no confirmation.');
}
void main().catch(e => { console.error(e); process.exitCode = 1; });

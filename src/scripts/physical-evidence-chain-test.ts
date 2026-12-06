import assert from 'node:assert/strict';
import { beginCell } from '@ton/core';
import { fixtureHead } from './support/chainFixture';
import { fakeChainSource } from './support/fakeChainSource';
import { currentOwedFixture } from './support/currentOwedFixture';
import { adoptVerifiedOrderTransaction, orderCell, verifiedOrderTransaction, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { boundaryState, createPhysicalEvidenceReader, type PhysicalEvidenceStore } from '../runtime/physicalEvidence';
import { PostgresOrderStore } from '../runtime/orderStore';
import type { LedgerSqlPool } from '../ledger/store';

/** Read-ahead and verification reuse change how often a history walk reads and parses its retained
 * originals, never which rows it serves, where it stops, or which gap it reports. */
async function main() {
  // Parsed cells: one exact canonical BOC text yields one immutable cell; rejected text never enters.
  const boc = beginCell().storeUint(7, 8).storeRef(beginCell().storeUint(1, 1).endCell()).endCell().toBoc().toString('base64');
  assert.equal(orderCell(boc), orderCell(boc), 'one canonical BOC text parses once');
  assert.equal(orderCell(boc).hash().toString('hex'), beginCell().storeUint(7, 8).storeRef(beginCell().storeUint(1, 1).endCell()).endCell().hash().toString('hex'));
  const noncanonical = `${boc.slice(0, -1)}${boc.endsWith('=') ? '' : '='}`;
  for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => orderCell(noncanonical), /noncanonical BOC|ordinary single-root/);
  const twoRoots = Buffer.concat([Buffer.alloc(0)]).toString('base64');
  for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => orderCell(twoRoots));

  const fixture = currentOwedFixture();
  const original = [...fixture.cases()].find(c => c.file === 'protected-failed-default.json'); assert(original);
  const c = original.capture, wallet: string = c.plan.from.address;
  const all: OrderTransactionEvidence[] = c.completeTransactions.filter((r: OrderTransactionEvidence) => r.account === wallet);
  const chain = all.slice(-40), newest = verifyOrderTransaction(chain.at(-1)!);
  for (let index = 1; index < chain.length; index++) assert.equal(chain[index].beforeShardAccountBoc, chain[index - 1].afterShardAccountBoc, 'fixture rows are one linked chain');

  // Verification reuse: the same unchanged object verifies once; a changed field is verified again; failures are never remembered.
  const row = { ...chain[5] };
  const first = verifiedOrderTransaction(row);
  assert.equal(verifiedOrderTransaction(row), first, 'an unchanged evidence object reuses its verification');
  assert.deepEqual(first.hash, verifyOrderTransaction(chain[5]).hash);
  const copy = { ...row }; adoptVerifiedOrderTransaction(row, copy);
  assert.equal(verifiedOrderTransaction(copy), first, 'an identical copy carries the verification');
  const elsewhere = { ...row, account: chain[5].account }; adoptVerifiedOrderTransaction({ ...chain[6] }, elsewhere);
  assert.equal(verifiedOrderTransaction(elsewhere).hash, first.hash, 'a different source never lends its verification');
  row.transactionBoc = chain[6].transactionBoc;
  for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => verifiedOrderTransaction(row), /Order evidence/, 'a changed field is verified again and still refused');

  // History walks: identical rows, stop and gaps with and without range read-ahead.
  const head = fixtureHead(10_000, Number(newest.tx.now) + 10);
  const seqnoOf = (index: number) => 9_000 + index; // non-increasing while walking back
  const stored = new Map<string, { evidence: OrderTransactionEvidence; seqno: number }>();
  const key = (account: string, lt: string, hash: string) => `${account}|${lt}|${hash}`;
  for (const [index, evidence] of chain.entries()) {
    const checked = verifyOrderTransaction(evidence);
    stored.set(key(evidence.account, checked.tx.lt.toString(), checked.hash), { evidence: JSON.parse(JSON.stringify(evidence)), seqno: seqnoOf(index) });
  }
  const makeStore = (readAhead: boolean, missing?: string) => {
    const calls = { boundary: 0, chain: 0 };
    const lookup = (account: string, lt: string, hash: string) => {
      const value = stored.get(key(account, lt, hash));
      return value && lt !== missing ? { evidence: JSON.parse(JSON.stringify(value.evidence)), seqno: value.seqno } : null;
    };
    const store: PhysicalEvidenceStore = {
      evidenceBoundary: async (account, lt, hash) => { calls.boundary++; return lookup(account, lt, hash); },
      retain: async () => { throw Error('no archive work expected'); },
      ...(readAhead ? { evidenceChain: async (account: string, lt: string, limit: number) => {
        calls.chain++; assert(limit >= 1 && limit <= 16);
        return [...stored.entries()].map(([k, v]) => ({ k, v, lt: k.split('|')[1], hash: k.split('|')[2] }))
          .filter(e => e.k.startsWith(`${account}|`) && BigInt(e.lt) <= BigInt(lt) && e.lt !== missing)
          .sort((a, b) => (BigInt(b.lt) > BigInt(a.lt) ? 1 : -1)).slice(0, limit)
          .map(e => ({ lt: e.lt, hash: e.hash, ...lookup(account, e.lt, e.hash)! }));
      } } : {}),
    };
    return { store, calls };
  };
  const state = boundaryState(wallet, chain.at(-1)!.afterShardAccountBoc, head.seqno).state;
  const walk = async (readAhead: boolean, limit: number, missing?: string, stopAt?: number) => {
    const { store, calls } = makeStore(readAhead, missing);
    const reader = createPhysicalEvidenceReader(fakeChainSource({ network: 'testnet' }), store, head, { newTransactions: 0 });
    let count = 0;
    const page = await reader.history(wallet, state, limit, stopAt ? () => ++count === stopAt : undefined);
    return { calls, result: { gaps: page.gaps, complete: page.complete, rows: page.rows.map(r => ({ seqno: r.seqno, ...r.evidence })) } };
  };
  const single = await walk(false, 30), ahead = await walk(true, 30);
  assert.deepEqual(ahead.result, single.result, 'read-ahead serves exactly the single-lookup page');
  assert.equal(single.result.rows.length, 30); assert.deepEqual(single.result.gaps.map(g => g.code), ['archive_history_limit']);
  assert.equal(single.calls.boundary, 30); assert.equal(ahead.calls.boundary, 0);
  assert.equal(ahead.calls.chain, 2, '30 linked rows take two range reads of at most 16');
  const stopped = [await walk(false, 50, undefined, 12), await walk(true, 50, undefined, 12)];
  assert.deepEqual(stopped[1].result, stopped[0].result); assert.equal(stopped[1].result.rows.length, 12); assert(stopped[1].result.complete);
  const missingLt = verifyOrderTransaction(chain[chain.length - 9]).tx.lt.toString();
  const gap = [await walk(false, 30, missingLt), await walk(true, 30, missingLt)];
  assert.deepEqual(gap[1].result, gap[0].result, 'a missing retained row stops both walks at the same cursor');
  assert.equal(gap[1].result.rows.length, 8); assert.deepEqual(gap[1].result.gaps, [{ code: 'archive_work_limit', account: wallet, lt: missingLt }]);
  assert.equal(gap[1].calls.boundary, 1, 'only the absent row falls back to a single lookup');

  // The store's range read: one bounded indexed statement; rows failing identity checks are left out.
  const queries: { text: string; values: unknown[] }[] = [];
  const pool = { query: async (text: string, values: unknown[]) => {
    queries.push({ text, values });
    const rows = chain.slice(-3).reverse().map((evidence, index) => {
      const checked = verifyOrderTransaction(evidence);
      return { lt: checked.tx.lt.toString(), hash: index === 1 ? '0'.repeat(64) : checked.hash, evidence, containing_seqno: String(seqnoOf(39 - index)) };
    });
    return { rows };
  } } as unknown as LedgerSqlPool;
  const release = { releaseId: 'synthetic', manifestHash: 'a'.repeat(64) } as ConstructorParameters<typeof PostgresOrderStore>[1];
  const orderStore = new PostgresOrderStore(pool, release);
  const rows = await orderStore.evidenceChain(wallet, newest.tx.lt.toString(), 3);
  assert.deepEqual(rows.map(r => r.lt), [verifyOrderTransaction(chain.at(-1)!).tx.lt.toString(), verifyOrderTransaction(chain.at(-3)!).tx.lt.toString()]);
  assert.match(queries[0].text, /lt<=\$3 ORDER BY e\.lt DESC, e\.hash DESC LIMIT \$4/);
  assert.deepEqual(queries[0].values, ['a'.repeat(64), wallet, newest.tx.lt.toString(), 3]);
  for (const bad of [['0', 3], ['01', 3], ['1', 0], ['1', 65]] as const) await assert.rejects(orderStore.evidenceChain(wallet, bad[0], bad[1]), /Invalid evidence chain request/);
  console.log('Parsed-cell and verification reuse, range read-ahead page identity, stop, missing-row gap and range-read identity checks passed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

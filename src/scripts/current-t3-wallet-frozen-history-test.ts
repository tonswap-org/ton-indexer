import assert from 'node:assert/strict';
import { orderShard, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { verifyFrozenProductHistory } from '../runtime/productEvidence';
import { currentOwedFixture } from './support/currentOwedFixture';

/** Genuine source-bound native freeze/refusal/thaw history of the debt holder's T3 wallet. Mutated cells below are
 * negative vectors only; no rewritten original qualifies a positive. */
async function main() {
  const fixture = currentOwedFixture();
  const original = [...fixture.cases()].find(c => c.file === 'protected-failed-default.json'); assert(original);
  const c = original.capture, wallet = c.plan.from.address, stage = c.stages.after;
  const rows: OrderTransactionEvidence[] = c.completeTransactions.slice(0, stage.transactionCount)
    .filter((r: OrderTransactionEvidence) => r.account === wallet);
  const checked = rows.map(verifyOrderTransaction);
  const frozenIndex = checked.findIndex(r => r.before.account?.storage.state.type === 'frozen' && r.after.account?.storage.state.type === 'frozen');
  const thawIndex = checked.findIndex(r => r.before.account?.storage.state.type === 'frozen' && r.after.account?.storage.state.type === 'active');
  assert(frozenIndex > 0 && thawIndex > frozenIndex); assert(checked.filter(r => r.after.account?.storage.state.type === 'frozen').length > 256);
  // A frozen product account's identity is proved from the transaction that froze
  // it onward: its original before-state is active with the pinned code and its
  // StateInit hash is the frozen commitment. The wallet's earlier history (here
  // hundreds of rows) is not read. The last row before the thaw is a frozen head.
  const pin = c.manifest.templates.T3Wallet, frozenHead = orderShard(rows[thawIndex - 1].afterShardAccountBoc, wallet).shard;
  assert.equal(frozenHead.account?.storage.state.type, 'frozen');
  const froze = checked.map((r, i) => i < thawIndex && r.before.account?.storage.state.type === 'active' && r.after.account?.storage.state.type === 'frozen' ? i : -1)
    .reduce((last, i) => Math.max(last, i), -1);
  assert(froze > 0 && froze < thawIndex - 1);
  const evidence = (list: OrderTransactionEvidence[]) => list.map(row => ({ evidence: row }));
  const proves = (list: OrderTransactionEvidence[], current = frozenHead) => { try { verifyFrozenProductHistory(evidence(list), current, pin); return true; } catch { return false; } };
  assert(proves(rows.slice(froze, thawIndex)), 'The rows from the freezing transaction to the frozen head prove the commitment');
  assert(proves(rows.slice(0, thawIndex)), 'The whole history from the first transaction still proves it');
  assert(proves(rows.slice(froze - 1, thawIndex)), 'Any earlier active boundary proves it too');
  assert(!proves(rows.slice(froze + 1, thawIndex)), 'Rows that start frozen commit nothing');
  assert(!proves([...rows.slice(froze, froze + 1), ...rows.slice(froze + 2, thawIndex)]), 'An interior frozen original cannot be omitted');
  assert(!proves(rows.slice(froze, thawIndex - 1)), 'The rows must reach the current frozen state');
  const changed = orderShard(rows[thawIndex - 1].afterShardAccountBoc, wallet).shard;
  if (changed.account?.storage.state.type === 'frozen') changed.account.storage.state.stateHash ^= 1n;
  assert(!proves(rows.slice(froze, thawIndex), changed), 'A changed current commitment refuses');
  console.log(`A frozen head is proved from its freezing transaction: ${thawIndex - froze} rows instead of ${thawIndex}; missing, frozen-only and changed boundaries refuse.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

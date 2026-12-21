/** Native source-bound holders and debt accounts and the exact original causal graph of each claim; synthetic sandbox
 * heads/transport do not constitute public consensus qualification. */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Cell } from '@ton/core';
import { activeOrderAccount, orderShard, verifyOrderTransaction } from '../orders/evidence';
import { readHolderLedger, owedHolderPin } from '../runtime/currentOwedState';
import { collectOwedOperationEvidence, collectReleaseOwedEvidence, readOwedOperationRequest } from '../runtime/owedEvidence';
import { collectProductPhysicalGraph } from '../runtime/productEvidence';
import { readCurrentPerpsEngine } from '../runtime/perpsOperationEvidence';
import { currentOwedFixture } from './support/currentOwedFixture';
import { currentOwedNativeAdapter } from './support/currentOwedNativeAdapter';

const ORDER = ['layouts', 'account-refused', 'account-delivered', 'protected-failed', 'protected-delivered'];

async function main() {
  const directory = process.argv[2], rank = (file: string) => ORDER.indexOf(file.replace(/-(default|x6)\.json$/, ''));
  const files = directory ? readdirSync(directory).filter(f => f.endsWith('.json'))
    .sort((a, b) => (a.endsWith('-x6.json') ? 1 : 0) - (b.endsWith('-x6.json') ? 1 : 0) || rank(a) - rank(b)) : [];
  const fixtures = directory ? (function* () { for (const file of files) yield { file, capture: JSON.parse(readFileSync(join(directory, file), 'utf8')) }; })() : currentOwedFixture().cases();
  const now = Date.now; let cases = 0, layouts = 0;
  try {
    for (const { file, capture: c } of fixtures) {
      if (c.schema === 'tonswap-current-owed-layout-native-v1') {
        // Every debt holder of the deployed release keeps its debts in accounts: nothing owed, no debt opened yet.
        assert.equal(c.holders.length, 11);
        for (const h of c.holders) {
          const row = c.currentAccounts.find((r: any) => r.address === h.address); assert(row);
          const pin = owedHolderPin(c.manifest, h.address); assert.equal(pin.role, h.role); assert.equal(pin.codeHash, h.codeHash);
          const data = activeOrderAccount(orderShard(row.originalShardAccountBoc, h.address).shard, pin.codeHash).data;
          if (h.role === 'PerpsEngine') {
            // This is the deployed engine, including both its 1x and leveraged pools.
            const { pools } = readCurrentPerpsEngine(data, c.manifest);
            for (const market of c.manifest.perpsMarkets) assert.equal(pools.get(market.marketId), market.pool);
            const onlyLaunch = c.manifest.perpsMarkets.filter((m: { marketId: number }) => m.marketId === 1);
            assert.throws(() => readCurrentPerpsEngine(data, { ...c.manifest, perpsMarkets: onlyLaunch }));
          }
          const state = readHolderLedger(data, pin.role, c.manifest, h.address);
          assert(state.slots.size > 0); assert.equal(state.nextId, 0n); assert.equal(state.journal, 0n); assert.equal(state.totals.size, 0);
          const read = (method: string) => c.readSnapshots.find((s: any) => s.address === h.address && s.method === method)?.result.stack;
          for (const method of ['get_owed_next', 'get_owed_journal', 'get_owed_total']) assert.deepEqual(read(method), [{ type: 'int', value: '0' }], `${h.role} ${method}`);
          layouts++;
        }
        continue;
      }
      const p = c.plan, a = currentOwedNativeAdapter(c); Date.now = () => a.head.utime * 1000;
      const request = { ...p.scope, kind: 'account', debtId: p.account.id, queryId: p.queryId, amountRaw: p.amountRaw, bodyBoc: p.bodyBoc, bodyHash: p.bodyHash,
        valueNano: p.valueNano, dispatch: c.dispatch }, parsed = readOwedOperationRequest(request, a.manifest);
      const result = await collectOwedOperationEvidence(a.manifest, a.source, a.store, parsed);
      assert(result.coverage.complete, `${file}: ${JSON.stringify(result.coverage)}`); assert(result.transactions.length <= 256);
      const ids = new Set(result.transactions.map(r => { const t = verifyOrderTransaction(r); return `${r.account}:${t.tx.lt}:${t.hash}`; }));
      // Every leg of the claim is in the proof: the owner's exact dispatch, the debt account, the holder and both wallets.
      // A record retry is another sender's operation and is not part of it.
      const legs = new Set([p.account.address, p.scope.holder, p.from.address, p.to.address]);
      for (const row of c.transactions) {
        const t = verifyOrderTransaction(row);
        const dispatch = row.account === p.scope.owner && String(t.tx.lt) === c.dispatch.lt && t.hash === c.dispatch.hash;
        if (!dispatch && !legs.has(row.account)) continue;
        assert(ids.has(`${row.account}:${t.tx.lt}:${t.hash}`), `${file}: original claim leg missing ${row.account}:${t.tx.lt}`);
      }
      const original = c.transactions.find((r: any) => r.account === p.scope.holder); assert(original);
      const originalTx = verifyOrderTransaction(original); a.control.missingBoundary = `${original.account}:${originalTx.tx.lt}:${originalTx.hash}`;
      assert.equal((await collectOwedOperationEvidence(a.manifest, a.source, a.store, parsed)).coverage.complete, false, `${file}: a missing holder leg refuses`);
      a.control.missingBoundary = '';
      // The owner's debts from the claimed account on: one page of accounts read at the head, bound to the holder's journal.
      const page = await collectReleaseOwedEvidence(a.manifest, a.source, a.store, { ...p.scope, cursor: p.account.id });
      const holder = c.stages.after.currentAccounts.find((r: any) => r.address === p.scope.holder); assert(holder);
      const pin = owedHolderPin(a.manifest, p.scope.holder);
      const ledger = readHolderLedger(activeOrderAccount(orderShard(holder.originalShardAccountBoc, p.scope.holder).shard, pin.codeHash).data, pin.role, a.manifest, p.scope.holder);
      assert.equal(page.schema, 'tonswap-owed-accounts-v1', `${file}: a debt-account page`);
      assert.equal(page.nextId, String(ledger.nextId)); assert.equal(page.totalRaw, String(ledger.totals.get(p.scope.slot) ?? 0n));
      assert.equal(page.journal, ledger.journal.toString(16).padStart(64, '0'));
      // The holder accepted the claim, so the account is PAID: it no longer holds the debt and is not listed for its owner.
      assert.equal(page.entries.find(e => e.id === p.account.id), undefined, `${file}: a paid account is not owed`);
      if (file.startsWith('account-refused')) {
        // The refused payout reopened the identical debt under the next id, open to its owner.
        const reopened = await collectReleaseOwedEvidence(a.manifest, a.source, a.store, { ...p.scope, cursor: String(ledger.nextId - 1n) });
        assert(reopened.schema === 'tonswap-owed-accounts-v1');
        assert.deepEqual(reopened.entries.map(e => [e.status, 'debtBoc' in e ? e.debtBoc : null]), [['open', p.account.debtBoc]]);
        const sourceRows = c.completeTransactions.filter((row: any) => row.account === p.from.address).map((row: any) => ({ row, t: verifyOrderTransaction(row) }))
          .sort((x: any, y: any) => x.t.tx.lt < y.t.tx.lt ? -1 : 1);
        assert(sourceRows.length > 256, 'Real shared source history must exceed response bound');
        // The frozen source is proved from the transaction that froze it: that row is required, rows before it are not read.
        const freeze = sourceRows.find((r: any) => r.t.tx.lt < BigInt(c.dispatch.lt) && r.t.tx.oldStatus === 'active' && r.t.tx.endStatus === 'frozen');
        assert(freeze, 'The source froze before the dispatch'); a.control.missingBoundary = `${p.from.address}:${freeze.t.tx.lt}:${freeze.t.hash}`;
        assert.equal((await collectOwedOperationEvidence(a.manifest, a.source, a.store, parsed)).coverage.complete, false, 'Missing pre-dispatch freezing transaction must refuse');
        const genesis = sourceRows[0]; assert(genesis.t.tx.lt < freeze.t.tx.lt && genesis.t.tx.oldStatus === 'uninitialized');
        a.control.missingBoundary = `${p.from.address}:${genesis.t.tx.lt}:${genesis.t.hash}`;
        assert.equal((await collectOwedOperationEvidence(a.manifest, a.source, a.store, parsed)).coverage.complete, true, 'A row before the freeze is not needed');
        a.control.missingBoundary = '';
        const pins = new Map([[p.account.address, a.manifest.templates.JettonOwedAccount], [p.scope.holder, pin.codeHash],
          [p.from.address, a.manifest.templates.T3Wallet], [p.to.address, a.manifest.templates.T3Wallet]]);
        // The shared source wallet's history exceeds the response bound; it is never walked, only its rows of this claim are found.
        const shared = await collectProductPhysicalGraph(a.source, a.store, a.head, { owner: p.scope.owner, target: p.account.address, body: Cell.fromBase64(p.bodyBoc),
          dispatch: c.dispatch, pins, products: [p.account.address, p.scope.holder, p.from.address], includeAccounts: [p.to.address] });
        assert(!shared.transactions.some(row => row.account === p.from.address && verifyOrderTransaction(row).tx.lt < BigInt(c.dispatch.lt)), 'shared source wallet history is not returned');
      }
      cases++; console.log(file, result.transactions.length, 'exact causal rows; missing originals refused');
    }
  } finally { Date.now = now; }
  assert.equal(cases, 8); assert.equal(layouts, 22);
  console.log(`${cases} native debt-account claims and ${layouts} native holder layouts passed.`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });

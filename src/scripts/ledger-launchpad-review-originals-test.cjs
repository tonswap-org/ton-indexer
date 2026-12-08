// Offline qualification of the eight native continuations. Requests only select
// expectations here; the ledger infers the operation from physical message edges.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { gunzipSync } = require('node:zlib');
const { Cell, parseTuple, serializeTuple } = require('@ton/core');
const { verifyLaunchpadTransaction: checked, currentLaunchpadBindingFromManifest, linked, receives } = require('../ledger/currentLaunchpadProof');
const { decodeCurrentLaunchpadOperations } = require('../ledger/currentLaunchpad');
const { collectLaunchpadOperationEvidence, readLaunchpadOperationRequest } = require('../runtime/launchpadOperationEvidence');
const { originalProductCaptureAdapter } = require('./current-launchpad-native-evidence-test');

const dir = join(__dirname, 'fixtures/current-launchpad-native');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = readFileSync(join(dir, '../current-launchpad-review/launchpad-review-originals.json.gz'));
assert.equal(sha(bytes), 'd9f033d1f2dcd2319b6bcfa4d95f16971e83402cfae0daeef05fce2c088deac6');
const corpus = JSON.parse(gunzipSync(bytes));
assert.equal(corpus.contractsCommit, 'db772b9121bd06e25e372c9967ea2c23a1971fa0');
assert.equal(corpus.workerSha256, '971e65ce610d21fe5fa662f2c7e7e6f5bba4d1eae93927bef31400794897e91f');
assert.equal(corpus.producerSha256, sha(readFileSync(join(__dirname, 'support/recordLaunchpadReviewCases.cjs'))));
const indexBytes = readFileSync(join(dir, 'index.json'));
assert.equal(corpus.baseIndexSha256, sha(indexBytes));
const files = JSON.parse(indexBytes).files;

async function checkInterval(sample, base, rows, replacement) {
  const { head, request } = sample;
  const states = new Map(base.originalCurrentAccounts.map(a => [a.address, a.shardAccountBoc]));
  for (const r of sample.rows) states.set(r.account, r.afterShardAccountBoc);
  const a = originalProductCaptureAdapter({ head, calls: [], results: [], completeTransactions: rows,
    originalCurrentAccounts: [...states].map(([address, shardAccountBoc]) => ({ address, head, shardAccountBoc })) });
  const source = { ...a.source, runGetMethod: async (address, method, args, options) => {
    assert.deepEqual(options.at, a.head);
    const encoded = serializeTuple(args).toBoc().toString('base64');
    const getter = sample.getters.find(g => g.address === address && g.method === method && g.args === encoded);
    assert(getter);
    return { exitCode: getter.exitCode, stack: parseTuple(Cell.fromBase64(getter.stack)) };
  } };
  const collect = () => collectLaunchpadOperationEvidence(base.release, source, a.store, readLaunchpadOperationRequest(request, base.release));
  const prior = Date.now;
  try {
    Date.now = () => head.utime * 1000;
    const full = await collect();
    assert.deepEqual(full.coverage, { complete: true, gaps: [] });
    assert(full.transactions.some(r => checked(r).hash === replacement.hash));
    a.control.missingBoundary = [replacement.account, replacement.tx.lt, replacement.hash].join(':');
    const missing = await collect();
    assert.equal(missing.coverage.complete, false);
    assert(missing.coverage.gaps.some(g => g.account === sample.vault));
    assert(!missing.transactions.some(r => checked(r).hash === replacement.hash));
  } finally { Date.now = prior; }
}

async function main() {
  const configs = { default: 'ab6c53fa2e474d382332a98237fdfca30fcbfd2bf908f64e49b12ccb7cd3d707',
    x6: 'b1909527f41f13835bc636a1c4814bf65e12b51348400cdad83722a235f16fc1' };
  const seen = new Set();
  for (const sample of corpus.cases) {
    assert.equal(sample.configHash, configs[sample.profile]);
    const key = sample.profile + '/' + sample.mode;
    assert(!seen.has(key)); seen.add(key);
    const entry = files.find(f => f.file === sample.base + '.json.gz');
    const source = readFileSync(join(dir, entry.file)); assert.equal(sha(source), entry.sha256);
    const base = JSON.parse(gunzipSync(source));
    const prefix = base.completeTransactions.filter(r => !sample.beforeLt || checked(r).tx.lt < BigInt(sample.beforeLt));
    const rows = [...prefix, ...sample.rows], binding = currentLaunchpadBindingFromManifest(base.release);
    const owner = sample.commands[0].owner;
    const decode = records => decodeCurrentLaunchpadOperations(owner, binding, records).map(o => o.economics);
    const all = decode(rows);
    const op = (label, operations = all) => {
      const cmd = sample.commands.find(c => c.label === label);
      const matches = operations.filter(e => e.dispatch.hash === cmd.dispatchHash && e.requestBodyHash === cmd.bodyHash);
      assert.equal(matches.length, 1, key + '/' + label); return matches[0];
    };
    const without = hash => decode(rows.filter(r => checked(r).hash !== hash));
    if (sample.mode === 'vesting') {
      const outcomes = [['superseded', 'superseded', '0'], ['counted', 'delivered', sample.amount],
        ['bounced', 'bounced', '0'], ['zero', 'delivered', '0']];
      for (const [label, outcome, amount] of outcomes) {
        const e = op(label);
        assert.deepEqual([e.outcome, e.inventorySuppliedRaw, e.cash, e.paidIn, e.paidOut], [outcome, amount, [], {}, {}]);
      }
      const dispatch = rows.map(checked).find(t => t.hash === op('counted').dispatch.hash);
      const [sent] = dispatch.tx.outMessages.values().filter(m => m.info.type === 'internal' && m.body.hash().toString('hex') === op('counted').requestBodyHash);
      const intake = rows.map(checked).find(t => t.account === sample.vault && receives(dispatch, sent, t));
      assert(intake); assert(op('superseded').evidenceHashes.includes(intake.hash));
      assert.equal(op('superseded', without(intake.hash)).outcome, 'accepted');
      const replies = sample.rows.map(checked).filter(t => t.account === sample.vault && t.tx.inMessage?.body.bits.length >= 96
        && t.tx.inMessage.body.beginParse().preloadUint(32) === 0x7362d09c && op('counted').evidenceHashes.includes(t.hash));
      assert.equal(replies.length, 1);
      const pending = op('counted', without(replies[0].hash));
      assert.deepEqual([pending.outcome, pending.inventorySuppliedRaw], ['accepted', '0']);
      await checkInterval(sample, base, rows, intake);
    } else {
      const finalizing = sample.mode === 'creator-finalize';
      const e = op(finalizing ? 'finalize' : 'purchase');
      assert.deepEqual([e.outcome, e.paidOut, e.pendingOut], ['owed', {}, {}]);
      const credits = e.owedCredits.filter(c => c.beneficiary === owner);
      assert(credits.every(c => c.holder === e.child && e.evidenceHashes.includes(c.creditTransaction)));
      assert.equal(new Set(credits.map(c => c.creditTransaction)).size, credits.length);
      const amounts = Object.fromEntries(credits.map(c => [c.root, c.amountRaw]));
      if (finalizing) {
        assert.equal(credits.length, 2);
        assert.deepEqual(amounts, sample.owed);
        assert.deepEqual(amounts, { [base.bindings.t3Root]: '9850000000', [base.bindings.projectRoot]: '15000000000' });
        assert.equal(e.owedCreditedRaw, '0');
      } else {
        assert.equal(credits.length, 1); assert.equal(e.owedCreditedRaw, sample.owed);
        assert.deepEqual(amounts, { [sample.root]: sample.owed });
        assert.deepEqual(e.paidIn, { [sample.root]: '20000000001' });
        assert.equal(e.contributionRaw, sample.mode === 'bounced-change' ? '20000000000' : '0');
      }
      for (const c of credits) {
        const partial = op(finalizing ? 'finalize' : 'purchase', without(c.creditTransaction));
        assert(['accepted', 'unresolved'].includes(partial.outcome));
        assert(!partial.owedCredits.some(other => other.creditTransaction === c.creditTransaction));
        if (sample.mode !== 'refused-purchase') {
          assert.equal(partial.pendingOut[c.root], c.amountRaw);
          const booking = sample.rows.map(checked).find(t => t.hash === c.creditTransaction);
          const source = sample.rows.map(checked).filter(t => linked(t, booking));
          assert.equal(source.length, 1);
          const noSource = op(finalizing ? 'finalize' : 'purchase', without(source[0].hash));
          assert.equal(noSource.pendingOut[c.root], c.amountRaw);
          assert(!noSource.owedCredits.some(x => x.creditTransaction === c.creditTransaction));
          for (const other of credits.filter(other => other !== c)) assert(partial.owedCredits.some(x => x.creditTransaction === other.creditTransaction));
        }
      }
      if (sample.mode === 'refused-purchase') {
        const claim = op('claim');
        assert.deepEqual([claim.outcome, claim.owedRetiredRaw, claim.paidOut, claim.recoveryBeneficiary],
          ['delivered', sample.owed, { [sample.root]: sample.owed }, owner]);
        assert.equal(claim.owedCredits.length, 0); assert.equal(claim.cash.length, 1);
        const missing = op('claim', without(claim.cash[0].creditTransaction));
        assert.notEqual(missing.outcome, 'delivered'); assert.deepEqual(missing.paidOut, {});
      }
    }
    console.log(key, 'passed');
  }
  assert.deepEqual([...seen].sort(), ['default', 'x6'].flatMap(p => ['bounced-change', 'creator-finalize', 'refused-purchase', 'vesting'].map(m => p + '/' + m)));
}
main().catch(error => { console.error(error); process.exitCode = 1; });

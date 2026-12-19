/** The Launchpad operation collector over the web wallet-record recovery captures (tests/wire/launchpadWalletRecovery.wire.test.ts):
 * per scenario and fee, the original whose T3 transfer a frozen recipient refused (`failed`) and the same original after
 * the permissionless retry through its T3WalletRecord account (`delivered`). Original native execution cells under a
 * synthetic consensus/source adapter. */
import assert from 'node:assert/strict';
import { verifyOrderTransaction } from '../orders/evidence';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { recordedPath } from './support/recordedPath';
import { collectLaunchpadOperationEvidence, readLaunchpadOperationRequest } from '../runtime/launchpadOperationEvidence';
import { originalProductCaptureAdapter } from './current-launchpad-native-evidence-test';
import type { RuntimeReleaseManifest } from '../config/runtimeManifest';
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function main() {
  const [input, output] = process.argv.slice(2); assert(input && output && [input, output].every(isAbsolute));
  const cases: unknown[] = [], now = Date.now;
  try {
    for (const folder of readdirSync(input).sort()) {
      const dir = join(input, folder), files = readdirSync(dir), complete = files.filter(f => f.endsWith('-complete.json')); assert.equal(complete.length, 1);
      const capturePath = join(dir, complete[0]), originalPath = join(dir, 'original.json'), bytes = readFileSync(capturePath), originalBytes = readFileSync(originalPath);
      const c = JSON.parse(bytes.toString()), original = JSON.parse(originalBytes.toString()), request = original.request, manifest = c.release as RuntimeReleaseManifest;
      assert.equal(c.schema, 'tonswap-launchpad-native-capture-v1'); assert.equal(original.schema, 'tonswap-launchpad-wallet-record-capture-v1');
      assert(original.stage === 'failed' || original.stage === 'delivered', folder);
      assert.equal(manifest.contracts.T3Hub!.address, c.bindings.t3Root); assert.equal(manifest.contracts.T3Hub!.codeHash, c.bindings.t3MasterHash);
      assert.equal(manifest.templates.T3Wallet, c.bindings.t3WalletHash); assert.equal(manifest.contracts.SaleFactory!.address, c.bindings.factory);
      assert.equal(original.record.codeHash, manifest.templates.T3WalletRecord, `${folder}: the release record template`);
      Date.now = () => c.head.utime * 1000;
      const a = originalProductCaptureAdapter(c), parsed = readLaunchpadOperationRequest(request, manifest);
      const response = await collectLaunchpadOperationEvidence(manifest, a.source, a.store, parsed);
      assert(response.coverage.complete, `${folder} operation ${JSON.stringify(response.coverage)}`);
      if (original.stage === 'delivered') {
        // The record's retry re-sends the original delivery: the recipient's credit, and the sale's handling of what that
        // credit notifies, are this operation's. A graph that did not follow the retry would leave the original pending.
        const txs = response.transactions.map(row => ({ account: row.account, ...verifyOrderTransaction(row) }));
        const from = (t: typeof txs[number]) => t.tx.inMessage?.info.type === 'internal' ? t.tx.inMessage.info.src.toRawString() : null;
        const created = (t: typeof txs[number]) => t.tx.inMessage?.info.type === 'internal' ? t.tx.inMessage.info.createdLt : null;
        const retry = txs.find(t => t.succeeded && t.account === original.wallet && from(t) === original.record.address);
        assert(retry, `${folder}: the record's retry at the source wallet`);
        const credit = txs.find(t => t.succeeded && from(t) === original.wallet && t.tx.lt > retry.tx.lt);
        assert(credit, `${folder}: the re-sent delivery's credit`);
        for (const { info } of credit.tx.outMessages.values())
          if (info.type === 'internal' && info.dest.toRawString() === request.sale) {
            const lt = info.createdLt;
            assert(txs.some(t => t.account === request.sale && created(t) === lt),
              `${folder}: the sale's handling of the re-sent delivery`);
          }
      }
      a.control.missingAccount = original.wallet;
      assert(!(await collectLaunchpadOperationEvidence(manifest, a.source, a.store, parsed)).coverage.complete, `${folder}: the failing wallet withheld`); a.control.missingAccount = '';
      const wrong = readLaunchpadOperationRequest({ ...request, dispatch: { ...request.dispatch, hash: '0'.repeat(64) } }, manifest);
      assert(!(await collectLaunchpadOperationEvidence(manifest, a.source, a.store, wrong)).coverage.complete);
      cases.push({ file: folder, capturePath: recordedPath(capturePath), sourceSha256: sha(bytes), originalPath: recordedPath(originalPath), originalSha256: sha(originalBytes), request, manifest,
        role: original.role, stage: original.stage, record: original.record, response });
      console.log(folder, response.transactions.length, 'original transactions');
    }
    assert.equal(cases.length, 12);
    writeFileSync(output, JSON.stringify({ schema: 'tonswap-native-launchpad-wallet-recovery-collector-test-v1', input: recordedPath(input),
      qualification: 'Production native Hub, wallet, record and reserve original execution boundaries; synthetic sandbox consensus/source adapter only.', cases }, null, 2) + '\n', { flag: 'wx' });
    console.log('Completed', cases.length, 'native wallet record recovery snapshots');
  } finally { Date.now = now; }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

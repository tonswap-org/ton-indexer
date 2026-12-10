/** The Launchpad operation collector over the web wallet-record recovery captures (tests/wire/launchpadWalletRecovery.wire.test.ts):
 * per scenario and fee, the original whose T3 transfer a frozen recipient refused (`failed`) and the same original after
 * the permissionless retry through its T3WalletRecord account (`delivered`). Original native execution cells under a
 * synthetic consensus/source adapter. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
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
      a.control.missingAccount = original.wallet;
      assert(!(await collectLaunchpadOperationEvidence(manifest, a.source, a.store, parsed)).coverage.complete, `${folder}: the failing wallet withheld`); a.control.missingAccount = '';
      const wrong = readLaunchpadOperationRequest({ ...request, dispatch: { ...request.dispatch, hash: '0'.repeat(64) } }, manifest);
      assert(!(await collectLaunchpadOperationEvidence(manifest, a.source, a.store, wrong)).coverage.complete);
      cases.push({ file: folder, capturePath, sourceSha256: sha(bytes), originalPath, originalSha256: sha(originalBytes), request, manifest,
        role: original.role, stage: original.stage, record: original.record, response });
      console.log(folder, response.transactions.length, 'original transactions');
    }
    assert.equal(cases.length, 12);
    writeFileSync(output, JSON.stringify({ schema: 'tonswap-native-launchpad-wallet-recovery-collector-test-v1', input,
      qualification: 'Production native Hub, wallet, record and reserve original execution boundaries; synthetic sandbox consensus/source adapter only.', cases }, null, 2) + '\n', { flag: 'wx' });
    console.log('Completed', cases.length, 'native wallet record recovery snapshots');
  } finally { Date.now = now; }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

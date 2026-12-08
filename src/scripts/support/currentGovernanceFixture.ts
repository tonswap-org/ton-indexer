import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyOrderTransaction } from '../../orders/evidence';
import { CURRENT_CAPTURE_RUNTIME, assertCurrentCaptureProducer, currentCaptureSha256, readCurrentCaptureManifest } from '../current-capture-build';

/** Original default/x6 native boundaries. The HTTP heads used by consumers are
 * synthetic test anchors, not public-consensus or deployed-release evidence. */
export function currentGovernanceFixture() {
  const root = join(__dirname, '../fixtures/current-governance'), closure = join(root, 'source-closure');
  const snapshot = readCurrentCaptureManifest({ nativeRoot: join(closure, 'source'), artifactRoot: join(closure, 'artifacts'),
    manifestPath: join(closure, 'manifest.json'), expectedManifestSha256: '533799a0d5f09dfd757faabd056ad8ce044d5440cca0cbb8693acf5b7f794c0a' });
  const { binding } = assertCurrentCaptureProducer(snapshot, { producer: 'governance', suite: 'tests/system/ReleaseGovernance.spec.ts', tests: 2,
    directory: join(root, 'producer'), log: readFileSync(join(root, 'producer.log')),
    receiptSha256: 'd97cb232adb7c2d33f1b2b90e280e233a4cd551b4f52304d24dcde6a38efd6e2',
    bindingSha256: 'a5d8aa3a69940e2cdc4950e36e284c56048583d3bae16abe4c00fffa87c66a01' });
  const cases = Object.keys(binding.captures).map(name => {
    const captured = JSON.parse(readFileSync(join(root, 'producer', name), 'utf8'));
    const rows = captured.transactions.map((row: any) => {
      const verified = verifyOrderTransaction({ account: row.account, transactionBoc: row.boc,
        beforeShardAccountBoc: row.before.originalShardAccount, afterShardAccountBoc: row.after.originalShardAccount });
      assert.equal(verified.hash, row.hash); assert.equal(verified.tx.now, row.utime);
      for (const side of ['before', 'after'] as const) {
        const state = verified[side].account?.storage.state;
        if (state?.type !== 'active') continue;
        assert.equal(state.state.code?.toBoc().toString('base64'), row[side].codeBoc);
        assert.equal(state.state.data?.toBoc().toString('base64'), row[side].dataBoc);
      }
      return row;
    });
    return { name, testName: captured.testName, rows };
  });
  for (const [file, expected] of Object.entries({'native-getters.ts.txt': 'b2282713957e8c8b411acab80d0367dee4a40250c2844b8b3c15a9a1b477c26a', 'native-getters.json': '203a423b7a40fc9dd1bbf585e8b3c0c7879d484207258f20c0143424f5b4bb76', 'native-getters.log': '7763510a7eb9b56f89cb70c8af05265e3ab8c99f33eb25291652239a04ae5057'}))
    assert.equal(currentCaptureSha256(readFileSync(join(root, 'probe', file))), expected, `Original native getter probe differs: ${file}`);
  const probe = JSON.parse(readFileSync(join(root, 'probe/native-getters.json'), 'utf8'));
  assert.equal(probe.transactions, 0); assert.equal(probe.node, CURRENT_CAPTURE_RUNTIME.node);
  return { codeHash: binding.targets.Governance.codeHash, cases, probe };
}

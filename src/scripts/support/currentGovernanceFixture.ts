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
    manifestPath: join(closure, 'manifest.json'), expectedManifestSha256: 'a20e6f8693e4a50a0278c365f195c11cbef65a88b40618367ecfb6470c090499' });
  const { binding } = assertCurrentCaptureProducer(snapshot, { producer: 'governance', suite: 'tests/system/ReleaseGovernance.spec.ts', tests: 2,
    directory: join(root, 'producer'), log: readFileSync(join(root, 'producer.log')),
    receiptSha256: '210a1d515a34c47738b7a2bc8f126c954b7e63f672ba5f075ddb32dfbd9cb6e4',
    bindingSha256: 'b2433a58b6b9c6f1356b13613f3844689488ddebc4bb32453e6ae3b797d3b74f' });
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
  for (const [file, expected] of Object.entries({'native-getters.ts.txt': 'b2282713957e8c8b411acab80d0367dee4a40250c2844b8b3c15a9a1b477c26a', 'native-getters.json': '923153d426083212dcc08898b3ebe9f31329b44f2ef30f06853b2d16296a504d', 'native-getters.log': '7763510a7eb9b56f89cb70c8af05265e3ab8c99f33eb25291652239a04ae5057'}))
    assert.equal(currentCaptureSha256(readFileSync(join(root, 'probe', file))), expected, `Original native getter probe differs: ${file}`);
  const probe = JSON.parse(readFileSync(join(root, 'probe/native-getters.json'), 'utf8'));
  assert.equal(probe.transactions, 0); assert.equal(probe.node, CURRENT_CAPTURE_RUNTIME.node);
  return { codeHash: binding.targets.Governance.codeHash, cases, probe };
}

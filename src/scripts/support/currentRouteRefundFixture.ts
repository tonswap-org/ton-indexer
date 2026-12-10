import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyOrderTransaction } from '../../orders/evidence';
import { assertCurrentCaptureProducer, readCurrentCaptureManifest } from '../current-capture-build';

/** Original default/x6 coordinator-level route refunds (contracts producer routeRefund). Sandbox heads are synthetic,
 * not public-consensus or deployed-release evidence. Each case keeps every transaction that carries a route or a
 * jetton/T3 transfer message (the producer's capture filter). The corpus is recorded by `npm run recapture`
 * (packRouteRefund), which keeps the original build closure, receipt, log and binding beside the six captures. */
export function currentRouteRefundFixture(root = join(__dirname, '../fixtures/current-route-refund'),
  manifestSha256 = '8a1cd22f36ffb5f754d09a4d2ec25971b6f5b4ba045c1ee99baa55c1265de0d0') {
  const closure = join(root, 'source-closure');
  const snapshot = readCurrentCaptureManifest({ nativeRoot: join(closure, 'source'), artifactRoot: join(closure, 'artifacts'),
    manifestPath: join(closure, 'manifest.json'), expectedManifestSha256: manifestSha256 });
  const { binding } = assertCurrentCaptureProducer(snapshot, { producer: 'routeRefund', suite: 'tests/dex/RouteRefundCapture.spec.ts', tests: 8,
    directory: join(root, 'producer'), log: readFileSync(join(root, 'producer.log')),
    receiptSha256: '261b91ef153fa8caf94c916f90cdac4f7aec178340d2765508e8077439881051',
    bindingSha256: 'bbefbf8ebb21cfbaaeee052089eeb55d513eaed126d6d02e246f0238c8119bd4' });
  const opcodes = JSON.parse(readFileSync(join(closure, 'source/config/opcodes.json'), 'utf8'));
  const cases = Object.keys(binding.captures).map(name => {
    const captured = JSON.parse(readFileSync(join(root, 'producer', name), 'utf8'));
    for (const row of captured.transactions) {
      const verified = verifyOrderTransaction({ account: row.account, transactionBoc: row.boc,
        beforeShardAccountBoc: row.before.originalShardAccount, afterShardAccountBoc: row.after.originalShardAccount });
      assert.equal(verified.hash, row.hash); assert.equal(verified.tx.now, row.utime);
    }
    return { name, testName: captured.testName as string, rows: captured.transactions as any[] };
  });
  return { cases, coordinatorCodeHash: binding.targets.SwapCoordinator!.codeHash, routeEventOp: Number(opcodes.ops.route_event.tag) };
}

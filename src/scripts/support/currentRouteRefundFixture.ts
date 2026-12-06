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
  manifestSha256 = '533799a0d5f09dfd757faabd056ad8ce044d5440cca0cbb8693acf5b7f794c0a') {
  const closure = join(root, 'source-closure');
  const snapshot = readCurrentCaptureManifest({ nativeRoot: join(closure, 'source'), artifactRoot: join(closure, 'artifacts'),
    manifestPath: join(closure, 'manifest.json'), expectedManifestSha256: manifestSha256 });
  const { binding } = assertCurrentCaptureProducer(snapshot, { producer: 'routeRefund', suite: 'tests/dex/RouteRefundCapture.spec.ts', tests: 6,
    directory: join(root, 'producer'), log: readFileSync(join(root, 'producer.log')),
    receiptSha256: '4ce356023d4a19470ec5feb1085ce49a1123ce625ddb15614ddb42136603cb37',
    bindingSha256: '388282d20c8cd3807098840de9bce060709578c7d8f04cace0196eda730e853c' });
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

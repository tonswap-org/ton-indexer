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
  manifestSha256 = 'cb6658a2e65dcf45588d52a5ea922c6c267ea51e3cec0c81664491b6d196d939') {
  const closure = join(root, 'source-closure');
  const snapshot = readCurrentCaptureManifest({ nativeRoot: join(closure, 'source'), artifactRoot: join(closure, 'artifacts'),
    manifestPath: join(closure, 'manifest.json'), expectedManifestSha256: manifestSha256 });
  const { binding } = assertCurrentCaptureProducer(snapshot, { producer: 'routeRefund', suite: 'tests/dex/RouteRefundCapture.spec.ts', tests: 8,
    directory: join(root, 'producer'), log: readFileSync(join(root, 'producer.log')),
    receiptSha256: 'bf6ba35f7372413c57a89e8d748c075631aa442c6098b7eff181d5164d34ffe2',
    bindingSha256: '78dc9e0cd53d08a22dec3f3672b8643526ad09ee8ed653c60eff4ca958fc6f5d' });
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

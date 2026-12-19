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
  manifestSha256 = 'a20e6f8693e4a50a0278c365f195c11cbef65a88b40618367ecfb6470c090499') {
  const closure = join(root, 'source-closure');
  const snapshot = readCurrentCaptureManifest({ nativeRoot: join(closure, 'source'), artifactRoot: join(closure, 'artifacts'),
    manifestPath: join(closure, 'manifest.json'), expectedManifestSha256: manifestSha256 });
  const { binding } = assertCurrentCaptureProducer(snapshot, { producer: 'routeRefund', suite: 'tests/dex/RouteRefundCapture.spec.ts', tests: 8,
    directory: join(root, 'producer'), log: readFileSync(join(root, 'producer.log')),
    receiptSha256: 'da3e67c1702b0a7f5a8244a746ffa9f903dac52546ced32541789a947caae7b7',
    bindingSha256: '8184bbac07e5bfc29fe68353915f715760faba2e8e859ed90e636b0317ddf685' });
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

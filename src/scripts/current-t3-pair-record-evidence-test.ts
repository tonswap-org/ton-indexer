import assert from 'node:assert/strict';
import { verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { canonicalPhysicalMessage } from '../runtime/physicalEvidence';
import { collectT3OperationEvidence } from '../runtime/t3OperationEvidence';
import { readT3OperationRequest } from '../runtime/t3OperationRequest';
import { t3BasketCaptureAdapter } from './current-t3-basket-evidence-test';
import { currentT3BasketFixture } from './support/currentT3BasketFixture';

/** The retained paired-mint captures at default and sixfold fees (currentT3BasketBatch). */
async function verifyCapture(file: string, capture: any) {
  const { request, manifest } = capture;
  assert(manifest.templates.T3HubRecord);
  const parsed = readT3OperationRequest(request, manifest);
  assert.equal(parsed.request.kind, 'pair');
  const clock = Date.now;
  try {
    Date.now = () => capture.unixTime * 1000;
    const adapter = t3BasketCaptureAdapter(capture);
    const collect = () => collectT3OperationEvidence(manifest, adapter.source, adapter.store, parsed);
    const result = await collect();
    assert.deepEqual(result.coverage.gaps, []);
    assert(result.coverage.complete);
    const returned = new Map(result.transactions.map(row => [verifyOrderTransaction(row).hash, row]));
    const sides = [request, request.counterpart];
    for (const side of sides) {
      const origin = returned.get(side.dispatch.hash);
      assert(origin);
      assert.equal(origin.account, side.sourceWallet);
      assert.equal(verifyOrderTransaction(origin).tx.lt.toString(), side.dispatch.lt);
    }
    // Every original selected by the collector must be byte-identical to its native row.
    const originals = new Map<string, OrderTransactionEvidence>();
    for (const row of capture.completeTransactions as OrderTransactionEvidence[]) {
      originals.set(verifyOrderTransaction(row).hash, row);
    }
    for (const [hash, row] of returned) assert.deepEqual(row, originals.get(hash));

    const steps = result.transactions.map(row => ({ row, checked: verifyOrderTransaction(row) }));
    const operations = (opcode: number) => steps.filter(({ checked }) => {
      const message = checked.tx.inMessage;
      return checked.succeeded && message?.info.type === 'internal' && !message.info.bounced
        && message.body.bits.length >= 32 && message.body.beginParse().loadUint(32) === opcode;
    });
    const credits = operations(0x5433594f).filter(({ checked }) => {
      const info = checked.tx.inMessage!.info;
      return info.type === 'internal' && info.src.toRawString() === request.hub;
    });
    assert.equal(new Set(credits.map(({ row }) => row.account)).size, 2);
    const paired = operations(0x54335950);
    assert.equal(paired.length, 1);
    assert(credits.some(({ row }) => row.account === paired[0].row.account));
    assert(operations(0x54335953).length > 0, 'partner received the staged credit');
    // The original owner commands, both deposit paths, pair execution, mint and payouts
    // must all be present. The native capture ends immediately after pair settlement.
    for (const row of capture.transactions as OrderTransactionEvidence[]) {
      assert(returned.has(verifyOrderTransaction(row).hash), 'missing native transaction on the pair path');
    }
    assert.deepEqual(await collect(), result);
    const badRequest = structuredClone(request);
    const originalHash = badRequest.counterpart.dispatch.hash;
    badRequest.counterpart.dispatch.hash = (originalHash[0] === 'a' ? 'b' : 'a') + originalHash.slice(1);
    const missing = await collectT3OperationEvidence(manifest, adapter.source, adapter.store, readT3OperationRequest(badRequest, manifest));
    assert.equal(missing.coverage.complete, false);
    assert(missing.coverage.gaps.some(gap => gap.code === 'original_request_unobserved' && gap.account === request.counterpart.sourceWallet));
    assert(!missing.transactions.some(row => verifyOrderTransaction(row).hash === paired[0].checked.hash));
    const command = canonicalPhysicalMessage(paired[0].checked.incoming!);
    const sender = steps.find(({ row, checked }) => row.account === request.owner
      && checked.outgoing.values().some(raw => canonicalPhysicalMessage(raw).equals(command)));
    assert(sender);
    adapter.control.missingBoundary = `${request.owner}:${sender.checked.tx.lt}:${sender.checked.hash}`;
    const unproven = await collect();
    assert.equal(unproven.coverage.complete, false);
    assert(unproven.coverage.gaps.some(gap => gap.code === 'original_owner_dispatch_unavailable' && gap.account === request.owner));
    assert(!unproven.transactions.some(row => verifyOrderTransaction(row).hash === paired[0].checked.hash));
    console.log(file, returned.size, 'original pair transactions, two record openings and the owner pair action verified');
  } finally {
    Date.now = clock;
  }
}

async function main() {
  const cases = [...currentT3BasketFixture().cases()].filter(c => /^record-pair-(default|x6)\.json$/.test(c.file));
  assert.equal(cases.length, 2, 'expected both native fee schedules');
  for (const { file, capture } of cases) await verifyCapture(file, capture);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

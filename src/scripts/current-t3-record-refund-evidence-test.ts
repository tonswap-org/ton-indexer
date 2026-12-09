import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { LedgerT3RedemptionBinding } from '../ledger/bindings';
import { verifyOrderTransaction, type OrderTransactionEvidence, type VerifiedOrderTransaction } from '../orders/evidence';
import { deriveT3RedemptionBinding } from '../ledger/runtimeT3Binding';
import { canonicalPhysicalMessage } from '../runtime/physicalEvidence';
import { collectT3OperationEvidence } from '../runtime/t3OperationEvidence';
import { readT3OperationRequest, t3DepositRequests } from '../runtime/t3OperationRequest';
import { t3BasketCaptureAdapter } from './current-t3-basket-evidence-test';

function linked(parent: VerifiedOrderTransaction, child: VerifiedOrderTransaction) {
  if (!child.incoming) return false;
  const message = canonicalPhysicalMessage(child.incoming);
  return parent.outgoing.values().some(raw => canonicalPhysicalMessage(raw).equals(message));
}

/** Check the actual balance change in the pinned reserve wallet at each refund boundary. */
function balance(state: VerifiedOrderTransaction['after'], owner: string, master: string, codeHash: string, stablecoin: boolean): bigint {
  const storage = state.account?.storage.state;
  assert(storage?.type === 'active');
  assert.equal(storage.state.code?.hash().toString('hex'), codeHash);
  const data = storage.state.data!.beginParse();
  if (stablecoin) data.loadUint(4);
  const amount = data.loadCoins();
  assert.equal(data.loadAddress().toRawString(), owner);
  assert.equal(data.loadAddress().toRawString(), master);
  data.endParse();
  return amount;
}

async function verifyCapture(path: string) {
  const capture = JSON.parse(readFileSync(path, 'utf8'));
  const { manifest, request } = capture;
  const parsed = readT3OperationRequest(request, manifest);
  assert(parsed.request.kind === 'pair' || parsed.request.kind === 'swap');
  const clock = Date.now;
  try {
    Date.now = () => capture.unixTime * 1000;
    const adapter = t3BasketCaptureAdapter(capture);
    const binding = await deriveT3RedemptionBinding(manifest, adapter.source, { at: adapter.head });
    assert(binding);
    const collect = () => collectT3OperationEvidence(manifest, adapter.source, adapter.store, parsed);
    const result = await collect();
    assert.deepEqual(result.coverage, { complete: true, gaps: [] });
    assert.deepEqual(result.receipts, []);
    const rows = result.transactions.map(raw => ({ raw, tx: verifyOrderTransaction(raw) }));
    const originals = (capture.transactions as OrderTransactionEvidence[]).map(raw => verifyOrderTransaction(raw).hash);
    assert.deepEqual(rows.map(r => r.tx.hash).sort(), originals.sort());
    const refunds = rows.filter(({ tx }) => {
      const input = tx.tx.inMessage;
      return tx.succeeded && input?.info.type === 'internal' && !input.info.bounced && input.info.src.toRawString() === request.owner
        && input.body.bits.length >= 32 && input.body.beginParse().loadUint(32) === 0x54335944;
    });
    assert(refunds.length > 0);
    const paid = [0n, 0n, 0n];
    for (const { raw, tx } of refunds) {
      const body = tx.tx.inMessage!.body.beginParse();
      body.skip(32);
      const recipient = body.loadAddress().toRawString();
      body.endParse();
      assert.equal(recipient, request.owner);
      const execution: typeof rows = rows.filter(r => r.raw.account === binding.hub && r.tx.succeeded && linked(tx, r.tx));
      assert.equal(execution.length, 1);
      const message = execution[0].tx.tx.inMessage!;
      assert(message.info.type === 'internal' && message.info.src.toRawString() === raw.account);
      const step = message.body.beginParse();
      assert.equal(step.loadUint(32), 0x54334845);
      const slot = step.loadUint(2);
      step.loadUintBig(64);
      assert(step.loadBit());
      assert.equal(step.loadAddress().toRawString(), recipient);
      const deposit = t3DepositRequests(parsed).map(d => d.request).find(d => d.kind !== 'redeem' && d.input === slot);
      assert(deposit && deposit.kind !== 'redeem');
      const route: LedgerT3RedemptionBinding['reserveRoutes'][number] | undefined = binding.reserveRoutes.find(r => r.slot === slot);
      assert(route);
      const vault: typeof rows = rows.filter(r => r.raw.account === route.vault && r.tx.succeeded && linked(execution[0].tx, r.tx));
      assert.equal(vault.length, 1);
      const credits: typeof rows = rows.filter(r => r.raw.account === deposit.sourceWallet && r.tx.succeeded && linked(vault[0].tx, r.tx));
      assert.equal(credits.length, 1);
      const credit = credits[0].tx;
      const amount = BigInt(deposit.amountRaw);
      const read = (state: VerifiedOrderTransaction['after']): bigint => balance(state, recipient, route.root, route.walletCodeHash, route.walletStorage === 'stablecoin');
      assert.equal(read(credit.after) - read(credit.before), amount);
      assert.equal(paid[slot], 0n);
      paid[slot] = amount;
    }
    assert.deepEqual(paid.map(String), capture.expected.refunded);
    const signed = rows.find(r => r.raw.account === request.owner && linked(r.tx, refunds[0].tx));
    assert(signed);
    adapter.control.missingBoundary = `${request.owner}:${signed.tx.tx.lt}:${signed.tx.hash}`;
    const missing = await collect();
    assert(!missing.coverage.complete);
    assert(missing.coverage.gaps.some(g => g.code === 'original_owner_dispatch_unavailable'));
    assert(!missing.transactions.some(t => verifyOrderTransaction(t).hash === refunds[0].tx.hash));
    const output = process.env.TONSWAP_T3_REFUND_EVIDENCE_DIR;
    if (output) {
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, basename(path)), JSON.stringify(result));
    }
    console.log(basename(path), paid.map(String), 'physical reserve refunds verified');
  } finally {
    Date.now = clock;
  }
}

async function main() {
  const paths = process.argv.slice(2);
  assert(paths.length > 0, 'expected native deposit refund captures');
  for (const path of paths) await verifyCapture(path);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

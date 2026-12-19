/** Original sandbox facts; the source/getter adapter does not claim consensus. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { recordedPath } from './support/recordedPath';
import { createHash } from 'node:crypto';
import { Cell } from '@ton/core';
import { hashReleaseManifest } from '../config/runtimeManifest';
import { boundaryState } from '../runtime/physicalEvidence';
import { collectSpotOperationEvidence, spotEvidenceTransactions } from '../runtime/spotOperationEvidence';
import { readSpotOperationRequest, type CurrentOrderSettlementSpotRequest } from '../runtime/spotOperationRequest';
import { verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { bindOrderCaptureTemplates, originalOrderCreations, scopedSpotEvidenceManifest, spotEvidenceFixtureAdapter } from './current-spot-operation-evidence-test';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function main() {
  const path = process.argv[2], output = process.argv[3], selected = process.argv[4]?.split(',').map(Number); assert(path && isAbsolute(path));
  if (selected) assert(selected.length > 0 && selected.every(n => Number.isSafeInteger(n) && n >= 0));
  const bytes = readFileSync(path), capture = JSON.parse(bytes.toString());
  // The web producer (tests/wire/nativeTwapPhysical.native.test.ts) names the contracts build it ran on.
  const buildDir = process.env.TONSWAP_CONTRACT_BUILD_DIR; assert(buildDir && isAbsolute(buildDir), 'TONSWAP_CONTRACT_BUILD_DIR must name the capture build');
  const build = JSON.parse(readFileSync(join(buildDir, 'manifest.json'), 'utf8'));
  assert.equal(capture.schema, 'tonswap-order-physical-native-v2'); assert.equal(capture.buildHash, build.buildHash);
  for (const name of ['SpotOrderFactory', 'SpotOrder', 'DlmmPool', 'T3Wallet', 'T3RecoveryProof']) assert(capture.artifacts[name], name);
  for (const [name, artifact] of Object.entries(capture.artifacts) as [string, any][]) assert.equal(artifact.codeHash, build.targets[name]?.codeHash, name);
  const exported: unknown[] = [], originalNow = Date.now;
  try {
    for (const [index, c] of capture.cases.entries() as IterableIterator<[number, any]>) {
      if (selected && !selected.includes(index)) continue;
      const rows = c.transactions as OrderTransactionEvidence[]; rows.forEach(verifyOrderTransaction);
      const manifest = scopedSpotEvidenceManifest(c.pool.address, c.pool.dataBoc, c.tokens);
      bindOrderCaptureTemplates(manifest, build.targets);
      const currentFactory = c.currentAccounts.find((row: any) => row.address === c.factory);
      const currentOrder = c.currentAccounts.find((row: any) => row.address === c.order);
      const factoryState = boundaryState(c.factory, currentFactory.shardAccountBoc, 1).state;
      const orderState = boundaryState(c.order, currentOrder.shardAccountBoc, 1).state;
      manifest.contracts.SpotOrderFactory = { address: c.factory, codeHash: Cell.fromBase64(factoryState.codeBoc!).hash().toString('hex') };
      manifest.templates.SpotOrder = Cell.fromBase64(orderState.codeBoc!).hash().toString('hex');
      assert.equal(manifest.contracts.SpotOrderFactory.codeHash, capture.artifacts.SpotOrderFactory.codeHash);
      assert.equal(manifest.templates.SpotOrder, capture.artifacts.SpotOrder.codeHash);
      // Transaction-driven release: the case's GasVault job pokes automated orders through the factory.
      manifest.contracts.GasVault = { ...manifest.contracts.GasVault!, address: c.gasVault }; manifest.manifestHash = hashReleaseManifest(manifest);
      const request: CurrentOrderSettlementSpotRequest = { kind: 'order-settlement', network: 'localnet', releaseId: manifest.releaseId,
        manifestHash: manifest.manifestHash, owner: c.owner, factory: c.factory, order: c.order, nonce: c.nonce,
        pool: c.pool.address, inputRoot: c.tokens[c.side].root, termsBoc: c.termsBoc,
        termsHash: Cell.fromBase64(c.termsBoc).hash().toString('hex'), funding: c.funding, creations: originalOrderCreations(rows, c.factory, c.owner, c.nonce) };
      Date.now = () => c.now * 1000;
      const parsed = readSpotOperationRequest(request, manifest), a = spotEvidenceFixtureAdapter(manifest, c.currentAccounts, rows, c.now, c.getters);
      const response = await collectSpotOperationEvidence(manifest, a.source, a.store, parsed);
      const responseRows = spotEvidenceTransactions(response);
      assert.equal(response.coverage.complete, true, `${index} ${c.scenario}: ${JSON.stringify(response.coverage)}`);
      assert.equal(response.request.kind, 'order-settlement'); assert('absentAccounts' in response);
      assert(responseRows.length <= 256 && response.accounts.length <= 16 && Buffer.byteLength(JSON.stringify(response)) <= 8 * 1024 * 1024);
      responseRows.forEach(verifyOrderTransaction);
      assert(response.absentAccounts.every(address => !response.accounts.some(row => row.address === address)));
      if (c.scenario === 'pool-claim' && c.claimDispatches) {
        assert.equal(c.claimDispatches.length, c.slices, 'one original claim per unpaid slice');
        for (const claim of c.claimDispatches) {
          assert(response.accounts.some(account => account.address === claim.destination), 'derived child state included');
          assert(responseRows.some(row => row.account === claim.destination && verifyOrderTransaction(row).hash === claim.hash),
            'original child claim included');
        }
        const claim = c.claimDispatches[0];
        a.control.missingBoundary = `${claim.destination}:${claim.lt}:${claim.hash}`;
        const withoutClaim = await collectSpotOperationEvidence(manifest, a.source, a.store, parsed);
        assert(!withoutClaim.coverage.complete, 'a missing original claim must leave a gap on that child');
        a.control.missingBoundary = '';
      }
      if (c.scenario === 'unfunded-cancel') {
        assert.equal(request.funding, null);
        assert(response.absentAccounts.includes(c.wallets.orderPay));
        assert(!responseRows.some(row => row.account === c.wallets.orderPay), 'absence does not invent a failed wallet transaction');
        a.control.unprovenAbsence = c.wallets.orderPay;
        const missingAbsence = await collectSpotOperationEvidence(manifest, a.source, a.store, parsed);
        assert(!missingAbsence.coverage.complete && missingAbsence.coverage.gaps.some(g => g.code === 'current_wallet_absence_unproven'));
        a.control.unprovenAbsence = '';
        const bounced = rows.find(row => { const tx = verifyOrderTransaction(row).tx; return row.account === c.order
          && tx.inMessage?.info.type === 'internal' && tx.inMessage.info.bounced && tx.inMessage.info.src.toRawString() === c.wallets.orderPay; });
        assert(bounced, 'native never-funded withdrawal retains an original order bounce');
        const bounce = verifyOrderTransaction(bounced); a.control.missingBoundary = `${c.order}:${bounce.tx.lt}:${bounce.hash}`;
        const missingBounce = await collectSpotOperationEvidence(manifest, a.source, a.store, parsed);
        assert(!missingBounce.coverage.complete, 'current absence cannot replace the original failed withdrawal bounce/history');
        a.control.missingBoundary = '';
      }
      if (c.funding) {
        const changed = readSpotOperationRequest({ ...request, funding: { ...request.funding!, hash: '0'.repeat(64) } }, manifest);
        const missing = await collectSpotOperationEvidence(manifest, a.source, a.store, changed);
        assert(!missing.coverage.complete && missing.coverage.gaps.some(g => g.code === 'original_funding_dispatch_unobserved'));
      }
      a.control.missingAccount = c.order;
      const missingHistory = await collectSpotOperationEvidence(manifest, a.source, a.store, parsed);
      assert(!missingHistory.coverage.complete, 'closed current state cannot replace missing original order history');
      a.control.missingAccount = '';
      exported.push({ index, scenario: c.scenario, side: c.side, slices: c.slices, request, manifest, response,
        expected: { initialOwnerBalances: c.initialOwnerBalances, finalOwnerBalances: c.finalOwnerBalances, state: c.state } });
      console.log(index, c.side, c.scenario, c.slices, responseRows.length, response.absentAccounts.length);
    }
    if (selected) assert.equal(exported.length, new Set(selected).size, 'every requested original case must exist');
    if (output) { assert(isAbsolute(output)); writeFileSync(output, JSON.stringify({ schema: 'tonswap-native-order-collector-test-v1',
      qualification: 'Original native physical facts and actual observed getters under a synthetic current-head adapter. Original empty sandbox accounts exercise the proven-absence seam; no fabricated response envelope or live consensus claim.',
      capturePath: recordedPath(path), captureSha256: sha(bytes), cases: exported }, null, 2) + '\n', { flag: 'wx' }); }
    console.log('Current order-settlement collector native histories, exact funding dispatch and missing-history refusal passed.');
  } finally { Date.now = originalNow; }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

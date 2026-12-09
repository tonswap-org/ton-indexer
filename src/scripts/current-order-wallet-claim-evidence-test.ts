/** Original retained native cells under an explicit synthetic chain adapter.
 * No fixture envelope is manufactured or relabelled as live consensus. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { currentOrderRecoveryOriginals } from './support/currentDlmmOrderRecoveryFixture';
import { Cell } from '@ton/core';
import { hashReleaseManifest } from '../config/runtimeManifest';
import { boundaryState } from '../runtime/physicalEvidence';
import { readOrderWalletClaimRequest, collectOrderWalletClaimEvidence } from '../runtime/orderWalletClaimEvidence';
import type { CurrentOrderSettlementSpotRequest } from '../runtime/spotOperationRequest';
import { verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { t3Attempt, t3PathRoot } from '../ledger/currentT3Wire';
import { bindOrderCaptureTemplates, originalOrderCreations, scopedSpotEvidenceManifest, spotEvidenceFixtureAdapter } from './current-spot-operation-evidence-test';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function checkAccountClaims(folder:string, output?:string) {
  const exported=[];
  for (const c of currentOrderRecoveryOriginals(folder).filter(c=>c.mode.startsWith('failed-'))) {
    const p=c.original, manifest=c.binding.identity.release;
    const all=c.completeTransactions as OrderTransactionEvidence[], funding=c.actions.find((a:{kind:string})=>a.kind==='fund');
    const request:CurrentOrderSettlementSpotRequest={kind:'order-settlement',network:'localnet',releaseId:manifest.releaseId,manifestHash:manifest.manifestHash,
      owner:p.wallet,factory:p.factory,order:p.order,nonce:p.nonce,pool:p.pool,inputRoot:p.payRoot,termsBoc:p.termsBoc,termsHash:p.termsHash,
      funding:{sourceWallet:funding.destination,valueNano:funding.valueNano,bodyBoc:funding.bodyBoc,bodyHash:funding.bodyHash,lt:funding.lt,hash:funding.hash},
      creations:originalOrderCreations(all,p.factory,p.wallet,p.nonce)};
    const opening=c.mode==='failed-first-leg'?'closed':'failed';
    for(const stage of c.stages.filter((s:{stage:string})=>s.stage===opening||s.stage==='delivered')){
      const rows=all.slice(0,stage.transactionCount),after=all.slice(stage.transactionCount);
      const now=Math.max(...rows.map(e=>verifyOrderTransaction(e).tx.now));
      const accounts=c.currentAccounts.map((a:{address:string;originalShardAccountBoc:string})=>({address:a.address,
        shardAccountBoc:after.find(e=>e.account===a.address)?.beforeShardAccountBoc??a.originalShardAccountBoc}));
      const adapter=spotEvidenceFixtureAdapter(manifest,accounts,rows,now);
      const oldClock=Date.now;
      try{
        Date.now=()=>now*1000;
        const parsed=readOrderWalletClaimRequest(request,manifest);
        const evidence=await collectOrderWalletClaimEvidence(manifest,adapter.source,adapter.store,parsed);
        assert(evidence.coverage.complete,JSON.stringify(evidence.coverage));
        assert('accounts' in evidence.claims);
        assert.equal(evidence.claims.accounts.length,stage.stage===opening?1:0);
        for(const claim of evidence.claims.accounts){assert.equal(claim.account,c.recovery.recordAccount);assert.equal(claim.attemptBoc,c.recovery.attemptBoc);}
        exported.push({scenario:c.mode,fee:c.config,stage:stage.stage,original:p,manifest,evidence,wallet:c.binding.wallets.orderPay.address});
        adapter.control.missingAccount=p.order;
        const missing=await collectOrderWalletClaimEvidence(manifest,adapter.source,adapter.store,parsed);
        assert(!missing.coverage.complete);
        console.log(c.mode,c.config,stage.stage,evidence.claims.accounts.length);
      }finally{Date.now=oldClock;}
    }
  }
  assert.equal(exported.length,8);
  if(output)writeFileSync(output,JSON.stringify(exported)+'\n',{flag:'wx'});
}
async function main() {
  if(process.argv[2]==='--records')return checkAccountClaims(process.argv[3],process.argv[4]);
  const path = process.argv[2], output = process.argv[3]; assert(path && isAbsolute(path));
  const bytes = readFileSync(path), capture = JSON.parse(bytes.toString());
  // The web producer (tests/wire/nativeTwapPhysical.native.test.ts) names the contracts build it ran on.
  const buildDir = process.env.TONSWAP_CONTRACT_BUILD_DIR; assert(buildDir && isAbsolute(buildDir), 'TONSWAP_CONTRACT_BUILD_DIR must name the capture build');
  const build = JSON.parse(readFileSync(join(buildDir, 'manifest.json'), 'utf8'));
  assert.equal(capture.schema, 'tonswap-order-physical-native-v2'); assert.equal(capture.buildHash, build.buildHash);
  for (const name of ['SpotOrderFactory', 'SpotOrder', 'DlmmPool', 'T3Wallet', 'T3RecoveryProof']) assert(capture.artifacts[name], name);
  for (const [name, artifact] of Object.entries(capture.artifacts) as [string, any][]) assert.equal(artifact.codeHash, build.targets[name]?.codeHash, name);
  const exported: unknown[] = [], originalNow = Date.now;
  let tested = 0, selectedClaims = 0;
  try {
    for (const [index, c] of capture.cases.entries() as IterableIterator<[number, any]>) {
      const rows = c.transactions as OrderTransactionEvidence[]; rows.forEach(verifyOrderTransaction);
      const manifest = scopedSpotEvidenceManifest(c.pool.address, c.pool.dataBoc, c.tokens);
      bindOrderCaptureTemplates(manifest,build.targets);
      const factory = c.currentAccounts.find((r: any) => r.address === c.factory), order = c.currentAccounts.find((r: any) => r.address === c.order);
      manifest.contracts.SpotOrderFactory = { address: c.factory, codeHash: Cell.fromBase64(boundaryState(c.factory, factory.shardAccountBoc, 1).state.codeBoc!).hash().toString('hex') };
      manifest.templates.SpotOrder = Cell.fromBase64(boundaryState(c.order, order.shardAccountBoc, 1).state.codeBoc!).hash().toString('hex');
      assert.equal(manifest.contracts.SpotOrderFactory.codeHash, capture.artifacts.SpotOrderFactory.codeHash);
      assert.equal(manifest.templates.SpotOrder, capture.artifacts.SpotOrder.codeHash);
      // Transaction-driven release: the case's GasVault job pokes automated orders through the factory.
      manifest.contracts.GasVault = { ...manifest.contracts.GasVault!, address: c.gasVault }; manifest.manifestHash = hashReleaseManifest(manifest);
      const request: CurrentOrderSettlementSpotRequest = { kind: 'order-settlement', network: 'localnet', releaseId: manifest.releaseId,
        manifestHash: manifest.manifestHash, owner: c.owner, factory: c.factory, order: c.order, nonce: c.nonce, pool: c.pool.address,
        inputRoot: c.tokens[c.side].root, termsBoc: c.termsBoc, termsHash: Cell.fromBase64(c.termsBoc).hash().toString('hex'), funding: c.funding, creations: originalOrderCreations(rows, c.factory, c.owner, c.nonce) };
      if (c.side !== 0) { assert.throws(() => readOrderWalletClaimRequest(request, manifest), { status: 400 }); continue; }
      if (!c.funding) continue; // An uncreated input wallet has no claim history.
      tested++; Date.now = () => c.now * 1000;
      const parsed = readOrderWalletClaimRequest(request, manifest), a = spotEvidenceFixtureAdapter(manifest, c.currentAccounts.filter((account: any) => {
        const state = boundaryState(account.address, account.shardAccountBoc, 1).state;
        // Unrelated x6 vendor-wallet library references are not part of this T3
        // recovery read; leave their original capture bytes intact.
        return !state.codeBoc || !Cell.fromBase64(state.codeBoc).isExotic;
      }), rows, c.now, c.getters);
      const response = await collectOrderWalletClaimEvidence(manifest, a.source, a.store, parsed);
      assert.equal(response.coverage.complete, true, `${index} ${c.scenario}: ${JSON.stringify(response.coverage)}`);
      assert.equal(response.order.address, c.order); assert.equal(response.wallet.address, c.wallets.orderPay);
      assert.deepEqual(response.request, { kind: 'order-settlement', owner: c.owner, order: c.order, nonce: c.nonce,
        termsHash: request.termsHash, fundingBodyHash: c.funding.bodyHash });
      assert.deepEqual(response.asOf, { masterchainSeqno: 1, unixTime: c.now, blockRootHash: '1'.repeat(64) });
      const claimCount = (claims: typeof response.claims) => 'accounts' in claims ? claims.accounts.length : claims.records.length;
      const count = claimCount(response.claims);
      assert(count <= 32 && Buffer.byteLength(JSON.stringify(response)) <= 8 * 1024 * 1024);
      if ('accounts' in response.claims) {
        assert(manifest.templates.T3WalletRecord);
        for (const row of response.claims.accounts) {
          assert.equal(row.account, c.recovery.account);
          assert.equal(row.attemptBoc, c.recovery.attemptBoc);
          assert(verifyOrderTransaction(row.transferTransaction).succeeded && verifyOrderTransaction(row.orderTransaction).succeeded);
          assert.equal(row.transferTransaction.account, c.wallets.orderPay);
          assert.equal(row.orderTransaction.account, c.order);
          selectedClaims++;
        }
      } else {
        assert(response.claims.failures.length <= 32);
        for (const record of response.claims.records) {
          const original = verifyOrderTransaction(record.transferTransaction);
          assert.equal(record.transferTransaction.account, c.wallets.orderPay); assert.equal(String(original.tx.lt), record.originLt);
          assert(!record.burn && record.owner === c.order);
          assert.equal(t3PathRoot(BigInt(record.id), Cell.fromBase64(record.recordBoc), Cell.fromBase64(record.proofBoc)).toString(16).padStart(64, '0'), response.claims.root);
          const attempt = t3Attempt(Cell.fromBase64(record.recordBoc).refs[0]);
          assert(record.failed || response.claims.failures.some(f => f.attemptHash === attempt.cell.hash().toString('hex')));
          selectedClaims++;
        }
      }
      if (c.expectedClaimCount !== undefined) assert.equal(count, c.expectedClaimCount);
      else if (!String(c.scenario).includes('recovery')) assert.equal(count, 0, 'successful transfers do not become recovery candidates');
      for (const missingAccount of [c.order, c.wallets.orderPay, c.factory]) {
        a.control.missingAccount = missingAccount;
        const missing = await collectOrderWalletClaimEvidence(manifest, a.source, a.store, parsed);
        assert.equal(missing.coverage.complete, false, missingAccount); assert.equal(claimCount(missing.claims), 0);
      }
      a.control.missingAccount = c.wallets.ownerReceive ?? c.wallets.owner?.[1];
      assert.equal((await collectOrderWalletClaimEvidence(manifest, a.source, a.store, parsed)).coverage.complete, true,
        'unrelated output history cannot gate the order input-wallet recovery proof');
      a.control.missingAccount = '';
      const changed = readOrderWalletClaimRequest({ ...request, funding: { ...request.funding!, hash: '0'.repeat(64) } }, manifest);
      const wrongFunding = await collectOrderWalletClaimEvidence(manifest, a.source, a.store, changed);
      assert(!wrongFunding.coverage.complete && wrongFunding.coverage.gaps.some(g => g.code === 'original_funding_dispatch_unobserved'));
      assert.equal(claimCount(wrongFunding.claims), 0);
      const unfunded = await collectOrderWalletClaimEvidence(manifest, a.source, a.store, readOrderWalletClaimRequest({ ...request, funding: null }, manifest));
      assert(!unfunded.coverage.complete && claimCount(unfunded.claims) === 0);
      const before = a.control.reads; await collectOrderWalletClaimEvidence(manifest, a.source, a.store, parsed); assert(a.control.reads > before);
      await assert.rejects(collectOrderWalletClaimEvidence(manifest, a.source, a.store, parsed, AbortSignal.abort()), { name: 'AbortError' });
      exported.push({ index, scenario: c.scenario, request, manifest, response });
      console.log(index, c.scenario, 'claims', count);
    }
    assert(tested > 0);
    if (output) { assert(isAbsolute(output)); writeFileSync(output, JSON.stringify({ schema: 'tonswap-order-wallet-claim-collector-test-v1',
      scope: 'Original native account/transaction facts, synthetic current-head and getter adapter. No live release qualification.',
      capturePath: path, captureSha256: sha(bytes), tested, selectedClaims, cases: exported }, null, 2) + '\n', { flag: 'wx' }); }
    console.log(`Order wallet claims: ${tested} original funded T3 cases, ${selectedClaims} selected current failed claims, release/head/current reads and missing-history/funding refusal passed.`);
  } finally { Date.now = originalNow; }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

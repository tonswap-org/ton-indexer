import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { recordedPath } from './support/recordedPath';
import { Cell } from '@ton/core';
import { boundaryState } from '../runtime/physicalEvidence';
import { activeOrderAccount, orderShard, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { currentPerpsBindingFromManifest, inspectNativePerpsEvidence, decodeNativePerpsRiskState, type NativePerpsProofBinding } from '../ledger/currentPerpsProof';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';
import { collectPerpsExecutionEvidence, collectPerpsOperationEvidence, readCurrentPerpsEngine, readCurrentPerpsRiskVault, readPerpsOperationRequest } from '../runtime/perpsOperationEvidence';
import { originalProductCaptureAdapter } from './current-launchpad-native-evidence-test';

export function perpsNativeManifest(c: any) {
  const raw = (value: any): string => { if (typeof value === 'string') { assert(/^0:[0-9a-f]{64}$/.test(value)); return value; }
    assert(value?.workChain === 0 && value.hash?.type === 'Buffer' && value.hash.data?.length === 32); return '0:' + Buffer.from(value.hash.data).toString('hex'); };
  // The capture must have recorded the same RiskVault relay that the release deployer binds.
  const b = c.binding, p = c.request, base = runtimeManifestFixture();
  const role = (key: keyof typeof base.contracts, address: any, hash?: string) => ({ ...base.contracts[key]!, address: raw(address), ...(hash ? { codeHash: hash } : {}) });
  assert(b.activityRelay && raw(b.activityRelay) === raw(b.feeSink), 'release RiskVault relay');
  return { ...base, network: 'ton:localnet' as const, releaseId: p.releaseId, manifestHash: p.manifestHash,
    contracts: { ...base.contracts, PerpsEngine: role('PerpsEngine', b.engine, b.engineHash), RiskVault: role('RiskVault', b.riskVault, b.riskVaultHash),
      Governance: role('Governance', b.governance), FeeRouter: role('FeeRouter', b.feeSink), Treasury: role('Treasury', b.treasury), T3Hub: role('T3Hub', b.t3Root, b.t3MasterHash) },
    templates: { ...base.templates, T3Wallet: b.t3WalletHash, DlmmPool: b.poolHash,
      T3WalletRecord: b.walletRecordHash,
      JettonOwedAccount: b.debtAccountHash ?? base.templates.JettonOwedAccount,
      ...(b.proofCodeHash ? { T3RecoveryProof: b.proofCodeHash } : {}) },
    tokens: [{ symbol: 'T3', root: raw(b.t3Root), decimals: 9, masterCodeHash: b.t3MasterHash, walletCodeHash: b.t3WalletHash }],
    perpsMarkets: b.markets.map(([marketId, address]: [number, any]) => ({ ...base.perpsMarkets.find(m => m.marketId === marketId)!, marketId, pool: raw(address) })),
    // The engine's launch pools are the release spot pools.
    spotMarkets: b.launchPools.map((pool: any, i: number) => ({ ...base.spotMarkets[i]!, pool: raw(pool) })) };
}
export function checkNativeRiskRelay(c: any, binding: NativePerpsProofBinding) {
  const current = c.currentAccounts.find((entry: { address: string }) => entry.address === c.request.riskVault);
  assert(current);
  const state = orderShard(current.shardAccountBoc, current.address).shard.account?.storage.state;
  assert(state?.type === 'active' && state.state.data);
  const data = state.state.data, manifest = perpsNativeManifest(c);
  assert(readCurrentPerpsRiskVault(data, manifest, true));
  assert(decodeNativePerpsRiskState(data, binding));
  const missingRelay = new Cell({ bits: data.bits.substring(0, data.bits.length - 267), refs: data.refs });
  assert.throws(() => readCurrentPerpsRiskVault(missingRelay, manifest, true));
  assert.throws(() => decodeNativePerpsRiskState(missingRelay, binding));
}
/** Normalize only recorded transport shapes. Current ShardAccounts and getters
 * remain original producer observations; prior preparation heads are not reused. */
export function perpsOriginalAdapter(c: any) {
  assert(Array.isArray(c.currentAccounts) && c.currentAccounts.length > 0 && Array.isArray(c.readSnapshots));
  const final = c.readSnapshots.at(-1); assert(final?.response?.head && final.calls.length === final.response.results.length);
  const calls: any[] = [], results: any[] = [], head = final.response.head;
  for (const observed of c.currentAccounts) {
    assert(typeof observed.address === 'string' && typeof observed.shardAccountBoc === 'string');
    const state = boundaryState(observed.address, observed.shardAccountBoc, head.seqno).state;
    calls.push({ kind: 'account', address: observed.address }); results.push({ kind: 'account', state: state.accountState === 'uninitialized' ? 'uninit' : state.accountState,
      balance: state.balance, lastTx: { lt: state.lastTxLt, hash: Buffer.from(state.lastTxHash!, 'base64').toString('hex') }, code: state.codeBoc, data: state.dataBoc });
  }
  for (let i = 0; i < final.calls.length; i++) if (final.calls[i].kind === 'getter') {
    const call = final.calls[i]; calls.push({ ...call, args: call.args.map((arg: any) => arg.type === 'int' ? arg : { type: arg.type, cell: arg.cellBoc }) });
    results.push(final.response.results[i]);
  }
  return originalProductCaptureAdapter({ head, calls, results, completeTransactions: c.transactions });
}
async function main() {
  const [directory, output, mode] = process.argv.slice(2); assert(directory && isAbsolute(directory)); assert(mode === undefined || mode === '--state-only');
  const cases: unknown[] = [], now = Date.now;
  try {
    for (const file of readdirSync(directory).filter(f => f.endsWith('.json')).sort()) {
      const bytes = readFileSync(join(directory, file)), c = JSON.parse(bytes.toString()), manifest = perpsNativeManifest(c), parsed = readPerpsOperationRequest(c.request, manifest);
      let states = 0;
      for (const evidence of (c.completeTransactions ?? c.transactions) as OrderTransactionEvidence[]) if ([c.request.engine, c.request.riskVault].includes(evidence.account)) {
        const tx = verifyOrderTransaction(evidence), engine = evidence.account === c.request.engine, pin = manifest.contracts[engine ? 'PerpsEngine' : 'RiskVault'].codeHash;
        for (const shard of [tx.before, tx.after]) if (shard.account?.storage.state.type === 'active') {
          const data = activeOrderAccount(shard, pin).data;
          if (engine) readCurrentPerpsEngine(data, manifest); else readCurrentPerpsRiskVault(data, manifest); states++;
        }
      }
      assert(states > 0); let response: unknown = null;
      if (mode !== '--state-only') {
        const a = c.head ? originalProductCaptureAdapter(c) : perpsOriginalAdapter(c); Date.now = () => a.head.utime * 1000;
        const operation = await collectPerpsOperationEvidence(manifest, a.source, a.store, parsed).catch(error => { console.error(file, a.control, a.refusedAccounts); throw error; }); assert(operation.coverage.complete, JSON.stringify(operation.coverage)); response = operation;
        if (/^profit-plain-open-/.test(file)) {
          // The signing wallet's transaction admits the order. Its separate fill must be linked and confirmed.
          assert(operation.completion?.start && operation.completion.sender, file);
          const proof = inspectNativePerpsEvidence(parsed.request, currentPerpsBindingFromManifest(manifest), operation.transactions);
          assert.equal(proof.status, 'confirmed', file);
          assert('transactionHash' in proof && proof.transactionHash === operation.completion.end.hash, file);
        }
        if (c.request.kind === 'close') {
          const positive = await collectPerpsExecutionEvidence(manifest, a.source, a.store, parsed);
          if (/^profit-plain-close-/.test(file)) assert(positive.coverage.complete, JSON.stringify(positive.coverage));
          if (positive.coverage.complete) {
            assert.equal(positive.schema, 'tonswap-perps-execution-evidence-v1');
            assert(positive.transactions.every(row => verifyOrderTransaction(row).tx.lt >= BigInt(c.request.dispatch.lt)));
          } else assert.equal(positive.transactions.length, 0);
          const wrong = readPerpsOperationRequest({ ...c.request, dispatch: { ...c.request.dispatch, hash: '0'.repeat(64) } }, manifest);
          const incomplete = await collectPerpsExecutionEvidence(manifest, a.source, a.store, wrong);
          assert(!incomplete.coverage.complete && incomplete.transactions.length === 0);
        }
        // Withholding an account the operation reaches makes its evidence incomplete. An addMargin whose T3 meets the
        // engine's frozen T3 wallet (incoming-failed) stops at that wallet and never reaches the
        // engine, so there each account the evidence carries is withheld instead; every other operation reaches the engine.
        const carried = [...new Set(operation.transactions.map(row => row.account))];
        const stopped = /^incoming-failed-/.test(file);
        assert.equal(carried.includes(c.request.engine), !stopped, `${file}: ${stopped ? 'stops before' : 'reaches'} the engine`);
        for (const account of stopped ? carried.filter(account => account !== c.request.owner) : [c.request.engine]) {
          a.control.missingAccount = account; assert(!(await collectPerpsOperationEvidence(manifest, a.source, a.store, parsed)).coverage.complete, `${file}: ${account} withheld`);
        }
        a.control.missingAccount = '';
        const wrong = readPerpsOperationRequest({ ...c.request, dispatch: { ...c.request.dispatch, hash: '0'.repeat(64) } }, manifest);
        assert(!(await collectPerpsOperationEvidence(manifest, a.source, a.store, wrong)).coverage.complete);
        const abort = new AbortController(); abort.abort(); await assert.rejects(collectPerpsOperationEvidence(manifest, a.source, a.store, parsed, abort.signal));
      }
      cases.push({ file, sourceSha256: createHash('sha256').update(bytes).digest('hex'), request: c.request, manifest, states, response }); console.log(file, states, 'original current product states', mode ?? 'operation');
    }
    if (output) { assert(isAbsolute(output)); writeFileSync(output, JSON.stringify({ schema: 'tonswap-native-perps-collector-test-v1',
      qualification: 'Original native cells with explicitly synthetic sandbox release/head binding. State-only mode does not qualify operation collection. No deployment/consensus authority.',
      scope: mode === '--state-only' ? 'original-product-state-only' : 'operation', directory: recordedPath(directory), cases }, null, 2) + '\n', { flag: 'wx' }); }
  } finally { Date.now = now; }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });

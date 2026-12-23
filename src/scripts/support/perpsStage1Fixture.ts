import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Address } from '@ton/core';
import type { OrderTransactionEvidence } from '../../orders/evidence';
import type { NativePerpsProofBinding, PerpsEvidenceRequest } from '../../ledger/currentPerpsProof';
import { unpackStage1Cells } from '../stage1/perpsStage1Pack';

/* The stage-1 Perps sandbox captures (src/scripts/stage1/perps-stage1-producer.ts). They are original cells from the
 * contracts' @ton/sandbox emulator on a scripted price pool: they qualify the stage-1 layout, events and arithmetic,
 * and nothing about a deployment. RECAPTURE (I4) when the stage-1 contracts freeze. */
export type PerpsStage1Step = { label: string; from: number; to: number; request?: PerpsEvidenceRequest; note?: string };
export type PerpsStage1Case = {
  name: string; description: string; owner: string; other: string; binding: NativePerpsProofBinding; pool: string;
  /** Every successful transaction of the run, in execution order; the first `setup` deploy and fund the world. */
  rows: OrderTransactionEvidence[]; setup: number; steps: PerpsStage1Step[];
  /** The sandbox clock at the end of the run, and what its getters answered then for the T3 root and wallets. */
  now: number; getters: { address: string; method: string; args: { type: string; cell: string }[]; exitCode: number; stack: unknown[] }[];
  /** The binding as plain strings, for a release manifest. */
  identity: Record<string, any>;
  step(label: string): PerpsStage1Step & { rows: OrderTransactionEvidence[] };
  request(label: string): PerpsEvidenceRequest;
};
let loaded: { contractsCommit: string; cases: PerpsStage1Case[] } | undefined;
export function perpsStage1Fixture() {
  if (loaded) return loaded;
  const fixture = JSON.parse(gunzipSync(readFileSync(join(__dirname, '../fixtures/perps-stage1-sandbox.json.gz'))).toString());
  if (fixture.schema !== 'tonswap-perps-stage1-sandbox-v1') throw Error('Unexpected stage-1 Perps fixture');
  const cells = unpackStage1Cells(fixture.cells).map(cell => cell.toBoc().toString('base64'));
  const cases: PerpsStage1Case[] = fixture.cases.map((c: any): PerpsStage1Case => {
    const a = (v: string) => Address.parse(v), b = c.binding;
    const rows: OrderTransactionEvidence[] = c.transactions.map((t: any) => ({ account: t.account, transactionBoc: cells[t.tx], beforeShardAccountBoc: cells[t.before], afterShardAccountBoc: cells[t.after] }));
    const binding: NativePerpsProofBinding = { network: 'localnet', releaseId: 'perps-stage1-sandbox', manifestHash: 'ab'.repeat(32), riskVaultHash: b.riskVaultHash, proofCodeHash: b.proofCodeHash,
      perps: { activityRelay: a(b.activityRelay), engine: a(b.engine), engineHash: b.engineHash, governance: a(b.governance), feeSink: a(b.feeSink), treasury: a(b.treasury), riskVault: a(b.riskVault),
        t3Root: a(b.t3Root), t3MasterHash: b.t3MasterHash, t3WalletHash: b.t3WalletHash, walletRecordHash: b.walletRecordHash, debtAccountHash: b.debtAccountHash, poolHash: b.poolHash,
        markets: new Map([[1, a(b.pool)]]), launchPools: b.launchPools.map(a) } };
    const step = (label: string) => { const found = c.steps.filter((s: PerpsStage1Step) => s.label === label); if (found.length !== 1) throw Error(`Stage-1 case ${c.name} has no single step ${label}`); return { ...found[0], rows: rows.slice(found[0].from, found[0].to) }; };
    return { name: c.name, description: c.description, owner: c.owner, other: c.other, binding, pool: b.pool, rows, setup: c.setup, steps: c.steps, step, now: c.now, getters: c.getters, identity: b,
      request: label => { const r = step(label).request; if (!r) throw Error(`Stage-1 step ${label} is not an owner request`); return r; } };
  });
  return loaded = { contractsCommit: fixture.contractsCommit as string, cases };
}
export function perpsStage1Case(name: string) {
  const found = perpsStage1Fixture().cases.find(c => c.name === name); if (!found) throw Error(`No stage-1 Perps case ${name}`); return found;
}

/** A chain source and evidence store over one case, as the other native captures are served: every account's current
 * state is its last retained boundary, every transaction is retained, and the getters are the sandbox's own answers
 * at the end of the run. The head is a mock one second after the run; nothing here is a deployment's. */
export function perpsStage1Adapter(c: PerpsStage1Case) {
  // Loaded on use: the adapter lives beside the launchpad captures it was written for.
  const { originalProductCaptureAdapter } = require('../current-launchpad-native-evidence-test') as typeof import('../current-launchpad-native-evidence-test');
  const { boundaryState } = require('../../runtime/physicalEvidence') as typeof import('../../runtime/physicalEvidence');
  const head = { seqno: 1000, utime: c.now + 1, rootHashHex: 'cd'.repeat(32) }, latest = new Map<string, OrderTransactionEvidence>();
  for (const row of c.rows) latest.set(row.account, row);
  const calls: unknown[] = [], results: unknown[] = [];
  for (const [address, row] of latest) {
    const state = boundaryState(address, row.afterShardAccountBoc, head.seqno).state;
    calls.push({ kind: 'account', address }); results.push({ kind: 'account', state: state.accountState === 'uninitialized' ? 'uninit' : state.accountState, balance: state.balance,
      lastTx: { lt: state.lastTxLt, hash: Buffer.from(state.lastTxHash!, 'base64').toString('hex') }, code: state.codeBoc, data: state.dataBoc });
  }
  for (const g of c.getters) { calls.push({ kind: 'getter', address: g.address, method: g.method, args: g.args }); results.push({ kind: 'getter', exitCode: g.exitCode, stack: g.stack }); }
  return originalProductCaptureAdapter({ head, calls, results, completeTransactions: c.rows });
}
/** The release manifest that names the case's contracts: market 1 at the scripted pool, and no launch pools. */
export function perpsStage1Manifest(c: PerpsStage1Case) {
  const { perpsNativeManifest } = require('../current-perps-native-evidence-test') as typeof import('../current-perps-native-evidence-test');
  return perpsNativeManifest({ binding: { ...c.identity, markets: [[1, c.pool]] }, request: { releaseId: c.binding.releaseId, manifestHash: c.binding.manifestHash } });
}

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
    return { name: c.name, description: c.description, owner: c.owner, other: c.other, binding, pool: b.pool, rows, setup: c.setup, steps: c.steps, step,
      request: label => { const r = step(label).request; if (!r) throw Error(`Stage-1 step ${label} is not an owner request`); return r; } };
  });
  return loaded = { contractsCommit: fixture.contractsCommit as string, cases };
}
export function perpsStage1Case(name: string) {
  const found = perpsStage1Fixture().cases.find(c => c.name === name); if (!found) throw Error(`No stage-1 Perps case ${name}`); return found;
}

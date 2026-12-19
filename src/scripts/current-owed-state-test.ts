import assert from 'node:assert/strict';
import { Address, beginCell, Cell, Dictionary } from '@ton/core';
import { runtimeManifestFixture, runtimeAddress } from './fixtures/runtimeManifest';
import { readHolderLedger } from '../runtime/currentOwedState';

/** Candidate holder layouts end with the release-bound activity relay (platform_activity.tolk
 * platform_activity_peer, governance_activity.tolk governance_relay): GovernanceAssets and
 * RiskVaultStorage carry `activity: RemainingBitsAndRefs`, one basechain address that a
 * tonswap-release-v2 deployment binds to its FeeRouter. */
const v2 = runtimeManifestFixture();
const a = (value: string) => Address.parse(value);
const slots = (manifest: typeof v2) => {
  const d = Dictionary.empty(Dictionary.Keys.Uint(8), { serialize: (slot: Cell, b) => { b.storeSlice(slot.beginParse()); }, parse: s => s.asCell() });
  d.set(0, beginCell().storeAddress(a(manifest.tokens[0].root)).storeAddress(a(runtimeAddress(77))).storeUint(0, 32).storeCoins(0).storeBit(false).storeRef(beginCell().endCell()).endCell());
  return d;
};
const ledger = (manifest: typeof v2, managed: boolean) => {
  // Slots, owed totals, the debt journal (next id, journal hash), and a managed holder's recovery dictionary.
  const b = beginCell().storeDict(slots(manifest)).storeDict(Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Cell())).storeUint(0, 64).storeUint(0, 256);
  if (managed) b.storeMaybeRef(null);
  return b.endCell();
};
const tail = (b: ReturnType<typeof beginCell>, relay: string | null, extra: boolean) => { if (relay) b.storeAddress(a(relay)); if (extra) b.storeBit(false); return b; };
// GovernanceAssets: jetton, sweeps, treasury, guardian (absent or a basechain wallet), then the activity relay.
const governance = (manifest: typeof v2, relay: string | null, extra = false, phase = 1, guardian: Address | null = a(runtimeAddress(4243))) => beginCell().storeUint(phase, 8).storeAddress(null).storeUint(0, 32).storeUint(0, 64).storeUint(0, 32)
  .storeRef(tail(beginCell().storeRef(ledger(manifest, false)).storeRef(beginCell().endCell()).storeAddress(a(manifest.contracts.Treasury!.address)).storeAddress(guardian), relay, extra).endCell())
  .storeBit(false).storeMaybeRef(null).storeUint(0, 16).storeRef(beginCell().endCell()).storeRef(beginCell().endCell()).endCell();
const risk = (manifest: typeof v2, relay: string | null, extra = false) => tail(beginCell().storeAddress(a(manifest.contracts.Governance!.address)).storeBit(false)
  .storeAddress(a(manifest.contracts.Treasury!.address)).storeRef(ledger(manifest, true)).storeRef(beginCell().endCell()).storeMaybeRef(null).storeMaybeRef(null).storeUint(0, 16), relay, extra).endCell();

let checks = 0;
for (const [role, data] of [['Governance', governance], ['RiskVault', risk]] as const) {
  const holder = (m: typeof v2) => m.contracts[role]!.address, feeRouter = (m: typeof v2) => m.contracts.FeeRouter!.address;
  const read = (m: typeof v2, cell: Cell) => readHolderLedger(cell, role, m, holder(m));
  // A v2 release binds the relay to its FeeRouter: the deployed state must name exactly that peer.
  assert.equal(read(v2, data(v2, feeRouter(v2))).slots.get(0)?.master, v2.tokens[0].root, `${role}: release-bound activity relay`); checks++;
  for (const cell of [data(v2, null), data(v2, runtimeAddress(4242)), data(v2, feeRouter(v2), true)]) { assert.throws(() => read(v2, cell), `${role}: unbound, foreign or trailing activity tail`); checks++; }
}
// Governance phases: 0 setup, 1 governed, 2 sealed (GOV_SEAL); there is no other.
for (const phase of [0, 1, 2]) { assert.equal(readHolderLedger(governance(v2, v2.contracts.FeeRouter!.address, false, phase), 'Governance', v2, v2.contracts.Governance!.address).slots.size, 1); checks++; }
assert.throws(() => readHolderLedger(governance(v2, v2.contracts.FeeRouter!.address, false, 3), 'Governance', v2, v2.contracts.Governance!.address)); checks++;
// The guardian sits between the treasury and the relay: absent or a basechain wallet, never a masterchain address.
assert.equal(readHolderLedger(governance(v2, v2.contracts.FeeRouter!.address, false, 2, null), 'Governance', v2, v2.contracts.Governance!.address).slots.size, 1); checks++;
assert.throws(() => readHolderLedger(governance(v2, v2.contracts.FeeRouter!.address, false, 2, new Address(-1, Buffer.alloc(32, 7))), 'Governance', v2, v2.contracts.Governance!.address)); checks++;
// BuybackStorage ends with lastSwapAt and the optional latest dispatch (query id, amount, the swap time it replaced).
const buyback = (attempt: 'none' | 'some' | 'absent') => {
  const b = beginCell().storeRef(beginCell().storeAddress(a(v2.contracts.Governance!.address)).storeAddress(a(v2.contracts.Treasury!.address)).storeAddress(a(v2.contracts.GasVault!.address)).endCell())
    .storeMaybeRef(null).storeRef(ledger(v2, true)).storeRef(beginCell().endCell()).storeCoins(5).storeCoins(7).storeUint(600, 32);
  if (attempt === 'none') b.storeBit(false); else if (attempt === 'some') b.storeBit(true).storeUint(9, 64).storeCoins(5).storeUint(0, 32);
  return b.endCell();
};
for (const attempt of ['none', 'some'] as const) { assert.equal(readHolderLedger(buyback(attempt), 'BuybackExecutor', v2, v2.contracts.BuybackExecutor!.address).slots.size, 1); checks++; }
assert.throws(() => readHolderLedger(buyback('absent'), 'BuybackExecutor', v2, v2.contracts.BuybackExecutor!.address), 'storage without the dispatch field'); checks++;
console.log(`Current owed holder layouts: ${checks} Governance/RiskVault activity-relay, Governance phase and BuybackExecutor dispatch checks passed.`);

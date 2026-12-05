import assert from 'node:assert/strict';
import { Address, beginCell, Cell } from '@ton/core';
import { runtimeManifestFixture, runtimeAddress } from './fixtures/runtimeManifest';
import { currentOptionFactoryPeers } from '../runtime/optionsOperationEvidence';

/** Candidate OptionFactory peers (contracts/options/factory_types.tolk FactoryPeers) end with
 * `activity: RemainingBitsAndRefs`: the activity relay a tonswap-release-v2 release binds to its FeeRouter. */
const v2 = runtimeManifestFixture({ schema: 'tonswap-release-v2' }), v1 = runtimeManifestFixture({ schema: 'tonswap-release-v1' }), vault = runtimeAddress(0x515);
const template = (bits: number) => beginCell().storeUint(bits, 16).endCell();
const shout = template(1), outperf = template(2);
const manifest = (m: typeof v2) => ({ ...m, templates: { ...m.templates, ShoutOption: shout.hash().toString('hex'), OutperformanceOption: outperf.hash().toString('hex') } });
const peers = (m: typeof v2, relay: string | null, extra = false) => {
  const b = beginCell().storeAddress(Address.parse(vault)).storeAddress(Address.parse(m.contracts.OptionSeriesManager!.address)).storeRef(shout).storeRef(outperf);
  if (relay) b.storeAddress(Address.parse(relay)); if (extra) b.storeBit(true);
  return b.endCell();
};
let checks = 0;
const m2 = manifest(v2), m1 = manifest(v1), feeRouter = m2.contracts.FeeRouter!.address;
assert.equal(currentOptionFactoryPeers(peers(m2, feeRouter), m2, vault), true, 'v2 factory bound to the release FeeRouter'); checks++;
for (const cell of [peers(m2, null), peers(m2, runtimeAddress(0x999)), peers(m2, feeRouter, true)]) { assert.equal(currentOptionFactoryPeers(cell, m2, vault), false); checks++; }
assert.equal(currentOptionFactoryPeers(peers(m2, feeRouter), m2, runtimeAddress(0x516)), false, 'another vault'); checks++;
assert.equal(currentOptionFactoryPeers(peers(m1, null), m1, vault), true, 'a release without a relay'); checks++;
assert.equal(currentOptionFactoryPeers(peers(m1, m1.contracts.FeeRouter!.address), m1, vault), false); checks++;
assert.equal(currentOptionFactoryPeers(beginCell().storeRef(Cell.EMPTY).endCell(), m2, vault), false, 'malformed peers'); checks++;
console.log(`Current Options factory peers: ${checks} activity-relay checks passed.`);

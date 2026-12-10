import assert from 'node:assert/strict';
import { Address, beginCell, Cell } from '@ton/core';
import { currentT3Fixture } from './support/currentT3Fixture';
import { readHubFields } from '../ledger/currentT3State';
import { currentT3HistoricalConfig } from '../ledger/currentT3Proof';
import { runtimeAddress } from './fixtures/runtimeManifest';

/** A release deploys T3Hub before FeeRouter (FeeRouter's StateInit names the hub), then governance binds the hub's
 * write-once activity relay (T3GV action 5). Receipt history therefore starts with the unbound config. */
async function main() {
  const f = currentT3Fixture(), last = f.hubRows.at(-1)!, state = await f.stateAt(f.hub, last.raw.lt, last.raw.hash);
  assert(state?.state.dataBoc);
  const data = Cell.fromBase64(state.state.dataBoc), config = data.refs[0], prefix = readHubFields(data, true).immutableConfigHash;
  // The same hub state with its config ref replaced: an unbound relay (addr_none, what the hub writes until the
  // binding), a bound relay, or no relay field at all.
  const withConfig = (tail: (b: ReturnType<typeof beginCell>) => void) => {
    const c = beginCell().storeBits(config.bits.substring(0, 604)); // governance, proof hash, amp, rent, policies bit
    for (const ref of config.refs) c.storeRef(ref); tail(c);
    const d = beginCell().storeRef(c.endCell()); for (const ref of data.refs.slice(1)) d.storeRef(ref);
    return readHubFields(d.endCell(), true);
  };
  const relay = runtimeAddress(4242), other = runtimeAddress(4343);
  let checks = 0;
  // No candidate hub writes a config that ends before the relay field.
  assert.throws(() => withConfig(() => {}), /out of bounds/, 'a config without the relay field'); checks++;
  const nul = withConfig(b => b.storeAddress(null)), bound = withConfig(b => b.storeAddress(Address.parse(relay)));
  const foreign = withConfig(b => b.storeAddress(Address.parse(other)));
  assert.equal(nul.activity, null); assert.equal(bound.activity, relay);
  for (const s of [nul, bound, foreign]) assert.equal(s.immutableConfigHash, nul.immutableConfigHash, 'the relay is outside the immutable config');
  assert.equal(prefix, nul.immutableConfigHash);
  // Bound current hub: unbound history is accepted until the binding, then only the current config.
  assert.equal(currentT3HistoricalConfig(nul, bound, bound.configHash, false), false); checks++;
  assert.equal(currentT3HistoricalConfig(bound, bound, bound.configHash, false), true); checks++;
  assert.throws(() => currentT3HistoricalConfig(nul, bound, bound.configHash, true), /historical_config_mismatch/, 'no unbinding after the binding'); checks++;
  assert.throws(() => currentT3HistoricalConfig(foreign, bound, bound.configHash, false), /historical_config_mismatch/, 'another relay'); checks++;
  // Any other config change stays refused, bound or not.
  const amp = (() => { const s = config.beginParse(), c = beginCell(); c.storeAddress(s.loadAddress()).storeUint(s.loadUintBig(256), 256).storeUint(s.loadUint(16) === 100 ? 101 : 100, 16);
    c.storeSlice(s); const d = beginCell().storeRef(c.endCell()); for (const ref of data.refs.slice(1)) d.storeRef(ref); return readHubFields(d.endCell(), true); })();
  assert.notEqual(amp.immutableConfigHash, nul.immutableConfigHash);
  assert.throws(() => currentT3HistoricalConfig({ ...amp, activity: null }, bound, bound.configHash, false), /historical_config_mismatch/, 'changed immutable config'); checks++;
  // An unbound current hub accepts only its own config.
  assert.equal(currentT3HistoricalConfig(nul, nul, nul.configHash, false), true); checks++;
  assert.throws(() => currentT3HistoricalConfig(bound, nul, nul.configHash, false), /historical_config_mismatch/, 'a bound config before an unbound hub'); checks++;
  console.log(`Current T3 hub config history: ${checks} write-once activity-relay checks passed.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

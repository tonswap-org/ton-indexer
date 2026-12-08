// Finalization can owe the creator both sale proceeds and unsold inventory.
const assert = require('node:assert/strict');
const { Address, beginCell, Cell, internal, external } = require('@ton/core');
const { read, resume, walletOf, freezeWallet } = require('./support/launchpadReviewWorld.cjs');
const { currentLaunchpadBindingFromManifest, verifyLaunchpadTransaction } = require('../ledger/currentLaunchpadProof');
const { decodeCurrentLaunchpadOperations } = require('../ledger/currentLaunchpad');
async function main() {
  const c = read('complete/2-default-complete'), r = read('captures/2-default-finalize').request;
  const original = c.completeTransactions.map(verifyLaunchpadTransaction).find(t => t.hash === r.dispatch.hash);
  const { rows, chain } = await resume(c, original.tx.lt, original.tx.now);
  const creator = Address.parse(r.creator), sale = Address.parse(r.sale);
  const treasury = await walletOf(chain, creator);
  const body = Cell.fromBase64(r.bodyBoc), msg = internal({ to: sale, value: BigInt(r.valueNano), body });
  const queue = await chain.sendMessageIter(external({ to: creator, body: treasury.createTransfer({ messages: [msg] }) }), { allowParallel: true });
  const origin = (await queue.next()).value, settlement = (await queue.next()).value;
  assert(settlement.description.computePhase.success);
  const commands = settlement.outMessages.values().filter(m => m.info.type === 'internal' && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === 0x0f8a7ea5);
  const sources = new Set(commands.map(m => m.info.dest.toRawString()));
  assert.equal(sources.size, 2);
  for (const source of sources) await freezeWallet(chain, Address.parse(source), creator);
  for await (const _ of queue) { /* deliver commands and rich bounces */ }
  const owed = [];
  for (const slot of [0, 1]) {
    const args = [{ type:'int', value: BigInt(slot) }, { type:'slice', cell: beginCell().storeAddress(creator).endCell() }];
    owed.push((await chain.runGetMethod(sale, 'get_owed', args)).stackReader.readBigNumber());
  }
  assert(owed.every(x => x > 0n));
  const binding = currentLaunchpadBindingFromManifest(c.release);
  const e = decodeCurrentLaunchpadOperations(r.creator, binding, rows).find(o => o.economics.dispatch.lt === String(origin.lt) && o.economics.kind === 'finalize').economics;
  console.log('Creator T3 and project owed', owed.map(String), 'published', e.owedCreditedRaw, 'outcome', e.outcome);
  assert.deepEqual(e.paidOut, {});
  assert.notEqual(e.owedCreditedRaw, String(owed[0] + owed[1]), 'A raw amount cannot combine different roots');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

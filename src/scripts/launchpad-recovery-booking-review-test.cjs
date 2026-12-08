const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { gunzipSync } = require('node:zlib');
const { Address, beginCell, external, internal } = require('@ton/core');
const { verifyLaunchpadTransaction: checked, currentLaunchpadBindingFromManifest, launchpadChild } = require('../ledger/currentLaunchpadProof');
const { verifyLaunchpadHolderClaim } = require('../ledger/currentLaunchpadRecovery');
const { currentLaunchpadProjectionFixture } = require('./support/currentLaunchpadFixture');
const { projectOwnerLedger } = require('../ledger/project');
const { ledgerEventSchema } = require('../../services/platform/src/ledger.ts');
const { currentLedgerNotification } = require('../../services/platform/src/currentLedgerNotifications.ts');
const { read, resume, walletOf } = require('./support/launchpadReviewWorld.cjs');

const fixture = (dir, file) => JSON.parse(gunzipSync(readFileSync(join(__dirname, 'fixtures', dir, file + '.json.gz'))));
async function published(rows, binding, owner, dispatch, kind) {
  const page = await projectOwnerLedger(currentLaunchpadProjectionFixture({ binding, request: { owner }, completeTransactions: rows }));
  const found = page.events.filter(e => e.settlement?.currentLaunchpad?.dispatch.hash === dispatch && e.settlement.currentLaunchpad.kind === kind);
  assert.equal(found.length, 1);
  const event = ledgerEventSchema.parse(found[0]);
  assert.equal(event.settlement.status, 'confirmed', JSON.stringify(event.issues));
  const economics = event.settlement.currentLaunchpad;
  assert.deepEqual(economics.paidOut, {});
  assert.deepEqual(economics.cash, []);
  assert(!event.movements.some(m => m.asset.kind === 'jetton'));
  return { event, economics };
}

const holderDir = 'current-launchpad-holder-native';
for (const c of fixture(holderDir, 'collector').cases) {
  test(c.name + ' publishes the sale debt restored by the original holder receipt', async () => {
    const profile = c.name.split('-').at(-1);
    const world = fixture(holderDir, 'capture/captures/' + c.name + '/0-' + profile + '-complete');
    const proof = fixture(holderDir, 'proof/captures/' + c.name);
    assert.equal(proof.sourceSha256, c.completeSha256);
    const binding = currentLaunchpadBindingFromManifest(c.manifest);
    const claim = proof.transactions.map(checked).find(t => t.tx.inMessage?.body.bits.length >= 32
      && t.tx.inMessage.body.beginParse().preloadUint(32) === 0x4a52434d);
    assert(claim);
    const before = launchpadChild(claim, binding);
    assert.equal(before.identity.role, 0);
    const booking = verifyLaunchpadHolderClaim(claim, before, launchpadChild(claim, binding, true));
    assert.equal(booking.amountRaw, c.response.candidates[0].amountRaw);
    const root = before.slots.get(booking.slot).master.toRawString();
    const { economics } = await published([...world.completeTransactions, ...proof.transactions], binding, proof.owner,
      checked(proof.claimDispatch).hash, 'holder-claim');
    assert.equal(economics.recoveredAccountingRaw, booking.amountRaw);
    assert.equal(economics.recoveryBeneficiary, booking.beneficiary);
    assert(economics.evidenceHashes.includes(claim.hash));
    assert.deepEqual({ outcome: economics.outcome, credits: economics.owedCredits }, { outcome: 'owed', credits: [{
      holder: claim.account, root, beneficiary: booking.beneficiary, amountRaw: booking.amountRaw, creditTransaction: claim.hash,
    }] });
  });
}

test('a bounced withdrawal which restores the same debt does not announce a confirmed recovery', async () => {
  const sample = fixture('current-launchpad-review', 'launchpad-review-originals').cases
    .find(c => c.profile === 'default' && c.mode === 'bounced-change');
  const base = read(sample.base);
  // Preserve the original refusal and the retained rent injection which froze the sale's source wallet.
  const prefix = base.completeTransactions.filter(r => checked(r).tx.lt < BigInt(sample.beforeLt));
  const captured = [...prefix, ...sample.rows];
  const times = sample.rows.map(checked).map(t => t.tx.now);
  const { chain, rows } = await resume({ ...base, completeTransactions: captured }, 1n << 64n, Math.max(...times) + 1);
  const beneficiary = sample.commands[0].owner;
  const owner = Address.parse(beneficiary);
  const request = read('captures/2-default-contribute').request;
  const sale = Address.parse(request.sale);
  const slot = { type: 'int', value: 0n };
  const get = async (name, args) => (await chain.runGetMethod(sale, name, args)).stackReader.readBigNumber();
  const balance = () => get('get_owed', [slot, { type: 'slice', cell: beginCell().storeAddress(owner).endCell() }]);
  assert.equal(String(await balance()), sample.owed);
  const body = beginCell().storeUint(0x434c4d4a, 32).storeUint(890, 64).storeUint(0, 8).storeAddress(owner).endCell();
  const command = internal({ to: sale, body, value: await get('get_min_claim', [slot]) });
  const treasury = await walletOf(chain, owner);
  const message = external({ to: owner, body: treasury.createTransfer({ messages: [command] }) });
  const queue = await chain.sendMessageIter(message, { allowParallel: true });
  const dispatch = (await queue.next()).value;
  for await (const _ of queue) { /* finish the original outgoing transfer and its bounce */ }
  assert.equal(String(await balance()), sample.owed);
  const binding = currentLaunchpadBindingFromManifest(base.release);
  const { event, economics } = await published(rows, binding, beneficiary, dispatch.hash().toString('hex'), 'owed');
  assert.equal(economics.outcome, 'owed');
  assert.equal(economics.owedRetiredRaw, sample.owed);
  assert.equal(economics.owedCredits.length, 1);
  const [credit] = economics.owedCredits;
  assert.deepEqual([credit.holder, credit.root, credit.beneficiary, credit.amountRaw], [request.sale, sample.root, beneficiary, sample.owed]);
  const now = Date.now;
  try {
    Date.now = () => (chain.now + 1) * 1000;
    const notice = currentLedgerNotification(event, { href: '/', occurredAt: new Date(event.utime * 1000).toISOString(), evidence: {} });
    if (notice) {
      console.log(notice.title, notice.body);
      assert.doesNotMatch(notice.title, /recovery confirmed|refund confirmed|payout confirmed/i);
      assert.match(notice.title + ' ' + notice.body, /ow(ed|es)|claim/i);
    }
  } finally { Date.now = now; }
});

// The sale's wallet can refuse an unused-payment return. The sale can also owe
// a refused tender immediately. In both cases only a later transfer is wallet cash.
const assert = require('node:assert/strict');
const { Address, Cell, beginCell, external, internal, toNano } = require('@ton/core');
const { read, resume, walletOf, freezeWallet } = require('./support/launchpadReviewWorld.cjs');
const { verifyLaunchpadTransaction, tokenTransfer, currentLaunchpadBindingFromManifest } = require('../ledger/currentLaunchpadProof');
const { decodeCurrentLaunchpadOperations } = require('../ledger/currentLaunchpad');
const { currentLaunchpadProjectionFixture } = require('./support/currentLaunchpadFixture');
const { projectOwnerLedger } = require('../ledger/project');
const { currentLedgerNotification } = require('../../services/platform/src/currentLedgerNotifications.ts');

async function runPurchase(c, r, mode, attachment) {
  const cut = BigInt(r.dispatch.lt);
  const dispatch = c.completeTransactions.map(verifyLaunchpadTransaction).find(t => t.hash === r.dispatch.hash);
  const world = await resume(c, cut, dispatch.tx.now), { chain, rows } = world;
  const owner = Address.parse(r.owner), sale = Address.parse(r.sale), wallet = Address.parse(r.sourceWallet);
  const treasury = await walletOf(chain, owner);
  const original = tokenTransfer(Cell.fromBase64(r.bodyBoc));
  const forward = attachment ?? original.forward, q = 801n;
  const payload = beginCell().storeUint(0x53434f4e, 32).storeCoins(1n).endCell();
  const body = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(q, 64).storeCoins(original.amount)
    .storeAddress(sale).storeAddress(owner).storeMaybeRef(null).storeCoins(forward).storeBit(true).storeRef(payload).endCell();
  const order = internal({ to: wallet, value: toNano('1'), body });
  const queue = await chain.sendMessageIter(external({ to: owner, body: treasury.createTransfer({ messages: [order] }) }), { allowParallel: true });
  let frozen = false;
  for await (const tx of queue) {
    if (tx.address !== BigInt('0x' + sale.hash.toString('hex'))) continue;
    const returned = tx.outMessages.values().find(m => m.info.type === 'internal' && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === 0x0f8a7ea5);
    if (mode !== 'bounced' || !returned || frozen) continue;
    await freezeWallet(chain, returned.info.dest, owner);
    frozen = true;
  }
  const binding = currentLaunchpadBindingFromManifest(c.release);
  const e = decodeCurrentLaunchpadOperations(r.owner, binding, rows).find(o => o.economics.queryId === String(q) && o.economics.kind === 'contribute')?.economics;
  assert(e);
  const actualOwed = (await chain.runGetMethod(sale, 'get_owed', [{ type: 'int', value: 0n }, { type: 'slice', cell: beginCell().storeAddress(owner).endCell() }])).stackReader.readBigNumber();
  console.log(mode, { forward: String(forward), outcome: e.outcome, booked: e.contributionRaw, owed: String(actualOwed), ledgerOwed: e.owedCreditedRaw, paidIn: e.paidIn, paidOut: e.paidOut });
  return { actualOwed, e, rows, binding };
}
async function main() {
  const c = read('complete/2-default-complete'), r = read('captures/2-default-contribute').request;
  const root = c.bindings.t3Root;
  const notices = [];
  for (const mode of ['paid', 'bounced', 'refused']) {
    const { actualOwed, e, rows, binding } = await runPurchase(c, r, mode, mode === 'refused' ? 50000000n : undefined);
    const booked = mode === 'refused' ? 0n : 20000000000n;
    const owed = mode === 'paid' ? 0n : BigInt(r.amountRaw) - booked;
    assert.equal(e.contributionRaw, String(booked));
    assert.equal(actualOwed, owed);
    assert.equal(e.owedCreditedRaw, String(owed));
    assert.equal(e.paidIn[root], r.amountRaw);
    assert.equal(e.paidOut[root] ?? '0', String(mode === 'paid' ? 1 : 0));
    assert.deepEqual(e.pendingOut, {});
    const projected = await projectOwnerLedger(currentLaunchpadProjectionFixture({ binding, completeTransactions: rows, request: r }));
    const event = projected.events.find(v => v.settlement?.currentLaunchpad?.dispatch.hash === e.dispatch.hash && v.settlement.currentLaunchpad.kind === 'contribute');
    assert.equal(event?.settlement?.status, 'confirmed', JSON.stringify(event?.issues));
    const clock = Date.now;
    let notice;
    try {
      Date.now = () => (c.head.utime + 1) * 1000;
      notice = currentLedgerNotification(event, { href: '/', occurredAt: new Date(event.utime * 1000).toISOString(), evidence: {} });
    } finally { Date.now = clock; }
    assert(notice);
    console.log(mode, notice.title, notice.body);
    if (owed > 0n) notices.push(notice.body);
  }
  for (const notice of notices) assert.doesNotMatch(notice, /your wallet refused/i);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

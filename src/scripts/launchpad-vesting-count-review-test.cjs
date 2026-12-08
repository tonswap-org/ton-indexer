// Continue the retained native world in TON Sandbox. The accounts and historical
// envelopes are original. The head and archive adapter in this test are synthetic.
const assert = require('node:assert/strict');
const { Address, beginCell, external, internal, toNano } = require('@ton/core');
const { read, resume, walletOf } = require('./support/launchpadReviewWorld.cjs');
const { decodeCurrentLaunchpadOperations } = require('../ledger/currentLaunchpad');
const { projectOwnerLedger } = require('../ledger/project');
const { currentLaunchpadProjectionFixture } = require('./support/currentLaunchpadFixture');
const { currentLaunchpadBindingFromManifest, verifyLaunchpadTransaction } = require('../ledger/currentLaunchpadProof');
const { readLaunchpadOperationRequest, collectLaunchpadOperationEvidence } = require('../runtime/launchpadOperationEvidence');
const { originalProductCaptureAdapter } = require('./current-launchpad-native-evidence-test');

const op = 0x56565359;

async function main() {
  const c = read('complete/0-default-complete');
  const saved = read('captures/0-default-vest-claim').request;
  const creator = Address.parse(saved.creator), vault = Address.parse(saved.target);
  const { rows, chain, latest } = await resume(c);
  const treasury = await walletOf(chain, creator);
  const project = Address.parse(c.bindings.projectRoot);
  const ownerArg = { type: 'slice', cell: beginCell().storeAddress(creator).endCell() };
  const wallet = (await chain.runGetMethod(project, 'get_wallet_address', [ownerArg])).stackReader.readAddress();
  const amount = 1000000000n;
  const silent = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(701, 64).storeCoins(amount)
    .storeAddress(vault).storeAddress(creator).storeMaybeRef(null).storeCoins(0).storeBit(false).endCell();
  await chain.openContract(treasury).send({ to: wallet, value: toNano('1'), body: silent });
  const val = (await chain.runGetMethod(vault, 'get_min_value', [{ type: 'int', value: BigInt(op) }])).stackReader.readBigNumber();
  const body = q => beginCell().storeUint(op, 32).storeUint(q, 64).storeCoins(amount).endCell();
  async function beginCount(q) {
    const message = internal({ to: vault, value: val, body: body(q) });
    const queue = await chain.sendMessageIter(external({ to: creator, body: treasury.createTransfer({ messages: [message] }) }), { allowParallel: true });
    const dispatch = (await queue.next()).value, intake = (await queue.next()).value;
    assert(intake && intake.description.computePhase.success && intake.outMessages.size, 'count started');
    return { queue, dispatch, intake, q };
  }
  const first = await beginCount(711);
  // Another client submits while the first self-transfer is still in flight.
  const replacement = await beginCount(712);
  for await (const _ of first.queue) { /* deliver first answer after replacement */ }
  for await (const _ of replacement.queue) { /* deliver the current answer */ }
  const refused = await beginCount(713);
  for await (const _ of refused.queue) { /* insufficient surplus, original wallet bounce */ }
  const binding = currentLaunchpadBindingFromManifest(c.release);
  function economics(q) {
    const found = operations.find(o => o.economics.kind === 'vest-sync' && o.economics.queryId === String(q));
    assert(found); return found.economics;
  }
  const operations = decodeCurrentLaunchpadOperations(saved.creator, binding, rows);
  const a = economics(first.q), b = economics(replacement.q), z = economics(refused.q);
  assert.equal(b.outcome, 'delivered');
  assert.deepEqual([a.inventorySuppliedRaw, b.inventorySuppliedRaw, z.inventorySuppliedRaw], ['0', String(amount), '0']);
  for (const e of [a, b, z]) assert.deepEqual([e.cash, e.paidIn, e.paidOut], [[], {}, {}]);
  console.log('ledger original/replacement/refused', [a, b, z].map(e => [e.outcome, e.inventorySuppliedRaw]));

  const head = { ...c.head, seqno: c.head.seqno + rows.length - c.completeTransactions.length, utime: chain.now };
  for (const row of rows.slice(c.completeTransactions.length)) latest.set(row.account, row.afterShardAccountBoc);
  const adapter = originalProductCaptureAdapter({ head, calls: [], results: [], completeTransactions: rows,
    originalCurrentAccounts: [...latest].map(([address, shardAccountBoc]) => ({ address, head, shardAccountBoc })) });
  // Execute current getters against the continued head. Only the TON cells and
  // their physical message edges can select a vault transaction.
  const source = { ...adapter.source, runGetMethod: async (account, method, args) => {
    const result = await chain.runGetMethod(Address.parse(account), method, args);
    return { exitCode: result.exitCode, stack: result.stack };
  } };
  const original = verifyLaunchpadTransaction(rows.find(row => row.account === saved.creator && verifyLaunchpadTransaction(row).tx.lt === first.dispatch.lt));
  const sent = original.tx.outMessages.values().find(m => m.info.type === 'internal' && m.body.equals(body(first.q)));
  assert(sent);
  const request = { ...saved, kind: 'vest-sync', owner: saved.creator, queryId: String(first.q), tokenRoot: null,
    amountRaw: String(amount), assets: [], bodyBoc: sent.body.toBoc().toString('base64'), bodyHash: sent.body.hash().toString('hex'),
    valueNano: val.toString(), dispatch: { lt: original.tx.lt.toString(), hash: original.hash, valueNano: sent.info.value.coins.toString() } };
  const clock = Date.now;
  let response;
  try {
    Date.now = () => head.utime * 1000;
    const parsed = readLaunchpadOperationRequest(request, c.release);
    response = await collectLaunchpadOperationEvidence(c.release, source, adapter.store, parsed);
  } finally { Date.now = clock; }
  const hasReplacement = response.transactions.some(row => row.account === saved.target && verifyLaunchpadTransaction(row).tx.lt === replacement.intake.lt);
  console.log('original API coverage', response.coverage, 'replacement returned', hasReplacement);
  const errors = [];
  if (a.outcome === 'delivered') errors.push('superseded count reported delivered');
  if (z.outcome === 'delivered') errors.push('bounced count reported delivered');
  if (!hasReplacement) errors.push('replacement vault transaction missing');
  // One treasury dispatch may legitimately contain two independently identified
  // commands. Withhold only the first command's ignored notification.
  // Keep enough inventory for both self-transfers to debit before either is credited.
  for (let n = 0; n < 3; n++) await chain.openContract(treasury).send({ to: wallet, value: toNano('1'), body: silent });
  const messages = [721, 722].map(q => internal({ to: vault, value: val, body: body(q) }));
  const firstRow = rows.length;
  await chain.sendMessage(external({ to: creator, body: treasury.createTransfer({ messages }) }));
  const replies = rows.slice(firstRow).filter(row => {
    if (row.account !== saved.target) return false;
    const m = verifyLaunchpadTransaction(row).tx.inMessage;
    return m?.info.type === 'internal' && !m.info.bounced && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === 0x7362d09c;
  });
  const batch = evidence => decodeCurrentLaunchpadOperations(saved.creator, binding, evidence)
    .map(o => o.economics).filter(e => e.kind === 'vest-sync' && ['721','722'].includes(e.queryId));
  const observed = (await chain.runGetMethod(vault, 'get_jetton_liabilities', [{ type:'int', value:0n }])).stackReader.readBigNumber() - amount;
  assert.equal(replies.length, 2);
  assert.equal(observed, amount);
  const full = batch(rows);
  console.log('multisend', full.map(e => [e.queryId,e.outcome,e.inventorySuppliedRaw]), 'on-chain counted', String(observed), 'notifications', replies.length);
  const partial = batch(rows.filter(r => r !== replies[0]));
  console.log('multisend with only second answer', partial.map(e => [e.queryId,e.outcome,e.inventorySuppliedRaw]));
  const reported = partial.filter(e => e.outcome === 'delivered').reduce((sum,e) => sum + BigInt(e.inventorySuppliedRaw),0n);
  if (reported > observed) errors.push('one vault increase confirmed more than once');
  // Check what the creator's ledger publishes after it groups physical events.
  const publication = await projectOwnerLedger(currentLaunchpadProjectionFixture({
    binding, request: { owner: saved.creator }, completeTransactions: rows,
  }));
  const publishedCounts = publication.events.flatMap(event => {
    const count = event.settlement?.currentLaunchpad;
    return count?.kind === 'vest-sync' ? [[count.queryId, count.outcome, count.inventorySuppliedRaw]] : [];
  });
  console.log('published counts', publishedCounts, 'groups with multiple operations',
    publication.events.filter(event => event.issues.includes('multiple_protocol_operations_grouped')).length);
  const visibleTotal = publishedCounts.filter(([q]) => q === '721' || q === '722')
    .reduce((sum, [, , counted]) => sum + BigInt(counted), 0n);
  assert.equal(visibleTotal, observed, 'the ledger publication must preserve the booked multisend increase exactly once');
  assert.deepEqual(errors, []);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

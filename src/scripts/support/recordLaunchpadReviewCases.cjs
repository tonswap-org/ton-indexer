// Record only the continuation of an authenticated, retained original world.
// Usage: node --require tsx/cjs src/scripts/support/recordLaunchpadReviewCases.cjs OUTPUT_DIR
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { gzipSync } = require('node:zlib');
const { Address, Cell, beginCell, external, internal, loadShardAccount, loadTransaction, serializeTuple, toNano } = require('@ton/core');
const { Blockchain } = require('@ton/sandbox');
const { read, freezeWallet, walletOf } = require('./launchpadReviewWorld.cjs');
const { verifyLaunchpadTransaction, tokenTransfer } = require('../../ledger/currentLaunchpadProof');
const { decodeLaunchOwedCredited } = require('../../ledger/currentLaunchpad');

const contracts = resolve(process.env.TONSWAP_TOLK_DIR || '../tonswap_tolk');
const nativeCore = require(join(contracts, 'node_modules/@ton/core'));
const { originalProductCaptureAdapter } = require('../current-launchpad-native-evidence-test');
const { collectLaunchpadOperationEvidence, readLaunchpadOperationRequest } = require('../../runtime/launchpadOperationEvidence');
const commit = execFileSync('git', ['-C', contracts, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const out = process.argv[2];
const VVSY = 0x56565359;
const arg = value => ({ type: 'int', value: BigInt(value) });
const who = address => ({ type: 'slice', cell: beginCell().storeAddress(address).endCell() });
const get = async (chain, address, method, args) => (await chain.runGetMethod(address, method, args)).stackReader.readBigNumber();
const finish = async queue => { for await (const _ of queue) { /* drain this message chain */ } };
// What the sale's debt log (OwedCredited) credits `owner` in `slot` across the recorded transactions.
const owedTo = (rows, sale, slot, owner) => rows.map(verifyLaunchpadTransaction).filter(t => t.account === sale.toRawString())
  .flatMap(t => t.tx.outMessages.values().filter(m => m.info.type === 'external-out' && m.body.bits.length >= 32
    && m.body.beginParse().preloadUint(32) === 0x4a4f5743).map(m => decodeLaunchOwedCredited(m.body)))
  .filter(log => log.slot === slot && log.owner === owner.toRawString()).reduce((n, log) => n + log.amount, 0n);
function transfer(q, amount, to, response, forward, payload = Cell.EMPTY) {
  return beginCell().storeUint(0x0f8a7ea5, 32).storeUint(q, 64).storeCoins(amount).storeAddress(to).storeAddress(response)
    .storeMaybeRef(null).storeCoins(forward).storeBit(true).storeRef(payload).endCell();
}
async function world(profile, native, operation) {
  const model = operation === 'vest-claim' ? 0 : 2;
  const base = 'complete/' + model + '-' + profile + '-complete';
  const c = read(base), saved = read('captures/' + model + '-' + profile + '-' + operation).request;
  const floor = operation === 'vest-claim' ? null : saved.dispatch.lt;
  const rows = [], commands = [];
  const config = require(join(contracts, 'tests/fixtures/feeConfigs.ts')).FEE_CONFIGS[profile];
  const chain = await Blockchain.create({ config: Cell.fromBoc(config.toBoc())[0], executor: {
    ...native,
    runGetMethod(args) {
      const [tuple] = nativeCore.Cell.fromBoc(serializeTuple(args.stack).toBoc());
      return native.runGetMethod({ ...args, stack: nativeCore.parseTuple(tuple) });
    },
    async runTransaction(args) {
      const result = await native.runTransaction(args);
      assert(result.result.success, result.result.error);
      const transactionBoc = result.result.transaction, tx = loadTransaction(Cell.fromBase64(transactionBoc).beginParse());
      rows.push({ account: '0:' + tx.address.toString(16).padStart(64, '0'), transactionBoc,
        beforeShardAccountBoc: args.shardAccount, afterShardAccountBoc: result.result.shardAccount });
      return result;
    },
  } });
  const states = new Map();
  let time = c.head.utime + 1;
  if (floor) {
    for (const row of c.completeTransactions) {
      const t = verifyLaunchpadTransaction(row);
      if (t.tx.lt < BigInt(floor)) states.set(row.account, row.afterShardAccountBoc);
      if (t.hash === saved.dispatch.hash) time = t.tx.now;
    }
  } else for (const a of c.originalCurrentAccounts) states.set(a.address, a.shardAccountBoc);
  let lt = 0n;
  for (const [address, boc] of states) {
    const acc = loadShardAccount(Cell.fromBase64(boc).beginParse());
    await chain.setShardAccount(Address.parse(address), acc);
    if (acc.lastTransactionLt > lt) lt = acc.lastTransactionLt;
  }
  await chain.loadFrom({ ...chain.snapshot(), time, lt: lt + 1000000n });
  const start = async (owner, to, value, body, label) => {
    const treasury = await walletOf(chain, owner);
    const queue = await chain.sendMessageIter(external({ to: owner,
      body: treasury.createTransfer({ messages: [internal({ to, value, body })] }) }), { allowParallel: true });
    const origin = (await queue.next()).value;
    const sent = origin.outMessages.values().find(m => m.info.type === 'internal' && m.info.dest.equals(to) && m.body.equals(body));
    assert(sent);
    if (label) commands.push({ label, owner: owner.toRawString(), bodyHash: body.hash().toString('hex'),
      dispatchHash: origin.hash().toString('hex') });
    return queue;
  };
  const record = { base, beforeLt: floor, profile, configHash: config.hash().toString('hex'), rows, commands };
  return { chain, c, saved, start, record };
}

async function purchase(profile, native, bounced) {
  const { chain, c, saved, start, record } = await world(profile, native, 'contribute');
  const owner = Address.parse(saved.owner), sale = Address.parse(saved.sale), wallet = Address.parse(saved.sourceWallet);
  const original = tokenTransfer(Cell.fromBase64(saved.bodyBoc)), amount = original.amount;
  // Half the purchase forward is below get_min_forward, so the sale refuses the purchase; it is too little for the
  // refund transfer but enough to open a debt account, so the sale owes the payment. This holds in both fee profiles
  // (in x6 a quarter cannot open the debt and three quarters pays the refund).
  const forward = bounced ? original.forward : original.forward / 2n;
  const payload = beginCell().storeUint(0x53434f4e, 32).storeCoins(1n).endCell();
  const owedTotal = () => get(chain, sale, 'get_owed_total', [arg(0)]), before = await owedTotal();
  const queue = await start(owner, wallet, BigInt(saved.valueNano) + toNano('0.5'), transfer(801, amount, sale, owner, forward, payload), 'purchase');
  let frozen = false;
  for await (const t of queue) {
    if (!bounced || frozen || t.address !== BigInt('0x' + sale.hash.toString('hex'))) continue;
    const payout = t.outMessages.values().find(m => m.info.type === 'internal' && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === 0x0f8a7ea5);
    if (payout) { await freezeWallet(chain, payout.info.dest, owner); frozen = true; }
  }
  assert.equal(frozen, bounced);
  // The sale opens a debt account (JettonOwedAccount) for what it could not deliver; its owner claims it there.
  const owed = owedTo(record.rows, sale, 0, owner);
  assert.equal(owed, bounced ? 1n : amount, profile + ' purchase debt');
  assert.equal(await owedTotal() - before, owed);
  return { ...record, mode: bounced ? 'bounced-change' : 'refused-purchase', root: c.bindings.t3Root, owed: String(owed) };
}
async function finalize(profile, native) {
  const { chain, c, saved, start, record } = await world(profile, native, 'finalize');
  const creator = Address.parse(saved.creator), sale = Address.parse(saved.sale);
  const queue = await start(creator, sale, BigInt(saved.valueNano), Cell.fromBase64(saved.bodyBoc), 'finalize');
  const intake = (await queue.next()).value;
  const wallets = new Set(intake.outMessages.values().filter(m => m.info.type === 'internal' && m.body.bits.length >= 32
    && m.body.beginParse().preloadUint(32) === 0x0f8a7ea5).map(m => m.info.dest.toRawString()));
  assert.equal(wallets.size, 2);
  // The sale's own wallets are frozen, so every payout comes back and is owed; the creator's part is recorded.
  for (const wallet of wallets) await freezeWallet(chain, Address.parse(wallet), creator);
  await finish(queue);
  const owed = {};
  for (const [slot, root] of [c.bindings.t3Root, c.bindings.projectRoot].entries()) owed[root] = String(owedTo(record.rows, sale, slot, creator));
  assert(Object.values(owed).every(v => BigInt(v) > 0n));
  return { ...record, mode: 'creator-finalize', owed };
}
async function vesting(profile, native) {
  const { chain, c, saved, start, record } = await world(profile, native, 'vest-claim');
  const creator = Address.parse(saved.creator), vault = Address.parse(saved.target), amount = 1000000000n;
  const project = Address.parse(c.bindings.projectRoot);
  const wallet = (await chain.runGetMethod(project, 'get_wallet_address', [who(creator)])).stackReader.readAddress();
  const funding = async forward => finish(await start(creator, wallet, toNano('2'), transfer(700, amount, vault, creator, forward)));
  const count = async (q, label) => {
    const body = beginCell().storeUint(VVSY, 32).storeUint(q, 64).storeCoins(amount).endCell();
    const queue = await start(creator, vault, await get(chain, vault, 'get_min_value', [arg(VVSY)]), body, label);
    const intake = (await queue.next()).value;
    assert(intake.outMessages.size && intake.description.computePhase.success, label);
    return queue;
  };
  const liability = () => get(chain, vault, 'get_jetton_liabilities', [arg(0)]);
  const base = await liability();
  await funding(0n);
  const first = await count(711, 'superseded'), second = await count(712, 'counted');
  await finish(first); await finish(second);
  assert.equal(await liability(), base + amount);
  await finish(await count(713, 'bounced'));
  assert.equal(await liability(), base + amount);
  await funding(0n);
  const zero = await count(714, 'zero');
  await funding(toNano('0.25')); // A counted wallet notification overtakes the probe.
  const beforeAnswer = await liability();
  assert.equal(beforeAnswer, base + 2n * amount);
  await finish(zero); assert.equal(await liability(), beforeAnswer);
  const original = record.rows.map(verifyLaunchpadTransaction).find(t => t.hash === record.commands[0].dispatchHash);
  const sent = original.tx.outMessages.values().find(m => m.info.type === 'internal' && m.info.dest.equals(vault));
  const body = sent.body;
  const request = { ...saved, kind: 'vest-sync', owner: saved.creator, queryId: '711', tokenRoot: null,
    amountRaw: String(amount), assets: [], bodyBoc: body.toBoc().toString('base64'), bodyHash: body.hash().toString('hex'),
    valueNano: String(sent.info.value.coins), dispatch: { lt: String(original.tx.lt), hash: original.hash, valueNano: String(sent.info.value.coins) } };
  const head = { ...c.head, seqno: c.head.seqno + record.rows.length, utime: chain.now, rootHashHex: sha(Buffer.from(original.hash)) };
  const latest = new Map(c.originalCurrentAccounts.map(a => [a.address, a.shardAccountBoc]));
  for (const row of record.rows) latest.set(row.account, row.afterShardAccountBoc);
  const a = originalProductCaptureAdapter({ head, calls: [], results: [], completeTransactions: [...c.completeTransactions, ...record.rows],
    originalCurrentAccounts: [...latest].map(([address, shardAccountBoc]) => ({ address, head, shardAccountBoc })) });
  const getters = [];
  const source = { ...a.source, runGetMethod: async (address, method, args) => {
    const r = await chain.runGetMethod(Address.parse(address), method, args);
    const tuple = items => serializeTuple(items).toBoc().toString('base64');
    getters.push({ address, method, args: tuple(args), exitCode: r.exitCode, stack: tuple(r.stack) });
    return { exitCode: r.exitCode, stack: r.stack };
  } };
  const clock = Date.now;
  try {
    Date.now = () => head.utime * 1000;
    const evidence = await collectLaunchpadOperationEvidence(c.release, source, a.store, readLaunchpadOperationRequest(request, c.release));
    assert(evidence.coverage.complete, JSON.stringify(evidence.coverage));
  } finally { Date.now = clock; }
  return { ...record, mode: 'vesting', request, head, getters, vault: saved.target, amount: String(amount) };
}
async function main() {
  assert(out, 'Expected a new output directory');
  // The base worlds (current-launchpad-native) were captured on the retained capture build: continue them only on it.
  const buildHash = JSON.parse(readFileSync(join(contracts, 'build/manifest.json'), 'utf8')).buildHash;
  assert.equal(buildHash, JSON.parse(readFileSync(join(__dirname, '../fixtures/current-capture-build/manifest.json'), 'utf8')).buildHash,
    'the contracts checkout is not the capture build of current-launchpad-native');
  const { createNativeTransactionExecutor } = require(join(contracts, 'tests/helpers/nativeTransactionExecutor.ts'));
  const native = await createNativeTransactionExecutor({ nativeGetters: true });
  try {
    const cases = [];
    for (const profile of ['default', 'x6']) {
      for (const run of [() => purchase(profile, native, true), () => purchase(profile, native, false),
        () => finalize(profile, native), () => vesting(profile, native)]) {
        const sample = await run();
        cases.push(sample); console.log(profile, sample.mode, sample.rows.length);
      }
    }
    const worker = JSON.parse(readFileSync(join(contracts, 'tests/fixtures/native/transaction-worker-build.json')));
    const receipt = { contractsCommit: commit, buildHash, workerSha256: worker.binary.sha256, producerSha256: sha(readFileSync(__filename)),
      baseIndexSha256: sha(readFileSync(join(__dirname, '../fixtures/current-launchpad-native/index.json'))),
      qualification: 'Native sandbox continuations. The head is synthetic. Frozen wallet cases inject rent between the original dispatch and its delivery.',
      cases };
    writeFileSync(join(out, 'launchpad-review-originals.json.gz'), gzipSync(JSON.stringify(receipt), { level: 9 }), { flag: 'wx' });
  } finally { await native.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });

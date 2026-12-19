/** An owner's pending Perps admission (an increase whose RiskVault answer is still on its way) removed by a keeper's
 * liquidation of the position. The engine logs the refusal (PX_EVENT kind 8, PX_LIQUIDATABLE) in the keeper's
 * transaction, outside the owner's message graph:
 *   - the activity sweep (PERPS_ACTIVITY, contracts/perps/engine_flow.tolk px_sweep_commit) drops the admission and adds
 *     its deposit to the owner's liquidation debt, one debt account the engine opens in the same transaction;
 *   - a targeted liquidation (PERPS_LIQUIDATE, px_reject_funded) transfers the deposit back.
 * The owner's operation must resolve from the engine's own state and events: the transaction whose before-state holds
 * the admission and whose after-state does not. A refused liquidation the keeper provokes with the owner's query id
 * (same owner, market and query in a kind 8 event, admission untouched) must not resolve it. The debt must be listed
 * for the owner by the owed listing.
 *
 * Every transaction is an original native execution of the contracts (tests/perps/PerpsPreemptedAnswerValue.spec.ts
 * flow). They are retained in fixtures/perps-preempted-admission.json.gz, so the ordinary gate needs no sibling:
 *   tsx src/scripts/perps-preempted-admission-test.ts            check the retained captures
 *   tsx src/scripts/perps-preempted-admission-test.ts --refresh  re-run the flow against TONSWAP_TOLK_DIR (built; read
 *                                                                only) and rewrite the fixture
 * The sandbox head and release identity are synthetic, as in the other native Perps captures. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Cell, loadTransaction } from '@ton/core';
import { verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { currentPerpsBindingFromManifest, inspectNativePerpsEvidence, type PerpsEffect } from '../ledger/currentPerpsProof';
import { decodeCurrentPerpsOperations } from '../ledger/currentPerps';
import { readCurrentT3Wallet } from '../ledger/currentT3State';
import { collectPerpsOperationEvidence, readPerpsOperationRequest } from '../runtime/perpsOperationEvidence';
import { collectReleaseOwedEvidence, readOwedRequest } from '../runtime/owedEvidence';
import { perpsNativeManifest, perpsOriginalAdapter } from './current-perps-native-evidence-test';

const fixturePath = join(__dirname, 'fixtures/perps-preempted-admission.json.gz');
const PX_LIQUIDATABLE = 5, PX_EVENT = 0x50584556, QUERY = 0x50524545n;
type Capture = { name: 'sweep' | 'targeted'; request: any; binding: any; transactions: OrderTransactionEvidence[]; currentAccounts: { address: string; shardAccountBoc: string }[];
  readSnapshots: unknown[]; consumer: string; decoy: string | null };
type Fixture = { schema: 'tonswap-perps-preempted-admission-v1'; contractsCommit: string; scope: string; captures: Capture[] };

/** Runs the contract flow with the native transaction executor and records every original transaction after the
 * position opened. TONSWAP_TOLK_DIR is only read; it must be built (compile() then reads build/). */
async function produce(tolk: string, name: Capture['name']): Promise<Capture> {
  const tolkRequire = createRequire(join(tolk, 'package.json'));
  const core = tolkRequire('@ton/core'), { internal } = tolkRequire('@ton/sandbox');
  const { createNativeTransactionExecutor } = tolkRequire('./tests/helpers/nativeTransactionExecutor');
  const { createPerpsWorld } = tolkRequire('./tests/fixtures/perpsFresh');
  const { deployActivityVault } = tolkRequire('./tests/fixtures/platformActivity');
  const { perpsKey } = tolkRequire('./tests/fixtures/perpsState');
  const { readPxPosition } = tolkRequire('./tests/fixtures/perpsMath');
  const { perpsTradeBody } = tolkRequire('./wrappers/PerpsEngine');
  const { t3WalletTransferBody } = tolkRequire('./wrappers/T3Wallet');
  const { OP } = tolkRequire('./wrappers/generated/opcodes');
  const { compile } = tolkRequire('./tests/helpers/compile');
  const { ManualRouter, sentTo } = tolkRequire('./tests/helpers/manualRouter');
  const executor = await createNativeTransactionExecutor({ nativeGetters: true }), all: OrderTransactionEvidence[] = [];
  const proxy = { ...executor, runTransaction: async (args: any) => {
    const result = await executor.runTransaction(args);
    if (result.result.success) {
      const tx = loadTransaction(Cell.fromBase64(result.result.transaction).beginParse());
      all.push({ account: `0:${tx.address.toString(16).padStart(64, '0')}`, transactionBoc: result.result.transaction,
        beforeShardAccountBoc: args.shardAccount, afterShardAccountBoc: result.result.shardAccount });
    }
    return result;
  } };
  try {
    const w = await createPerpsWorld('default', true, true, proxy, { syntheticMarket: true, gasVaultFor: async (chain: any) => (await deployActivityVault(chain)).address });
    const raw = (a: any) => a.toRawString() as string, toNano = core.toNano, key = perpsKey(w.owner.address);
    const codeHash = async (a: any) => { const s = (await w.chain.getContract(a)).accountState; assert(s?.type === 'active'); return s.state.code.hash().toString('hex') as string; };
    await w.deposit({ kind: 'open', marketId: 1, deadline: w.chain.now + 600, size: -toNano('5'), limit: toNano('1'), leverage: 10000 });
    const old = readPxPosition((await w.perps.getBook()).positions.get(key)), start = all.length;
    // The owner's increase: an original owner dispatch to its T3 wallet, routed one transaction at a time so that the
    // RiskVault's answer to the admission's reservation can be held back.
    const router = new ManualRouter(w.chain), held = (m: any) => sentTo(m, w.perps.address) && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === OP.RV_TARGET_ANSWER;
    const wallet = w.wallet(), deposit = toNano('2'), now = w.chain.now;
    const trade = perpsTradeBody({ kind: 'increase', queryId: QUERY, marketId: 1, gen: old.gen, deadline: now + 600, size: -toNano('1'), limit: toNano('1') });
    const forwardValue = await w.perps.getMinForward(OP.PX_INCREASE), forwardPayload = core.beginCell().storeBit(true).storeRef(trade).endCell();
    const value = await wallet.getOutgoingValue({ id: await wallet.getNextId(), originLt: (1n << 64n) - 1n, attempt: 0n, sentAt: 0n, owner: w.owner.address,
      recipient: w.perps.address, burn: false, amount: deposit, details: { queryId: QUERY, response: w.owner.address, forwardValue, forwardPayload, customPayload: null } });
    const body = t3WalletTransferBody({ queryId: QUERY, amount: deposit, destination: w.perps.address, response: w.owner.address, forwardValue, forwardPayload });
    const dispatchMessage = core.external({ to: w.owner.address, body: w.owner.createTransfer({ messages: [internal({ from: w.owner.address, to: wallet.address, value, body })],
      sendMode: core.SendMode.PAY_GAS_SEPARATELY }) });
    const dispatch = await (await w.chain.getContract(w.owner.address)).receiveMessage(dispatchMessage, { now: w.chain.now });
    router.enqueue(...[...dispatch.outMessages.values()].filter((m: any) => m.info.type === 'internal'));
    await router.drain(held);
    assert.equal((await w.perps.getBook()).pendingCount, 1); assert.equal(router.pending.filter(held).length, 1);
    const keeper = await w.chain.treasury('perps-keeper');
    const liquidate = async (queryId: bigint) => router.enqueue(internal({ from: keeper.address, to: w.perps.address, value: await w.perps.getMinValue(OP.PERPS_LIQUIDATE) + toNano('1'),
      body: core.beginCell().storeUint(OP.PERPS_LIQUIDATE, 32).storeUint(queryId, 64).storeAddress(w.owner.address).storeUint(1, 32).endCell() }));
    const engineRows = () => all.filter(e => e.account === raw(w.perps.address));
    const logs = (e: OrderTransactionEvidence) => [...verifyOrderTransaction(e).tx.outMessages.values()].some(m => m.info.type === 'external-out'
      && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === PX_EVENT);
    let decoy: string | null = null;
    if (name === 'sweep') {
      // While the position is still safe, the keeper provokes a refused liquidation carrying the owner's query id.
      const before = engineRows().length; await liquidate(QUERY); await router.drain(held);
      assert.equal((await w.perps.getBook()).pendingCount, 1);
      const refused = engineRows().slice(before).find(logs); assert(refused); decoy = verifyOrderTransaction(refused).hash;
    }
    await w.pool.sendPrice(w.issuer.getSender(), toNano('1'), toNano('3'));
    const before = engineRows().length;
    if (name === 'sweep') router.enqueue(internal({ from: keeper.address, to: w.perps.address, value: await w.perps.getActivityBudget(),
      body: core.beginCell().storeUint(OP.PERPS_ACTIVITY, 32).storeUint(92n, 64).storeUint(1, 32).endCell() }));
    else await liquidate(93n);
    await router.drain(held);
    const book = await w.perps.getBook(); assert.equal(book.pendingCount, 0); assert.equal(book.positionCount, 0);
    const consumer = engineRows().slice(before).find(logs); assert(consumer);
    if (name === 'sweep') assert.equal(await w.perps.getOwed(w.owner.address), deposit);
    // The held answer arrives after the liquidation and settles nothing.
    await router.drain();
    const transactions = all.slice(start), accounts = new Set(transactions.map(t => t.account));
    for (const holder of [w.owner.address, w.perps.address, w.risk.address]) accounts.add(raw(await w.hub.getWalletAddress(holder)));
    accounts.add(raw(w.hub.address)); accounts.add(raw(w.pool.address));
    // An account the window does not touch keeps the transaction that left its current state, so its state is original.
    for (const account of accounts) if (!transactions.some(t => t.account === account)) {
      const last = all.slice(0, start).filter(t => t.account === account).at(-1); if (last) transactions.unshift(last);
    }
    const currentAccounts = [];
    for (const address of [...accounts].sort()) {
      const a = (await w.chain.getContract(core.Address.parse(address))).account;
      currentAccounts.push({ address, shardAccountBoc: core.beginCell().store(core.storeShardAccount(a)).endCell().toBoc().toString('base64') });
    }
    const head = { seqno: 100, utime: w.chain.now, rootHashHex: 'ab'.repeat(32) };
    const getter = async (method: string, args: any[]) => {
      const r = await w.chain.runGetMethod(w.hub.address, method, args.map(a => ({ type: 'slice', cell: a })));
      return { kind: 'getter', exitCode: r.exitCode, stack: r.stack.map((i: any) => i.type === 'int' ? ['num', i.value.toString()] : i.type === 'null' ? ['null', null] : [i.type, i.cell.toBoc().toString('base64')]) };
    };
    const calls: any[] = [{ kind: 'getter', address: raw(w.hub.address), method: 'get_jetton_data', args: [] }], results: any[] = [await getter('get_jetton_data', [])];
    for (const holder of [w.owner.address, w.perps.address, w.risk.address]) {
      const arg = core.beginCell().storeAddress(holder).endCell();
      calls.push({ kind: 'getter', address: raw(w.hub.address), method: 'get_wallet_address', args: [{ type: 'slice', cellBoc: arg.toBoc().toString('base64') }] });
      results.push(await getter('get_wallet_address', [arg]));
    }
    const dispatchTx = verifyOrderTransaction(transactions.find(t => t.account === raw(w.owner.address))!);
    const walletState = (await w.chain.getContract(wallet.address)).accountState;
    const request = { network: 'localnet', releaseId: 'native-perps-preempted', manifestHash: 'ab'.repeat(32), kind: 'increase', owner: raw(w.owner.address),
      engine: raw(w.perps.address), riskVault: raw(w.risk.address), marketId: 1, queryId: QUERY.toString(), gen: old.gen.toString(), depositRaw: deposit.toString(),
      sourceWallet: raw(wallet.address), bodyBoc: body.toBoc().toString('base64'), bodyHash: body.hash().toString('hex'), valueNano: value.toString(), createdAt: now * 1000,
      dispatch: { lt: dispatchTx.tx.lt.toString(), hash: dispatchTx.hash, valueNano: value.toString() } };
    const binding = { engine: raw(w.perps.address), engineHash: await codeHash(w.perps.address), governance: raw(w.issuer.address), feeSink: raw(w.feeSink.address),
      activityRelay: raw(w.feeSink.address), treasury: raw(w.treasury.address), riskVault: raw(w.risk.address), riskVaultHash: await codeHash(w.risk.address),
      t3Root: raw(w.hub.address), t3MasterHash: await codeHash(w.hub.address), t3WalletHash: w.walletCode.hash().toString('hex'),
      walletRecordHash: (await compile('T3WalletRecord')).hash().toString('hex'), debtAccountHash: (await compile('JettonOwedAccount')).hash().toString('hex'),
      poolHash: await codeHash(w.pool.address), markets: [[1, raw(w.pool.address)]], launchPools: [raw(w.realPool.address)],
      proofCodeHash: readCurrentT3Wallet(Cell.fromBase64(walletState.state.data.toBoc().toString('base64'))).proofCodeHash };
    return { name, request, binding, transactions, currentAccounts, readSnapshots: [{ calls, response: { head, results } }],
      consumer: verifyOrderTransaction(consumer).hash, decoy };
  } finally { await executor.close(); }
}

async function check(c: Capture) {
  const manifest = perpsNativeManifest(c), binding = currentPerpsBindingFromManifest(manifest), txs = c.transactions;
  const hash = (e: OrderTransactionEvidence) => verifyOrderTransaction(e).hash;
  const outcome = inspectNativePerpsEvidence(c.request, binding, txs);
  assert.notEqual(outcome.status, 'pending', `${c.name}: an admission a liquidation removed resolves`);
  assert.notEqual(outcome.status, 'unavailable', `${c.name}: the outcome is proven`);
  const e = outcome as PerpsEffect;
  assert.equal(e.transactionHash, c.consumer); assert.equal(e.reason, PX_LIQUIDATABLE); assert.equal(e.amountRaw, c.request.depositRaw);
  if (c.name === 'sweep') {
    assert.equal(e.status, 'accepted'); assert(e.debt); assert.equal(e.debt.holder, c.request.engine);
    assert(BigInt(e.debt.amountRaw) >= BigInt(c.request.depositRaw));
  } else { assert.equal(e.status, 'refunded'); assert.equal(e.debt, undefined); }
  // Without the consuming transaction the operation is pending. The refused liquidation the keeper provoked with the
  // owner's query id logs that owner, market and query, but leaves the admission in place: it is not the outcome.
  assert.deepEqual(inspectNativePerpsEvidence(c.request, binding, txs.filter(t => hash(t) !== c.consumer)), { status: 'pending' });
  if (c.decoy) assert(txs.some(t => hash(t) === c.decoy), 'the decoy refusal is in the evidence');
  // The ledger's view of the owner's operations.
  const op = decodeCurrentPerpsOperations(c.request.owner, binding, txs).find(o => o.request.queryId === c.request.queryId && o.request.kind === 'increase');
  assert(op); assert.equal(op.economics.issue, undefined, op.economics.issue ?? '');
  assert.equal(op.economics.outcome, c.name === 'sweep' ? 'accepted' : 'refunded');
  assert.equal(op.economics.lpPayoutRaw, '0');
  assert.equal(op.economics.pendingOutRaw, c.name === 'sweep' ? c.request.depositRaw : '0');
  // The indexer's operation evidence carries the keeper's transaction, read from the engine after the intake.
  const a = perpsOriginalAdapter(c), now = Date.now; Date.now = () => a.head.utime * 1000;
  try {
    const parsed = readPerpsOperationRequest(c.request, manifest), evidence = await collectPerpsOperationEvidence(manifest, a.source, a.store, parsed);
    assert(evidence.coverage.complete, JSON.stringify(evidence.coverage));
    assert(evidence.transactions.some(t => hash(t) === c.consumer), `${c.name}: the evidence carries the transaction that removed the admission`);
    assert.deepEqual(inspectNativePerpsEvidence(c.request, binding, evidence.transactions), outcome);
    if (c.name === 'sweep') {
      // The owner's owed listing at the engine lists that debt account, open.
      const owed = await collectReleaseOwedEvidence(manifest, a.source, a.store,
        readOwedRequest({ network: 'localnet', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash, owner: c.request.owner, holder: c.request.engine, slot: 0 }, manifest));
      const entry = owed.entries.find(x => x.id === e.debt!.id);
      assert.equal(entry?.status, 'open', JSON.stringify(owed.entries));
    }
  } finally { Date.now = now; }
  console.log(c.name, e.status, e.reason, e.debt ? `debt ${e.debt.id} ${e.debt.amountRaw}` : 'transfer', 'ok');
}

async function main() {
  if (process.argv.includes('--refresh')) {
    const tolk = resolve(process.env.TONSWAP_TOLK_DIR ?? join(__dirname, '../../../tonswap_tolk'));
    const commit = execFileSync('git', ['-C', tolk, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const captures = [await produce(tolk, 'sweep'), await produce(tolk, 'targeted')];
    const fixture: Fixture = { schema: 'tonswap-perps-preempted-admission-v1', contractsCommit: commit,
      scope: 'Original native executor cells of the contracts at contractsCommit; synthetic sandbox head and release identity.', captures };
    writeFileSync(fixturePath, gzipSync(JSON.stringify(fixture)));
  }
  const fixture: Fixture = JSON.parse(gunzipSync(readFileSync(fixturePath)).toString());
  assert.equal(fixture.schema, 'tonswap-perps-preempted-admission-v1');
  assert.deepEqual(fixture.captures.map(c => c.name), ['sweep', 'targeted']);
  for (const c of fixture.captures) await check(c);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

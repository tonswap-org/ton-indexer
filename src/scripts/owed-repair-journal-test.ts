/** Repair then claim of debts whose accounts were never opened (tests/dlmm/DlmmUnfundedCredit.spec.ts): a DLMM pool
 * records a refused credit whose value funds neither a refund nor a debt account, so its OwedOpen carries no value and
 * the account stays EMPTY. The owed listing must name the owner's EMPTY accounts with the debt the pool journalled, and
 * /owed/journal must serve the entries a repair step (OwedFund kind 3) sends, from the account's saved repair head back
 * to its id, in pages of at most 8, so that the repair restores OPEN on chain and a claim pays the recorded owner.
 *
 * Flow: debts 0 and 2 are owed to `other`, debt 1 to `owner`, all EMPTY. Stage A: the indexer's journal repairs
 * debt 0 (three entries, read in pages of two), which is then claimed (its dispatch is journalled). Stage B: debt 1 is
 * repaired across that dispatch entry and claimed. Every transaction is an original native execution; the steps sent
 * on chain carry exactly the entries the indexer returned at that stage. Retained in fixtures/owed-repair-journal.json.gz:
 *   tsx src/scripts/owed-repair-journal-test.ts            check the retained capture
 *   tsx src/scripts/owed-repair-journal-test.ts --refresh  re-run against TONSWAP_TOLK_DIR (built; read only) */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Cell, loadShardAccount, loadTransaction } from '@ton/core';
import { activeOrderAccount, verifyOrderTransaction, type OrderTransactionEvidence } from '../orders/evidence';
import { collectOwedJournalEvidence, collectReleaseOwedEvidence, readOwedJournalRequest, readOwedRequest } from '../runtime/owedEvidence';
import { ProductEvidenceError } from '../runtime/productEvidence';
import { holderJournalStep, owedJournalEntryCell, OwedJournalMismatch } from '../runtime/owedJournal';
import { debtAccountCode } from '../runtime/debtAccount';
import { readHolderLedger } from '../runtime/currentOwedState';
import { originalProductCaptureAdapter } from './current-launchpad-native-evidence-test';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';

const fixturePath = join(__dirname, 'fixtures/owed-repair-journal.json.gz');
type Stage = { head: { seqno: number; utime: number; rootHashHex: string }; transactionCount: number; currentAccounts: { address: string; shardAccountBoc: string }[]; getters: { calls: any[]; results: any[] } };
type Fixture = { schema: 'tonswap-owed-repair-journal-v1'; contractsCommit: string; identity: any; transactions: OrderTransactionEvidence[]; stages: { a: Stage; b: Stage };
  plan: { a: { id: string; owner: string; slot: number; account: string }; b: { id: string; owner: string; slot: number; account: string } } };

function manifestOf(identity: any) {
  const base = runtimeManifestFixture();
  return { ...base, network: 'ton:localnet' as const, releaseId: 'native-owed-repair', manifestHash: 'cd'.repeat(32),
    contracts: { ...base.contracts, DlmmPoolFactory: { address: identity.factory, codeHash: identity.factoryHash }, FeeRouter: { ...base.contracts.FeeRouter!, address: identity.feeSink }, Treasury: { ...base.contracts.Treasury!, address: identity.treasury } },
    templates: { ...base.templates, DlmmPool: identity.poolHash, JettonOwedAccount: identity.owedHash },
    tokens: identity.tokens, spotMarkets: [{ ...base.spotMarkets[0]!, ...identity.market }] };
}
function adapterOf(f: Fixture, stage: Stage) {
  return originalProductCaptureAdapter({ head: stage.head, calls: [], results: [], readSnapshots: [{ calls: stage.getters.calls, response: { head: stage.head, results: stage.getters.results } }],
    originalCurrentAccounts: stage.currentAccounts.map(a => ({ ...a, head: stage.head })), completeTransactions: f.transactions.slice(0, stage.transactionCount) });
}
const scope = (manifest: ReturnType<typeof manifestOf>, owner: string, holder: string, slot: number) =>
  ({ network: 'localnet', releaseId: manifest.releaseId, manifestHash: manifest.manifestHash, owner, holder, slot });

/** The indexer's answers at one stage: the owner's listing and the journal pages for its debt from its repair head. */
async function indexerAt(f: Fixture, stage: Stage, target: { id: string; owner: string; slot: number; account?: string }, repairHead: string | null, pageLimit: number) {
  const manifest = manifestOf(f.identity), a = adapterOf(f, stage), holder = f.identity.pool, now = Date.now; Date.now = () => stage.head.utime * 1000;
  try {
    const listing = await collectReleaseOwedEvidence(manifest, a.source, a.store, readOwedRequest(scope(manifest, target.owner, holder, target.slot), manifest));
    const pages = []; let next: { head: string; at: { lt: string; hash: string } | null } | null = { head: repairHead ?? listing.journal, at: null };
    while (next) {
      const request = readOwedJournalRequest({ ...scope(manifest, target.owner, holder, target.slot), id: target.id, head: next.head, limit: pageLimit, ...(next.at ? { at: next.at } : {}) }, manifest);
      const page = await collectOwedJournalEvidence(manifest, a.source, a.store, request); pages.push(page);
      if (page.complete) break; assert(page.next); next = page.next; assert(pages.length < 16);
    }
    return { manifest, a, listing, pages, entries: pages.flatMap(p => p.entries) };
  } finally { Date.now = now; }
}

async function produce(tolk: string) {
  const tolkRequire = createRequire(join(tolk, 'package.json'));
  const core = tolkRequire('@ton/core');
  const { createNativeTransactionExecutor } = tolkRequire('./tests/helpers/nativeTransactionExecutor');
  const { spotPoolFixture } = tolkRequire('./tests/fixtures/spotPool');
  const { encodeSwap } = tolkRequire('./wrappers/utils/swapPayload');
  const { OwedAccount, owedAccountAddress, owedAccountData, owedClaimBody, owedFundStartBody, owedFundStepBody, parseOwedDebt } = tolkRequire('./wrappers/jettonSlots');
  const { jettonOwedRepairStartValue, jettonOwedRepairStepValue, jettonQuotePrices } = tolkRequire('./wrappers/jettonQuotes');
  const { owedAccountCode, owedCredits, payloadSize } = tolkRequire('./tests/helpers/owedDebts');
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
    const f = await spotPoolFixture({ config: 'default', executor: proxy }), raw = (a: any) => a.toRawString() as string, toNano = core.toNano;
    for (const side of [0, 1]) await f.add(side, [{ binId: 0, amount: toNano('1000'), minShares: 0n }]);
    const code = await owedAccountCode(), AMOUNT = 12_345n;
    const ok = (sent: any, side: number) => sent.transactions.some((t: any) => t.inMessage?.info.type === 'internal' && t.inMessage.info.dest.equals(f.pool.address)
      && t.inMessage.info.src.equals(f.poolWallets[side].address) && t.description.type === 'generic' && t.description.computePhase.type === 'vm'
      && t.description.computePhase.success && !t.description.aborted);
    const expired = () => encodeSwap({ minOut: 0n, deadline: f.chain.now - 1, recipient: f.other.address, refundTo: f.other.address,
      notifyOrigin: false, fwdGram: 0n, refundFwdGram: 0n, fwdPayload: null });
    /** The smallest notification value the pool records: below the value that funds a refund or a debt account. */
    const unfunded = async (side: number, payload: any) => {
      const snap = f.chain.snapshot(), count = all.length; let lo = 0n, hi = (await f.pool.getRefundFloors(side, 0n, false)).owed;
      while (lo + 1n < hi) { const mid = (lo + hi) / 2n; const sent = await f.credit(side, AMOUNT, payload, mid); await f.chain.loadFrom(snap); all.length = count; if (ok(sent, side)) hi = mid; else lo = mid; }
      const id = await f.pool.getOwedNext(); const sent = await f.credit(side, AMOUNT, payload, hi); assert(ok(sent, side));
      assert.equal(await f.pool.getOwedNext(), id + 1n);
      const account = owedAccountAddress(f.pool.address, id, code); assert.notEqual((await f.chain.getContract(account)).accountState?.type, 'active');
      const [credited] = owedCredits(sent.transactions, f.pool.address); assert.equal(credited.id, id);
      return { id: id.toString(), owner: raw(credited.owner), slot: credited.slot, account: raw(account) };
    };
    const debts = [await unfunded(1, expired()), await unfunded(0, core.Cell.EMPTY), await unfunded(1, expired())];
    assert.deepEqual(debts.map(d => d.id), ['0', '1', '2']);
    assert.equal(debts[0]!.owner, debts[2]!.owner); assert.notEqual(debts[0]!.owner, debts[1]!.owner);
    const roots = [f.t3.address, f.x.address], holders = [f.pool.address, f.owner.address, f.other.address];
    let seqno = 100;
    const stage = async (): Promise<Stage> => {
      const head = { seqno: seqno++, utime: f.chain.now, rootHashHex: 'ab'.repeat(32) }, accounts = new Set(all.map(t => t.account));
      for (const r of roots) for (const h of holders) accounts.add(raw(await (r.equals(f.t3.address) ? f.t3 : f.x).getWalletAddress(h)));
      const currentAccounts = [];
      for (const address of [...accounts].sort()) {
        const a = (await f.chain.getContract(core.Address.parse(address))).account;
        currentAccounts.push({ address, shardAccountBoc: core.beginCell().store(core.storeShardAccount(a)).endCell().toBoc().toString('base64') });
      }
      const encode = (r: any) => ({ kind: 'getter', exitCode: r.exitCode, stack: r.stack.map((i: any) => i.type === 'int' ? ['num', i.value.toString()] : i.type === 'null' ? ['null', null] : [i.type, i.cell.toBoc().toString('base64')]) });
      const calls: any[] = [], results: any[] = [];
      for (const r of roots) {
        calls.push({ kind: 'getter', address: raw(r), method: 'get_jetton_data', args: [] }); results.push(encode(await f.chain.runGetMethod(r, 'get_jetton_data', [])));
        for (const h of holders) {
          const arg = core.beginCell().storeAddress(h).endCell();
          calls.push({ kind: 'getter', address: raw(r), method: 'get_wallet_address', args: [{ type: 'slice', cellBoc: arg.toBoc().toString('base64') }] });
          results.push(encode(await f.chain.runGetMethod(r, 'get_wallet_address', [{ type: 'slice', cell: arg }])));
        }
      }
      return { head, transactionCount: all.length, currentAccounts, getters: { calls, results } };
    };
    const poolData = (await f.chain.getContract(f.pool.address)).accountState.state.data.beginParse(); poolData.loadUint(8);
    const market = { pool: raw(f.pool.address), symbol: 'X', binSpacing: poolData.loadUint(16), feePips: poolData.loadUint(32), xDecimals: poolData.loadUint(8) };
    const codeOf = async (a: any) => (await f.chain.getContract(a)).accountState.state.code.hash().toString('hex') as string;
    const walletCode = async (r: any) => (await f.chain.getContract(await (r.equals(f.t3.address) ? f.t3 : f.x).getWalletAddress(f.owner.address))).accountState.state.code.hash().toString('hex');
    const identity = { pool: raw(f.pool.address), poolHash: await codeOf(f.pool.address), factory: raw(f.factory.address), factoryHash: await codeOf(f.factory.address),
      feeSink: raw(f.feeSink.address), treasury: raw(f.treasury.address), owedHash: code.hash().toString('hex'), market,
      tokens: [{ symbol: 'T3', root: raw(f.t3.address), decimals: 9, masterCodeHash: await codeOf(f.t3.address), walletCodeHash: await walletCode(f.t3.address) },
        { symbol: 'X', root: raw(f.x.address), decimals: 9, masterCodeHash: await codeOf(f.x.address), walletCodeHash: await walletCode(f.x.address) }] };
    const fixture: Fixture = { schema: 'tonswap-owed-repair-journal-v1', contractsCommit: execFileSync('git', ['-C', tolk, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      identity, transactions: all, stages: {} as any,
      plan: { a: debts[0]!, b: debts[1]! } };
    const sponsor = await f.chain.treasury('owed-repair-sponsor');
    /** Repair with the entries the indexer serves from the account's saved head, then claim. */
    const repair = async (key: 'a' | 'b', pageLimit: number) => {
      const target = fixture.plan[key], id = BigInt(target.id), account = owedAccountAddress(f.pool.address, id, code), child = f.chain.openContract(OwedAccount.createFromAddress(account));
      const quotes = jettonQuotePrices(f.chain.config, f.chain.now);
      await sponsor.send({ to: account, value: jettonOwedRepairStartValue(quotes), init: { code, data: owedAccountData(f.pool.address, id) }, body: owedFundStartBody() });
      const saved = (await child.getAccount()).state.repair;
      fixture.stages[key] = await stage(); fixture.transactions = all;
      const served = await indexerAt({ ...fixture, transactions: [...all] }, fixture.stages[key], target, saved.head.toString(16).padStart(64, '0'), pageLimit);
      const listed = served.listing.entries.find(e => e.id === target.id); assert(listed && listed.status === 'empty', JSON.stringify(served.listing.entries));
      const debt = parseOwedDebt(core.Cell.fromBase64(listed.debtBoc)), size = payloadSize(debt.payload);
      const cells = served.entries.map(e => core.Cell.fromBase64(owedJournalEntryCell(BigInt(e.id), BigInt('0x' + e.prev), e.debtBoc ? Cell.fromBase64(e.debtBoc) : null).toBoc().toString('base64')));
      for (let i = 0; i < cells.length; i += 8) {
        const batch = cells.slice(i, i + 8), last = i + 8 >= cells.length;
        await sponsor.send({ to: account, value: jettonOwedRepairStepValue(quotes, ...(last ? [size.bits, size.cells] : [])), body: owedFundStepBody(saved.nonce, batch) });
      }
      const state = (await child.getAccount()).state; assert.equal(state.phase, 1, `${key}: the repair restores OPEN`);
      await sponsor.send({ to: account, value: await f.pool.getOwedClaimValue(state.debtCell), body: owedClaimBody(sponsor.address) });
      assert.equal((await child.getAccount()).state.phase, 3, `${key}: the claim is paid`);
    };
    await repair('a', 2); await repair('b', 8);
    fixture.transactions = [...all];
    return fixture;
  } finally { await executor.close(); }
}

const OWED_FUND = 0x4f574644, OWED_PAY = 0x4f575059; // OP.OWED_PAY checked in produce
async function check(f: Fixture) {
  const pool = f.identity.pool, txs = f.transactions.map(e => ({ e, t: verifyOrderTransaction(e) }));
  // A holder transaction's entries must rebuild the head it committed: a ledger read that disagrees is refused.
  const issuing = txs.find(({ e, t }) => e.account === pool && t.succeeded && [...t.tx.outMessages.values()].some(m => m.info.type === 'internal'
    && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === 0x4f574f50))!;
  const manifest = manifestOf(f.identity), owedCode = debtAccountCode(activeOrderAccount(issuing.t.after, f.identity.poolHash).code, f.identity.owedHash);
  const ledger = (data: Cell) => readHolderLedger(data, 'DlmmPool', manifest, pool);
  assert.equal(holderJournalStep(issuing.e, pool, f.identity.poolHash, owedCode, ledger).entries.length, 1);
  assert.throws(() => holderJournalStep(issuing.e, pool, f.identity.poolHash, owedCode, data => ({ ...ledger(data), journal: ledger(data).journal ^ 1n })), OwedJournalMismatch);
  for (const key of ['a', 'b'] as const) {
    const stage = f.stages[key], target = f.plan[key], later = txs.slice(stage.transactionCount);
    const account = target.account;
    // The repair head the account saved before the stage.
    const saved = accountState(stage, account); assert.equal(saved.phase, 0); assert(saved.repairHead);
    const served = await indexerAt(f, stage, target, saved.repairHead, key === 'a' ? 2 : 8);
    // (a) The owner's EMPTY account is listed with the debt the holder journalled; other owners' EMPTY accounts are not.
    const listed = served.listing.entries.find(e => e.id === target.id);
    assert(listed && listed.status === 'empty', `${key}: ${JSON.stringify(served.listing.entries)}`);
    const debt = Cell.fromBase64(listed.debtBoc), d = debt.beginParse(); assert.equal(d.loadUint(8), target.slot); assert.equal(d.loadAddress().toRawString(), target.owner);
    assert.deepEqual(listed.repair, { nonce: listed.repair!.nonce, head: saved.repairHead });
    for (const entry of served.listing.entries) if (entry.status === 'empty') { const s = Cell.fromBase64(entry.debtBoc).beginParse(); s.loadUint(8); assert.equal(s.loadAddress().toRawString(), target.owner); }
    // (b) Pages link from the saved head to the target's issuance, and each step sent on chain carried exactly them.
    let head = saved.repairHead;
    for (const e of served.entries) {
      const cell = owedJournalEntryCell(BigInt(e.id), BigInt('0x' + e.prev), e.debtBoc ? Cell.fromBase64(e.debtBoc) : null);
      assert.equal(cell.hash().toString('hex'), head); assert.equal(e.hash, head); head = e.prev;
    }
    const final = served.entries.at(-1)!; assert.equal(final.id, target.id); assert.equal(final.debtBoc, listed.debtBoc);
    assert(served.pages.every(p => p.entries.length <= (key === 'a' ? 2 : 8)) && served.pages.at(-1)!.complete);
    if (key === 'a') assert(served.pages.length >= 2, 'stage a reads more than one page');
    if (key === 'b') assert(served.entries.some(e => e.debtBoc === null), 'stage b crosses a journalled dispatch');
    const steps = later.filter(({ e, t }) => e.account === account && t.succeeded && t.tx.inMessage?.info.type === 'internal'
      && t.tx.inMessage.body.beginParse().preloadUint(32) === OWED_FUND && t.tx.inMessage.body.beginParse().skip(32).loadUint(2) === 3);
    const sent = steps.flatMap(({ t }) => { const s = t.tx.inMessage!.body.beginParse(); s.skip(34 + 64); let node: Cell | null = s.loadRef(); const out = [];
      while (node) { const n: import("@ton/core").Slice = node.beginParse(); out.push(n.loadRef().toBoc().toString('base64')); node = n.loadMaybeRef(); } return out; });
    assert.deepEqual(sent.map(b => Cell.fromBase64(b).hash().toString('hex')), served.entries.map(e => e.hash), `${key}: the on-chain steps carried the served entries`);
    const restored = steps.at(-1)!.t.after.account!.storage.state; assert(restored.type === 'active');
    const r = restored.state.data!.beginParse(); r.loadAddress(); r.loadUintBig(64); assert.equal(r.loadUint(2), 1); assert(r.loadMaybeRef()!.equals(debt));
    assert(later.some(({ e, t }) => e.account === pool && t.succeeded && t.tx.inMessage?.info.type === 'internal' && t.tx.inMessage.info.src.toRawString() === account
      && t.tx.inMessage.body.beginParse().preloadUint(32) === OWED_PAY), `${key}: the pool paid the restored debt`);
    // A head that is not on the holder's journal above the debt is refused, not answered.
    const manifest = served.manifest, a = served.a, now = Date.now; Date.now = () => stage.head.utime * 1000;
    try {
      const wrong = readOwedJournalRequest({ ...scope(manifest, target.owner, pool, target.slot), id: target.id, head: '0'.repeat(63) + '1' }, manifest);
      await assert.rejects(collectOwedJournalEvidence(manifest, a.source, a.store, wrong), (e: unknown) => e instanceof ProductEvidenceError && e.code === 'journal_head_not_found');
      // A resume position that is not a holder transaction is refused.
      const other = txs.find(({ e }) => e.account !== pool)!;
      const stray = readOwedJournalRequest({ ...scope(manifest, target.owner, pool, target.slot), id: target.id, head: saved.repairHead, at: { lt: other.t.tx.lt.toString(), hash: other.t.hash } }, manifest);
      await assert.rejects(collectOwedJournalEvidence(manifest, a.source, a.store, stray), (e: unknown) => e instanceof ProductEvidenceError && e.status === 503);
      assert.throws(() => readOwedJournalRequest({ ...scope(manifest, target.owner, pool, target.slot), id: target.id, head: saved.repairHead, limit: 9 }, manifest));
    } finally { Date.now = now; }
    console.log(key, 'debt', target.id, 'repaired from', served.entries.length, 'served entries in', served.pages.length, 'pages');
  }
}
function accountState(stage: Stage, address: string) {
  const row = stage.currentAccounts.find(a => a.address === address); assert(row);
  const s = loadShardAccount(Cell.fromBase64(row.shardAccountBoc).beginParse()).account?.storage.state; assert(s?.type === 'active');
  const d = s.state.data!.beginParse(); d.loadAddress(); d.loadUintBig(64); const phase = d.loadUint(2); d.loadMaybeRef(); d.loadMaybeAddress(); d.loadCoins();
  const repair = d.loadMaybeRef(); let repairHead: string | null = null; if (repair) { const q = repair.beginParse(); q.loadUintBig(64); repairHead = q.loadUintBig(256).toString(16).padStart(64, '0'); }
  return { phase, repairHead };
}

async function main() {
  if (process.argv.includes('--refresh')) {
    const tolk = resolve(process.env.TONSWAP_TOLK_DIR ?? join(__dirname, '../../../tonswap_tolk'));
    writeFileSync(fixturePath, gzipSync(JSON.stringify(await produce(tolk))));
  }
  const fixture: Fixture = JSON.parse(gunzipSync(readFileSync(fixturePath)).toString());
  assert.equal(fixture.schema, 'tonswap-owed-repair-journal-v1');
  await check(fixture);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

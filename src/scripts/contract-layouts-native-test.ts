/** Storage the sibling contracts write, decoded by the indexer's readers: DLMM oracle rings (with history,
 * pending and captured marks, the option policy and a split oldest bucket), pool and factory storage
 * (treasury seed lock, seed pools), PerpsEngine launch pools, and the swap requests a pool
 * executes (SWP3 and BuybackExecutor's BBSW), and the Governance and RiskVault owed holders whose storage ends with
 * the release-bound activity relay (none, the release FeeRouter, another address), and T3Hub states around its
 * write-once activity relay binding, with a reserve deposit registered before the binding, and SpotOrderFactory
 * storage (due queue rows, optional StateInit relay) with an automated creation's row insert.
 *
 * The cells come from the contracts' own code (ObsRingHarness) and wrapper serializers at
 * `contractsCommit`, retained in fixtures/contract-layouts-native.json.gz so the ordinary gate needs no sibling.
 *   tsx src/scripts/contract-layouts-native-test.ts            decode the retained cells
 *   tsx src/scripts/contract-layouts-native-test.ts --verify   rebuild them from ../tonswap_tolk and require equal bytes
 *   tsx src/scripts/contract-layouts-native-test.ts --refresh  rewrite the fixture from ../tonswap_tolk (built, clean)
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Address, beginCell, Cell, Dictionary } from '@ton/core';
import { decodeBuybackSwap, decodeObsRing, decodeSwap, factoryPoolSeedLocked, DLMM_POOL_SEED_LOCK, readCurrentDlmmPool, readCurrentPoolFactory } from '../ledger/currentDlmmState';
import { currentMarketSwap } from '../ledger/currentDlmmMarketProjection';
import { decodePerpsEngineState as decodeNativePerpsState, decodePerpsMarket, decodePerpsPending, decodePerpsPosition, perpsLaunchPoolsMatch, perpsPositionKey } from '../ledger/perpsEngine';
import { readCurrentPerpsEngine } from '../runtime/perpsOperationEvidence';
import { readHolderLedger } from '../runtime/currentOwedState';
import { readGovernanceStorage } from '../utils/governanceStorage';
import { readT3Hub } from '../ledger/currentT3State';
import { currentT3BoundaryConfig } from '../ledger/currentT3Proof';
import { readLaunchChild, readLaunchSaleConfig, readLaunchSaleNominee } from '../runtime/launchpadEvidenceState';
import { decodeLaunchChild, decodeLaunchSale, decodeLaunchVesting, launchInitialData, type NativeLaunchRole, type NativeSaleKind } from '../ledger/currentLaunchpadState';
import { currentLaunchpadQuote, decodeLaunchOwedCredited, decodeLaunchSaleEvent, isLaunchPurchaseReturn, launchOwedOpenRecord, verifyLaunchOwedCredit } from '../ledger/currentLaunchpad';
import { tokenTransfer } from '../ledger/currentLaunchpadProof';
import { checkCurrentReleaseLayoutCases } from './support/currentReleaseLayoutCases';
import { orderCreationKey, readOrderFactory } from '../orders/factoryQueue';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';

type Policy = { factory: string; shoutHash: string; shoutDepth: number; outperfHash: string; outperfDepth: number };
type RingCase = { name: string; boc: string; count: number; curValue: number; curHealthy: boolean; splitOldest: boolean;
  slots: [number, { cumV: string; cumH: string; priorRun: number; mask: number; lanes: string }][]; pending: string[]; marks: string[]; policy: Policy | null };
type Relay = 'none' | 'feeRouter' | 'other';
type Purchase = { name: string; payment: string; queryId: string; now: number; buyer: string; before: string; after: string; event: string; rest: string | null };
type Fixture = {
  schema: 'tonswap-contract-layouts-native-v1'; contractsCommit: string;
  rings: RingCase[];
  pools: { name: string; boc: string; address: string; flags: number; policy: Policy | null; ring: string }[];
  factories: { name: string; boc: string; seedPools: { usdt: string; usdc: string } | null; policy: Policy | null; seeded: string[]; unseeded: string[] }[];
  perps: { name: string; boc: string; launchPools: string[] }[];
  holders: { role: 'Governance' | 'RiskVault'; relay: Relay; boc: string }[];
  t3Hub: { relay: string; deployed: string; preBinding: string; bound: string; afterBinding: string };
  perpsOpen: { owner: string; accepted: string; data: string };
  saleChild: string;
  launchpad: {
    initial: { factory: string; creator: string; nonce: string; kind: number; role: number; data: string }[];
    saleNominated: string; saleBound: string; nominee: string;
    vesting: { funded: string; synced: string; deposited: string; syncedDeposited: string };
    purchases: Purchase[];
    owedReturn: { purchase: Purchase; after: string; log: string; open: string; holder: string; amount: string };
  };
  orderFactories: { name: string; boc: string; relay: string | null; seq: number; rows: { dueAt: number; seq: number; order: string }[] }[];
  swaps: { name: string; boc: string; buyback: boolean; minOut: string; deadline: number; recipient: string; refundTo: string; notifyOrigin: boolean;
    fwdGram: string; refundFwdGram: string; fwdPayload: string | null }[];
};
const fixturePath = join(__dirname, 'fixtures/contract-layouts-native.json.gz');
const tolk = resolve(process.env.TONSWAP_TOLK_DIR ?? join(__dirname, '../../../tonswap_tolk'));
const boc = (c: { toBoc(): Buffer }) => c.toBoc().toString('base64');
const cell = (b64: string) => { const roots = Cell.fromBoc(Buffer.from(b64, 'base64')); assert.equal(roots.length, 1); return roots[0]; };
const hex = (c: { hash(): Buffer }) => BigInt('0x' + c.hash().toString('hex')).toString();

/** Builds every case from the contracts checkout; requires its build and in-process harness compiles. */
async function produce(): Promise<Fixture> {
  const commit = execFileSync('git', ['-C', tolk, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['-C', tolk, 'status', '--porcelain', '--', 'contracts', 'wrappers'], { encoding: 'utf8' }).trim();
  assert.equal(dirty, '', 'The contracts checkout must be clean');
  const need = createRequire(join(tolk, 'package.json'));
  const core = need('@ton/core'), { Blockchain } = need('@ton/sandbox');
  const { compile } = need('./tests/helpers/compile');
  const { ObsRingHarness } = need('./wrappers/ObsRingHarness');
  const oracle = need('./wrappers/utils/oracleEvidence'), { worstCaseRing } = need('./wrappers/ObsRingHarness');
  const { poolInitialData, poolIdToCell } = need('./wrappers/DlmmPool'), { poolFactoryInitialData, optionMarkPolicy } = need('./wrappers/DlmmPoolFactory');
  const { perpsEngineConfigToCell, perpsLaunchPools } = need('./wrappers/PerpsEngine');
  const { standardJettonWalletProfile } = need('./wrappers/jettonWalletBudget');
  const { encodeSwap, encodeBuybackSwap } = need('./wrappers/utils/swapPayload');
  const { governanceStateToCell, emptyGovernanceProps, emptyGovernanceStake, governancePolicyNode } = need('./wrappers/utils/governanceBook');
  const { jettonLedgerConfigToCell } = need('./wrappers/jettonSlots'), { riskVaultConfigToCell } = need('./wrappers/RiskVault');
  const { createT3HubWorld } = need('./tests/fixtures/t3Hub'), { t3HubActivityBody, t3HubIntent } = need('./wrappers/T3Hub'), { OP } = need('./wrappers/generated/opcodes');
  const built = (name: string) => core.Cell.fromBoc(readFileSync(join(tolk, 'build', `${name}.boc`)))[0];
  const addr = (byte: number) => new core.Address(0, Buffer.alloc(32, byte));
  const chain = await Blockchain.create(); chain.now = 1_800_000_000;
  const admin = await chain.treasury('layout-admin');

  const harness = chain.openContract(ObsRingHarness.createFromConfig(await compile('ObsRingHarness')));
  await harness.sendDeploy(admin.getSender(), core.toNano('1'));
  const marksOf = async (ring: any) => {
    const stack = (await chain.runGetMethod(harness.address, 'marks', [{ type: 'cell', cell: ring }])).stackReader;
    const inline = { serialize() { throw Error('read only'); }, parse(s: any) { s.skip(s.remainingBits); return null; } };
    const keys = (c: any) => c ? core.Dictionary.loadDirect(core.Dictionary.Keys.BigUint(256), inline, c).keys().map(String) : [];
    stack.readNumber(); return { pending: keys(stack.readCellOpt()), marks: keys(stack.readCellOpt()) };
  };
  const policyOf = (p: any): Policy | null => {
    if (!p) return null;
    const s = p.beginParse(), v = { factory: s.loadAddress().toRawString(), shoutHash: s.loadUintBig(256).toString(), shoutDepth: s.loadUint(16), outperfHash: s.loadUintBig(256).toString(), outperfDepth: s.loadUint(16) };
    s.endParse(); return v;
  };
  const ringCase = async (name: string, ring: any, policy: any): Promise<RingCase> => {
    const r = oracle.ringFromCell(ring), m = await marksOf(ring);
    return { name, boc: boc(ring), count: r.count, curValue: r.curValue, curHealthy: r.curHealthy, splitOldest: r.splitOldest,
      slots: [...r.slots].map(([k, s]: [number, any]) => [k, { cumV: s.cumV.toString(), cumH: s.cumH.toString(), priorRun: s.priorRun, mask: s.mask, lanes: s.lanes.toString() }]),
      pending: m.pending, marks: m.marks, policy: policyOf(policy) };
  };
  const policy = optionMarkPolicy(addr(21), built('ShoutOption'), built('OutperformanceOption'));
  const empty = await harness.getEmptyRing();
  assert(empty.equals(oracle.emptyRingCell()), 'empty_ring() equals the wrapper empty ring');
  // Forty-eight writes: same-bucket updates, adjacent buckets, long gaps, outages and recoveries.
  let ts = 1_800_000_000;
  const writes = Array.from({ length: 48 }, (_, i) => ({ ts: ts += i % 5 === 0 ? 400 : 3 + (i * 7) % 13, value: 1000 + ((i * 37) % 23) - 11, healthy: i % 7 !== 3 }));
  const history = await harness.getTouchMany(empty, writes), last = writes[writes.length - 1].ts;
  let marked = history;
  const owner = 0x1234_5678_9abc_def0_1234_5678_9abc_def0_1234_5678_9abc_def0_1234_5678_9abc_def0n;
  for (const [i, at] of [last - 100, last - 60, last - 20, last + 500].entries()) marked = await harness.getMark(marked, at, owner - BigInt(i) * (1n << 40n));
  for (const ts of [last + 10, last + 30]) marked = (await harness.getTouch(marked, { ts, value: 990, healthy: true })).ring;
  const withPolicy = await harness.getTouchMany(oracle.emptyRingCell(policy), writes.slice(0, 9));
  const full = worstCaseRing(1500);
  const evicted = (await harness.getTouch(oracle.ringToCell(full.ring), { ts: full.newest * 8, value: 1501, healthy: true })).ring;
  const rings = [await ringCase('empty', empty, null), await ringCase('history', history, null), await ringCase('marks', marked, null),
    await ringCase('policy', withPolicy, policy), await ringCase('evicted', evicted, null)];
  assert.deepEqual(rings.map(r => [r.count > 0, r.pending.length, r.marks.length, r.splitOldest]),
    [[false, 0, 0, false], [true, 0, 0, false], [true, 2, 2, false], [true, 0, 0, false], [true, 0, 0, true]], 'every ring branch is covered');
  assert.equal(rings[4].count, oracle.OBS_CAPACITY);

  const t3Wallet = standardJettonWalletProfile(30000), budget = standardJettonWalletProfile(40000).budget;
  const id = (xMaster: any) => ({ xMaster, binSpacing: 10, feePips: 3000, xDecimals: 6, walletGasX: 40000, walletGramX: 0n, walletBudgetX: budget });
  const [usdt, usdc, project] = [id(addr(31)), id(addr(32)), id(addr(33))];
  const identity = (x: any, lockTreasurySeed: boolean, optionPolicy?: any) => ({ lockTreasurySeed, optionPolicy, factory: addr(11), feeSink: addr(12), treasury: addr(13), t3Master: addr(14), t3Wallet, id: x });
  const poolCase = (name: string, data: any, address: any, optionPolicy: any) => ({ name, boc: boc(data), address: address.toRawString(), flags: data.beginParse().loadUint(8), policy: policyOf(optionPolicy), ring: boc(data.refs[2]) });
  // The oracle reference of a pool with activity is the contracts' ring: the initial pool with `marks` in its place.
  const reserve = poolInitialData(identity(usdt, true, policy)), active = poolInitialData(identity(project, false));
  const activeRing = core.beginCell().storeBits(active.beginParse().loadBits(active.bits.length));
  active.refs.forEach((r: any, i: number) => activeRing.storeRef(i === 2 ? marked : r));
  const pools = [poolCase('reserve-seed-locked', reserve, addr(41), policy), poolCase('project-with-ring', activeRing.endCell(), addr(42), null)];

  const poolCode = built('DlmmPool');
  const factoryConfig = { governance: addr(1), feeSink: addr(12), treasury: addr(13), t3Master: addr(14), t3Wallet, blockedX: addr(15), poolCode };
  const factories = [
    { name: 'release', boc: boc(poolFactoryInitialData({ ...factoryConfig, optionPolicy: policy, seedPools: { usdt, usdc } })),
      seedPools: { usdt: hex(poolIdToCell(usdt)), usdc: hex(poolIdToCell(usdc)) }, policy: policyOf(policy),
      seeded: [boc(poolIdToCell(usdt)), boc(poolIdToCell(usdc))], unseeded: [boc(poolIdToCell(project))] },
    { name: 'plain', boc: boc(poolFactoryInitialData({ ...factoryConfig, blockedX: null })), seedPools: null, policy: null,
      seeded: [], unseeded: [boc(poolIdToCell(usdt))] },
  ];

  const perpsConfig = (launchPools: any[]) => perpsEngineConfigToCell({ launchPools, governance: addr(1), feeSink: addr(12), riskVault: addr(16), treasury: addr(13),
    t3: { slot: 0, master: addr(14), ...t3Wallet }, fees: [30, 30, 30, 20, 10] });
  const perps = [[], [addr(41)], [addr(41), addr(42), addr(43)]].map((pools, i) => {
    const data = perpsConfig(pools);
    return { name: `launch-pools-${pools.length}`, boc: boc(data), launchPools: perpsLaunchPools(data).map((a: any) => a.toRawString()) };
  });

  // Swap requests as the wrappers encode them; a buyback order is shaped as BuybackExecutor sends it.
  const order = (fwdPayload: any) => ({ minOut: 987654321n, deadline: 1_800_000_120, recipient: addr(61), refundTo: addr(62), notifyOrigin: false,
    fwdGram: 20_000_000n, refundFwdGram: 3_000_000n, fwdPayload });
  const swaps = ([['swap', false, null], ['buyback', true, null], ['buyback-payload', true, core.beginCell().storeUint(7, 32).endCell()]] as const)
    .map(([name, buyback, payload]) => {
      const o = order(payload), c = buyback ? encodeBuybackSwap(o) : encodeSwap(o);
      return { name, boc: boc(c), buyback, minOut: o.minOut.toString(), deadline: o.deadline, recipient: o.recipient.toRawString(), refundTo: o.refundTo.toRawString(),
        notifyOrigin: o.notifyOrigin, fwdGram: o.fwdGram.toString(), refundFwdGram: o.refundFwdGram.toString(), fwdPayload: payload && boc(payload) };
    });
  // Owed holders of the manifest fixture's release, written by the wrappers' storage serializers.
  const m = runtimeManifestFixture(), at = (role: keyof typeof m.contracts) => core.Address.parse(m.contracts[role]!.address);
  const relays: [Relay, any][] = [['none', undefined], ['feeRouter', at('FeeRouter')], ['other', addr(71)]];
  // The pause guardian sits between the treasury and the relay: none beside no relay, a wallet beside the others.
  const governanceHolder = (activityRelay: any) => governanceStateToCell({ phase: 1, bootstrap: null, bootstrapDeadline: 2_592_000, salt: 7n, handoffBucket: 0,
    jetton: jettonLedgerConfigToCell([{ slot: 0, master: at('TSMinter'), ...t3Wallet }]), sweeps: core.beginCell().storeUint(0, 256).storeDict(null).endCell(),
    treasury: at('Treasury'), guardian: activityRelay ? addr(72) : null, activityRelay, ts: { merkleClaim: at('MerkleClaim'), genesisTotal: 1_000_000n, supplyBase: 1_000n },
    policy: core.Dictionary.empty(core.Dictionary.Keys.BigUint(256), governancePolicyNode), policyCount: 0, stake: emptyGovernanceStake(), props: emptyGovernanceProps() });
  const riskHolder = (activityRelay: any) => riskVaultConfigToCell({ governance: at('Governance'), treasury: at('Treasury'), t3Master: at('T3Hub'), t3Wallet, activityRelay });
  const holders = ([['Governance', governanceHolder], ['RiskVault', riskHolder]] as const)
    .flatMap(([role, build]) => relays.map(([relay, address]) => ({ role, relay, boc: boc(build(address)) })));
  // A hub deployed without its relay (as a release deploys T3Hub before FeeRouter) registers a reserve deposit as a
  // pending receipt even though it refuses the mint, then governance binds the relay once (T3GV action 5).
  const w = await createT3HubWorld('default', undefined, {}, null);
  const hubData = async () => { const s = (await w.chain.getContract(w.hub.address)).accountState; assert(s?.type === 'active'); return boc(s.state.data); };
  const deployed = await hubData();
  await w.deposit(0, 1_000_000n, t3HubIntent('mint', w.owner.address), core.toNano('1'));
  assert.equal(w.records[0].size, 1, 'the deposit before the binding is a receipt');
  const preBinding = await hubData(), relay = (await w.chain.treasury('t3-activity-relay')).address;
  await w.hub.send(w.issuer.getSender(), await w.hub.getMinValue(OP.T3_GOV), t3HubActivityBody(relay));
  const bound = await hubData();
  await w.deposit(0, 1_000_000n, t3HubIntent('mint', w.owner.address));
  assert.equal(w.records[0].size, 2, 'the deposit after the binding is a receipt');
  const t3Hub = { relay: relay.toRawString(), deployed, preBinding, bound, afterBinding: await hubData() };
  // PerpsEngine storage after an open position, written by the engine itself.
  const { createPerpsWorld } = need('./tests/fixtures/perpsFresh'), pw = await createPerpsWorld('default');
  // An open is two steps: the engine accepts the order for a fill second, and anyone completes it from then on.
  const pxOpen = { kind: 'open', marketId: 1, deadline: pw.chain.now! + 600, size: core.toNano('5'), limit: core.toNano('2'), leverage: 20000 };
  const engineData = async () => { const s = (await pw.chain.getContract(pw.perps.address)).accountState; assert(s?.type === 'active'); return boc(s.state.data); };
  const pxSent = await pw.request(pxOpen, core.toNano('6')), accepted = await engineData();
  await pw.complete(pxSent, pw.owner.address, 1);
  const perpsOpen = { owner: pw.owner.address.toRawString(), accepted, data: await engineData() };
  // A sale SaleFactory created: the child storage with the config the factory writes.
  const { launchpadFixture } = need('./tests/fixtures/launchpad'), lf = await launchpadFixture({});
  const sale = (await lf.chain.getContract(lf.sale.address)).accountState; assert(sale?.type === 'active');
  const saleChild = boc(sale.state.data);
  // Launchpad books and logs as the batch contracts write them: the SaleBook nominee (K02), the VestBook 256-bit
  // counters and sweep state (K03), and purchases booking their exact cost with the rest returned or owed (K13).
  const { childInitialData } = need('./wrappers/utils/launchpadInit'), { ManualRouter } = need('./tests/helpers/manualRouter');
  const { fixedPricingToCell, bondingPricingToCell, auctionPricingToCell } = need('./wrappers/utils/launchpadSaleConfigCodec');
  const { jettonTransferBody } = need('./wrappers/Jetton'), { internal } = need('@ton/sandbox');
  const dataOf = async (w: any, at: any) => { const s = (await w.chain.getContract(at)).accountState; assert(s?.type === 'active'); return boc(s.state.data); };
  const opOf = (m: any) => !m.body.isExotic && m.body.bits.length >= 32 ? m.body.beginParse().preloadUint(32) : null;
  const vf = await launchpadFixture({ vesting: true }), children = await vf.factory.getChildAddresses(vf.owner.address, vf.nonce, vf.kind);
  const launchInitial = [0, 1, 2].map(role => {
    const data = childInitialData({ factory: vf.factory.address, creator: vf.owner.address, nonce: vf.nonce, kind: vf.kind, role });
    assert(core.contractAddress(0, { code: vf.codes[role === 0 ? vf.kind : role + 2], data }).equals([children.sale, children.lp, children.vesting][role]), `role ${role}: the factory's initial data`);
    return { factory: vf.factory.address.toRawString(), creator: vf.owner.address.toRawString(), nonce: String(vf.nonce), kind: vf.kind, role, data: boc(data) };
  });
  await vf.sale.sendDiscoverWallets(vf.owner.getSender(), await vf.sale.getMinDiscover());
  const saleNominated = await dataOf(vf, vf.sale.address);
  await vf.transfer(1, vf.sale.address, vf.terms.caps.saleSupply + vf.terms.caps.saleSupply / 2n, await vf.sale.getMinForward(0, 1));
  const saleBound = await dataOf(vf, vf.sale.address), vestAmount = vf.terms.vesting.amount, silent = core.toNano('2');
  await vf.transfer(1, vf.vesting.address, vestAmount, await vf.vesting.getMinForward());
  await (await vf.wallet(1, vf.owner.address)).sendTransfer(vf.owner.getSender(), core.toNano('1'), { amount: silent, destination: vf.vesting.address, responseDestination: vf.owner.address, forwardTonAmount: 0n });
  const vestingFunded = await dataOf(vf, vf.vesting.address);
  await vf.owner.send({ to: vf.vesting.address, value: await vf.vesting.getMinValue(OP.VEST_SYNC), body: core.beginCell().storeUint(OP.VEST_SYNC, 32).storeUint(7, 64).storeCoins(silent).endCell() });
  const vesting = { funded: vestingFunded, synced: await dataOf(vf, vf.vesting.address), deposited: String(vestAmount), syncedDeposited: String(vestAmount + silent) };
  // Coarse sales (10 raw tokens at about 100 T3 each) so that payments leave a rest.
  const T3 = 10n ** 9n, SCALE = 10n ** 18n, UNIT = 100n * T3;
  // A sale's minimum must buy a token at its highest price: the Dutch sale starting at 200 T3 needs 200 T3.
  const coarse = async (kind: number, pricing: any, minContribution = 100n * T3) => {
    const f = await launchpadFixture({ kind, terms: { caps: { softCap: 200n * T3, hardCap: 1000n * T3, minContribution, maxContribution: 1000n * T3, saleSupply: 10n }, pricing } });
    await f.arm(); assert((await f.sale.getState()).armed); return f;
  };
  const purchased = (name: string, f: any, payment: bigint, queryId: bigint, now: number, before: string, txs: any[], after: string) => {
    const credit = txs.filter((t: any) => t.inMessage?.info.type === 'internal' && t.inMessage.info.dest.equals(f.sale.address) && opOf(t.inMessage) === OP.TEP74_TRANSFER_NOTIFICATION);
    assert.equal(credit.length, 1, name);
    const outs = credit[0].outMessages.values(), event = outs.filter((m: any) => m.info.type === 'external-out' && opOf(m) === OP.SALE_EVENT);
    const rest = outs.filter((m: any) => m.info.type === 'internal' && opOf(m) === OP.TEP74_TRANSFER);
    assert(event.length === 1 && rest.length <= 1, name);
    return { name, payment: String(payment), queryId: String(queryId), now, buyer: f.other.address.toRawString(), before, after, event: boc(event[0].body), rest: rest[0] ? boc(rest[0].body) : null };
  };
  const purchase = async (name: string, f: any, payment: bigint, queryId: bigint, now: number) => {
    f.chain.now = now; const before = await dataOf(f, f.sale.address), r = await f.contribute(payment, f.other, 1n, queryId);
    return purchased(name, f, payment, queryId, now, before, r.transactions, await dataOf(f, f.sale.address));
  };
  const fixed = await coarse(0, fixedPricingToCell({ price: UNIT * SCALE }));
  const curve = await coarse(1, bondingPricingToCell({ curveKind: 1, basePrice: UNIT * SCALE, slopeNumerator: UNIT * SCALE / 10n, slopeDenominator: 1n }));
  const dutch = await coarse(2, auctionPricingToCell({ startPrice: 2n * UNIT * SCALE, reservePrice: UNIT * SCALE, decayInterval: 30, tickSize: UNIT * SCALE / 10n }), 200n * T3);
  const purchases = [await purchase('fixed, 150 T3 for one 100 T3 token', fixed, 150n * T3, 11n, fixed.terms.startTime),
    await purchase('curve, 250 T3 buys two tokens for 220 T3', curve, 250n * T3, 12n, curve.terms.startTime),
    await purchase('Dutch, 250 T3 at 190 T3 a token', dutch, 250n * T3, 13n, dutch.terms.startTime + 45),
    await purchase('fixed, an exact payment returns nothing', fixed, 200n * T3, 14n, fixed.terms.startTime + 1)];
  // A rest the sale's wallet bounces: the sale opens a debt account for the buyer and logs OWED_CREDITED (reason 3).
  const router = new ManualRouter(fixed.chain), buyerWallet = await fixed.wallet(0, fixed.other.address), saleWallet = await fixed.wallet(0, fixed.sale.address);
  const bounceAt = fixed.terms.startTime + 2, bounceQuery = 15n; fixed.chain.now = bounceAt;
  const bounceBefore = await dataOf(fixed, fixed.sale.address), forward = await fixed.sale.getMinForward(OP.SALE_CONTRIBUTE, 0);
  router.enqueue(internal({ from: fixed.other.address, to: buyerWallet.address, value: forward + core.toNano('2'),
    body: jettonTransferBody({ queryId: bounceQuery, amount: 150n * T3, destination: fixed.sale.address, responseDestination: fixed.other.address, forwardTonAmount: forward, forwardPayload: core.beginCell().storeUint(OP.SALE_CONTRIBUTE, 32).storeCoins(1n).endCell() }) }));
  const back = (m: any) => m.info.type === 'internal' && !m.info.bounced && m.info.src.equals(fixed.sale.address) && m.info.dest.equals(saleWallet.address) && opOf(m) === OP.TEP74_TRANSFER;
  await router.drain(back); assert.equal(router.pending.filter(back).length, 1);
  const credited = purchased('fixed, a rest the sale wallet bounces', fixed, 150n * T3, bounceQuery, bounceAt, bounceBefore, router.transactions, await dataOf(fixed, fixed.sale.address));
  const held = await fixed.chain.getContract(saleWallet.address), saved = held.account;
  held.account = { ...saved, account: { ...saved.account, storageStats: { ...saved.account.storageStats, duePayment: core.toNano('0.11') }, storage: { ...saved.account.storage, balance: { coins: 0n } } } };
  await fixed.chain.sendMessage(internal({ from: fixed.admin.address, to: saleWallet.address, value: 0n, body: core.Cell.EMPTY }));
  assert.equal(held.accountState?.type, 'frozen');
  await router.drain();
  const bounced = router.transactions.filter((t: any) => t.inMessage?.info.type === 'internal' && t.inMessage.info.bounced && t.inMessage.info.dest.equals(fixed.sale.address));
  assert.equal(bounced.length, 1);
  const owedLog = bounced[0].outMessages.values().filter((m: any) => m.info.type === 'external-out' && opOf(m) === OP.OWED_CREDITED);
  assert.equal(owedLog.length, 1);
  const owedOpen = bounced[0].outMessages.values().filter((m: any) => m.info.type === 'internal' && opOf(m) === OP.OWED_OPEN);
  assert.equal(owedOpen.length, 1);
  const owedReturn = { purchase: credited, after: await dataOf(fixed, fixed.sale.address), log: boc(owedLog[0].body), open: boc(owedOpen[0].body), holder: fixed.sale.address.toRawString(), amount: String(50n * T3) };
  const launchpad = { initial: launchInitial, saleNominated, saleBound, nominee: (await vf.wallet(1, vf.sale.address)).address.toRawString(), vesting, purchases, owedReturn };
  // SpotOrderFactory StateInit data and later due queues, written by the wrapper's storage serializer.
  const { spotOrderFactoryConfigToCell } = need('./wrappers/SpotOrderFactory'), orderCode = built('SpotOrder');
  const orderRows = [{ dueAt: 1_800_000_600, seq: 1, order: addr(81) }, { dueAt: 1_800_000_300, seq: 2, order: addr(82) }, { dueAt: 1_800_000_900, seq: 3, order: addr(83) }];
  const orderFactory = (name: string, activityRelay: any, rows: typeof orderRows, seq = rows.length) => ({ name,
    boc: boc(spotOrderFactoryConfigToCell({ orderCode, salt: 0x0a0b0c0dn, activityRelay }, rows, seq)), relay: activityRelay?.toRawString() ?? null, seq,
    rows: rows.map(r => ({ dueAt: r.dueAt, seq: r.seq, order: r.order.toRawString() })) });
  const orderFactories = [orderFactory('deployed', undefined, []), orderFactory('deployed-relay', at('FeeRouter'), []),
    orderFactory('queued', at('FeeRouter'), orderRows.slice(0, 2)), orderFactory('inserted', at('FeeRouter'), orderRows),
    orderFactory('drained', at('FeeRouter'), [], 3)];
  return { schema: 'tonswap-contract-layouts-native-v1', contractsCommit: commit, rings, pools, factories, perps,
    holders, t3Hub, orderFactories, perpsOpen, saleChild, launchpad, swaps };
}

const policyText = (p: { factory: string; shoutHash: bigint; shoutDepth: number; outperfHash: bigint; outperfDepth: number } | null) =>
  p && { factory: p.factory, shoutHash: p.shoutHash.toString(), shoutDepth: p.shoutDepth, outperfHash: p.outperfHash.toString(), outperfDepth: p.outperfDepth };
const rejects = (decode: () => unknown, why: string) => assert.throws(decode, Error, why);
/** A release manifest naming the engine's own peers, with the given spot pools. */
function engineManifest(state: ReturnType<typeof decodeNativePerpsState>, spotPools: string[]) {
  const base = runtimeManifestFixture(), role = (key: 'Governance' | 'FeeRouter' | 'RiskVault' | 'Treasury' | 'T3Hub', a: Address) => ({ ...base.contracts[key]!, address: a.toRawString() });
  const master = state.ledger.slots.get(0)!.master.toRawString();
  return { ...base, perpsMarkets: [], tokens: base.tokens.map(t => t.symbol === 'T3' ? { ...t, root: master } : t), spotMarkets: spotPools.map((pool, i) => ({ ...base.spotMarkets[i % base.spotMarkets.length]!, pool })),
    contracts: { ...base.contracts, Governance: role('Governance', state.governance), FeeRouter: role('FeeRouter', state.peers.feeSink),
      RiskVault: role('RiskVault', state.peers.riskVault), Treasury: role('Treasury', state.peers.treasury), T3Hub: role('T3Hub', state.ledger.slots.get(0)!.master) } };
}

function check(f: Fixture) {
  assert.equal(f.schema, 'tonswap-contract-layouts-native-v1');
  let checks = 0;
  for (const r of f.rings) {
    const c = cell(r.boc), ring = decodeObsRing(c);
    assert.deepEqual({ count: ring.count, curValue: ring.curValue, curHealthy: ring.curHealthy }, { count: r.count, curValue: r.curValue, curHealthy: r.curHealthy }, r.name);
    assert.deepEqual(ring.history.map(b => [b.key, { cumV: b.slot.cumV.toString(), cumH: b.slot.cumH.toString(), priorRun: b.slot.priorRun, mask: b.slot.mask, lanes: b.slot.lanes.toString() }]), r.slots, r.name);
    assert.deepEqual(ring.pending.keys().map(String).sort(), [...r.pending].sort(), r.name);
    assert.deepEqual(ring.marks.keys().map(String).sort(), [...r.marks].sort(), r.name);
    assert.equal(ring.markCount, r.pending.length + r.marks.length);
    assert.deepEqual(policyText(ring.policy), r.policy, r.name);
    checks++;
  }
  // Each ring layout rule rejects a cell that breaks only that rule.
  const marks = cell(f.rings.find(r => r.name === 'marks')!.boc), history = cell(f.rings.find(r => r.name === 'history')!.boc);
  const withHeader = (c: Cell, edit: (s: ReturnType<Cell['beginParse']>, b: ReturnType<typeof beginCell>) => void) => {
    const s = c.beginParse(), b = beginCell(); edit(s, b); b.storeSlice(s); return b.endCell();
  };
  rejects(() => decodeObsRing(withHeader(history, (s, b) => b.storeUint(s.loadUint(16) + 1, 16))), 'count above the buckets held');
  rejects(() => decodeObsRing(withHeader(history, (s, b) => b.storeUint(s.loadUint(16) - 1, 16))), 'count below the buckets held');
  const tail = (c: Cell) => { const s = c.beginParse(); s.skip(16 + 32 + 1); const h = s.loadMaybeRef(); return { h, s }; };
  const { h: markHistory, s: markTail } = tail(marks), markCount = markTail.loadUint(16), pending = markTail.loadMaybeRef(), captured = markTail.loadMaybeRef();
  markTail.endParse();
  const rebuild = (count: number, p: Cell | null, m: Cell | null, extra?: (b: ReturnType<typeof beginCell>) => void) => {
    const s = marks.beginParse(), b = beginCell().storeUint(s.loadUint(16), 16).storeInt(s.loadInt(32), 32).storeBit(s.loadBit()).storeMaybeRef(markHistory)
      .storeUint(count, 16).storeMaybeRef(p).storeMaybeRef(m); extra?.(b); return b.endCell();
  };
  assert.equal(decodeObsRing(rebuild(markCount, pending, captured)).markCount, markCount);
  rejects(() => decodeObsRing(rebuild(markCount + 1, pending, captured)), 'mark count above the marks held');
  rejects(() => decodeObsRing(rebuild(markCount - 1, pending, captured)), 'mark count below the marks held');
  const pendingDict = Dictionary.loadDirect(Dictionary.Keys.BigUint(256), Dictionary.Values.Bool(), pending!);
  const capturedKey = Dictionary.loadDirect(Dictionary.Keys.BigUint(256), { serialize() {}, parse(s) { s.skip(s.remainingBits); return 0; } }, captured!).keys()[0];
  const overlap = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Bool()); for (const [k, v] of pendingDict) overlap.set(k, v); overlap.set(capturedKey, true);
  rejects(() => decodeObsRing(rebuild(markCount + 1, beginCell().storeDictDirect(overlap).endCell(), captured)), 'a key both pending and captured');
  const unset = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Bool()); for (const [k] of pendingDict) unset.set(k, false);
  rejects(() => decodeObsRing(rebuild(markCount, beginCell().storeDictDirect(unset).endCell(), captured)), 'a pending flag that is not true');
  rejects(() => decodeObsRing(rebuild(markCount, pending, captured, b => b.storeBit(false))), 'trailing ring bits');
  const policyCase = f.rings.find(r => r.name === 'policy')!, policyCell = cell(policyCase.boc).refs.at(-1)!;
  rejects(() => decodeObsRing(rebuild(markCount, pending, captured, b => b.storeRef(beginCell().storeSlice(policyCell.beginParse()).storeBit(true).endCell()))), 'a policy with trailing bits');
  rejects(() => decodeObsRing(rebuild(markCount, pending, captured, b => b.storeRef(policyCell).storeRef(policyCell))), 'two policy references');
  // A history whose last bucket precedes its oldest one.
  const bucket = (key: number) => beginCell().storeUint(key, 32).storeInt(0, 64).storeUint(0, 40).storeInt(-1, 33).storeUint(0, 8).storeUint(0, 256);
  const disordered = beginCell().storeMaybeRef(bucket(9).endCell()).storeDict(null).storeBit(false).storeBuilder(bucket(5)).endCell();
  rejects(() => decodeObsRing(beginCell().storeUint(2, 16).storeInt(0, 32).storeBit(false).storeMaybeRef(disordered).storeUint(0, 16).storeDict(null).storeDict(null).endCell()), 'buckets out of order');
  const ordered = beginCell().storeMaybeRef(bucket(5).endCell()).storeDict(null).storeBit(false).storeBuilder(bucket(9)).endCell();
  assert.deepEqual(decodeObsRing(beginCell().storeUint(2, 16).storeInt(0, 32).storeBit(false).storeMaybeRef(ordered).storeUint(0, 16).storeDict(null).storeDict(null).endCell()).history.map(b => b.key), [5, 9]);
  checks += 10;

  for (const p of f.pools) {
    const state = readCurrentDlmmPool(cell(p.boc), p.address);
    assert.equal(state.flags, p.flags, p.name);
    assert.deepEqual(policyText(state.oracle.policy), p.policy, p.name);
    assert.equal(state.oracle.count, decodeObsRing(cell(p.ring)).count, p.name);
    checks++;
  }
  assert.equal(f.pools[0].flags, DLMM_POOL_SEED_LOCK, 'the reserve pool StateInit locks its treasury seed');
  assert(f.pools[1].flags === 0 && decodeObsRing(cell(f.pools[1].ring)).marks.size > 0);

  for (const x of f.factories) {
    const factory = readCurrentPoolFactory(cell(x.boc));
    assert.deepEqual(factory.seedPools && { usdt: factory.seedPools.usdt.toString(), usdc: factory.seedPools.usdc.toString() }, x.seedPools, x.name);
    assert.deepEqual(policyText(factory.optionPolicy), x.policy, x.name);
    for (const id of x.seeded) assert.equal(factoryPoolSeedLocked(factory, cell(id)), true, x.name);
    for (const id of x.unseeded) assert.equal(factoryPoolSeedLocked(factory, cell(id)), false, x.name);
    const s = cell(x.boc).beginParse(), refs = cell(x.boc).refs;
    rejects(() => readCurrentPoolFactory(beginCell().storeSlice(s).storeBit(false).endCell()), 'factory trailing bits');
    if (factory.seedPools) {
      const short = beginCell().storeUint(factory.seedPools.usdt, 256).endCell(), data = cell(x.boc), b = beginCell().storeBits(data.beginParse().loadBits(data.bits.length));
      refs.forEach((r, i) => b.storeRef(i === refs.length - 1 ? short : r));
      rejects(() => readCurrentPoolFactory(b.endCell()), 'a seed pools cell without the USDC id');
    }
    checks++;
  }

  for (const p of f.perps) {
    const state = decodeNativePerpsState(cell(p.boc)), pools = p.launchPools.map(a => Address.parse(a));
    assert.deepEqual(state.peers.launchPools.keys().map(a => a.toRawString()).sort(), [...p.launchPools].sort(), p.name);
    assert.equal(perpsLaunchPoolsMatch(state, pools), true, p.name);
    assert.equal(perpsLaunchPoolsMatch(state, [...pools, Address.parse(`0:${'ee'.repeat(32)}`)]), false, p.name);
    if (pools.length) assert.equal(perpsLaunchPoolsMatch(state, pools.slice(1)), false, p.name);
    // The operation evidence reader binds the same set to the manifest's spot pools.
    readCurrentPerpsEngine(cell(p.boc), engineManifest(state, p.launchPools));
    rejects(() => readCurrentPerpsEngine(cell(p.boc), engineManifest(state, [...p.launchPools, `0:${'ee'.repeat(32)}`])), `${p.name}: manifest spot pool outside the launch pools`);
    if (pools.length) rejects(() => readCurrentPerpsEngine(cell(p.boc), engineManifest(state, p.launchPools.slice(1))), `${p.name}: launch pool outside the manifest spot pools`);
    checks++;
  }
  const engine = cell(f.perps.at(-1)!.boc), peers = engine.refs[0].beginParse();
  const peerAddresses = [peers.loadAddress(), peers.loadAddress(), peers.loadAddress()], bucketId = peers.loadUint(16), launch = peers.loadDict(Dictionary.Keys.Address(), Dictionary.Values.Bool());
  launch.set(launch.keys()[0], false);
  const peersWith = (pools: typeof launch) => { const b = beginCell(); for (const a of peerAddresses) b.storeAddress(a); return b.storeUint(bucketId, 16).storeDict(pools).endCell(); };
  const engineWith = (peerCell: Cell) => { const b = beginCell().storeBits(engine.beginParse().loadBits(engine.bits.length)); engine.refs.forEach((r, i) => b.storeRef(i === 0 ? peerCell : r)); return b.endCell(); };
  rejects(() => decodeNativePerpsState(engineWith(peersWith(launch))), 'a launch pool stored false');
  const withoutPools = beginCell(); for (const a of peerAddresses) withoutPools.storeAddress(a);
  const noLaunchPools = withoutPools.storeUint(bucketId, 16).endCell(), manifest = engineManifest(decodeNativePerpsState(engine), f.perps.at(-1)!.launchPools);
  rejects(() => decodeNativePerpsState(engineWith(noLaunchPools)), 'peers without the launch pools map');
  rejects(() => readCurrentPerpsEngine(engineWith(peersWith(launch)), manifest), 'operation evidence: a launch pool stored false');
  rejects(() => readCurrentPerpsEngine(engineWith(noLaunchPools), manifest), 'operation evidence: peers without the launch pools map');
  checks += 4;

  const holderManifest = runtimeManifestFixture();
  assert.deepEqual(f.holders.map(h => `${h.role}:${h.relay}`), ['Governance', 'RiskVault'].flatMap(r => ['none', 'feeRouter', 'other'].map(x => `${r}:${x}`)));
  for (const h of f.holders) {
    // A release holder keeps its debts in debt accounts: the ledger ends with the next account id and the journal.
    const data = cell(h.boc), read = () => { const l = readHolderLedger(data, h.role, holderManifest, holderManifest.contracts[h.role]!.address); return l; };
    const master = (h.role === 'Governance' ? holderManifest.contracts.TSMinter : holderManifest.contracts.T3Hub)!.address;
    if (h.relay === 'feeRouter') assert.equal(read().slots.get(0)?.master, master);
    else rejects(read, `${h.role} ${h.relay}`);
    checks++;
    if (h.role === 'Governance') {
      const state = readGovernanceStorage(data), relay = state.activityRelay?.toRawString() ?? null;
      assert.equal(relay, { none: null, feeRouter: holderManifest.contracts.FeeRouter!.address, other: `0:${'47'.repeat(32)}` }[h.relay], `Governance storage reader: ${h.relay}`); checks++;
      assert.equal(state.guardian?.toRawString() ?? null, h.relay === 'none' ? null : `0:${'48'.repeat(32)}`, `Governance guardian: ${h.relay}`); checks++;
    }
    if (h.relay === 'feeRouter') {
      // Nothing may follow the relay.
      const extended = h.role === 'RiskVault' ? beginCell().storeSlice(data.beginParse()).storeBit(false).endCell() : (() => {
        const b = beginCell().storeBits(data.beginParse().loadBits(data.bits.length));
        data.refs.forEach((r, i) => b.storeRef(i === 0 ? beginCell().storeSlice(r.beginParse()).storeBit(false).endCell() : r)); return b.endCell(); })();
      rejects(() => readHolderLedger(extended, h.role, holderManifest, holderManifest.contracts[h.role]!.address), `${h.role}: a bit after the relay`); checks++;
    }
  }

  // T3Hub history around the write-once relay: every state keeps the immutable config; the relay appears once.
  const [deployed, preBinding, bound, afterBinding] = (['deployed', 'preBinding', 'bound', 'afterBinding'] as const).map(k => readT3Hub(cell(f.t3Hub[k])));
  assert.deepEqual([deployed, preBinding, bound, afterBinding].map(s => s.activity), [null, null, f.t3Hub.relay, f.t3Hub.relay]);
  assert.equal(new Set([deployed, preBinding, bound, afterBinding].map(s => s.immutableConfigHash)).size, 1);
  assert.notEqual(preBinding.configHash, afterBinding.configHash, 'the receipt before the binding carries another config hash');
  const binding = (s: typeof bound) => ({ configHash: s.configHash, immutableConfigHash: s.immutableConfigHash, activity: s.activity });
  const current = binding(afterBinding);
  // A bound hub: the pre-binding receipt, the binding itself and later receipts are all current history.
  for (const [a, z] of [[deployed, preBinding], [preBinding, bound], [bound, afterBinding]]) { currentT3BoundaryConfig(a, z, current); checks++; }
  rejects(() => currentT3BoundaryConfig(bound, preBinding, current), 'a relay that unbinds');
  rejects(() => currentT3BoundaryConfig(bound, afterBinding, { ...current, configHash: '00'.repeat(32), activity: `0:${'ee'.repeat(32)}` }), 'another relay');
  // An unbound hub knows only its own config.
  currentT3BoundaryConfig(deployed, preBinding, binding(preBinding));
  rejects(() => currentT3BoundaryConfig(preBinding, bound, binding(preBinding)), 'a relay the current hub does not have');
  checks += 4;
  // The hub writes its relay field even before the binding (addr_none); a config without the field is not a hub state.
  const withoutRelayField = (data: Cell) => {
    const config = data.refs[0], bits = config.bits.length;
    assert(!config.bits.at(bits - 2) && !config.bits.at(bits - 1), 'an unbound hub stores addr_none');
    const stripped = beginCell().storeBits(config.bits.substring(0, bits - 2)); config.refs.forEach(r => stripped.storeRef(r));
    const root = beginCell(); data.refs.forEach((r, i) => root.storeRef(i === 0 ? stripped.endCell() : r)); return root.endCell();
  };
  for (const k of ['deployed', 'preBinding'] as const) {
    const stripped = withoutRelayField(cell(f.t3Hub[k]));
    rejects(() => readT3Hub(stripped), `T3Hub ${k} without its relay field`); checks++;
  }

  // PerpsEngine with an accepted order: it holds the order's terms, its fill second and the notional it was accepted for.
  const perpsAccepted = decodeNativePerpsState(cell(f.perpsOpen.accepted)), acceptedKey = perpsPositionKey(Address.parse(f.perpsOpen.owner), 1);
  const acceptedOrder = decodePerpsPending(perpsAccepted.book.pendings.get(acceptedKey)!);
  assert(perpsAccepted.book.positions.size === 0 && acceptedOrder.fillAt > acceptedOrder.requestedAt && acceptedOrder.sentAt === 0 && acceptedOrder.terms.level === 1 && acceptedOrder.notional > 0n && !acceptedOrder.reservation, 'the accepted order waits for its fill second');
  assert(perpsAccepted.book.pendingNotional === acceptedOrder.notional && perpsAccepted.book.markets.get(1)!.totals.pending === acceptedOrder.notional && perpsAccepted.book.markets.get(1)!.totals.orders === 1); checks++;
  // PerpsEngine after the open: the position has its ladder level, and the market's funding ends with its sweep cursor.
  const perpsOpen = decodeNativePerpsState(cell(f.perpsOpen.data));
  assert.equal(perpsOpen.book.positions.size, 1, 'the open position is held'); assert.equal(perpsOpen.book.pendings.size, 0);
  assert.deepEqual(perpsOpen.book.fees, [30, 30, 30, 20, 10]); assert(perpsOpen.book.fund > 0n, 'a quarter of the fee is in the fund');
  assert.equal(perpsOpen.book.markets.get(1)!.totals.long[1], perpsOpen.book.openNotional, 'the open interest is in the 2x lane');
  assert.equal(typeof perpsOpen.book.markets.get(1)?.funding.sweepFrom, 'bigint'); checks++;
  const marketCell = cell(f.perpsOpen.data).refs[3].refs[0].beginParse().loadDict(Dictionary.Keys.Uint(32), Dictionary.Values.Cell()).get(1)!;
  const replaceRef = (c: Cell, index: number, ref: Cell) => { const b = beginCell().storeBits(c.bits); c.refs.forEach((r, i) => b.storeRef(i === index ? ref : r)); return b.endCell(); };
  const funding = marketCell.refs[2], withoutSweep = replaceRef(marketCell, 2, beginCell().storeBits(funding.bits.substring(0, funding.bits.length - 256)).endCell());
  assert.equal(decodePerpsMarket(marketCell).funding.sweepFrom, perpsOpen.book.markets.get(1)!.funding.sweepFrom);
  rejects(() => decodePerpsMarket(withoutSweep), 'Perps funding without its sweep cursor'); checks++;
  // Operation evidence reads the same engine storage: the open engine binds, the same engine with that market does not.
  const openCell = cell(f.perpsOpen.data), openBook = openCell.refs[3], venue = openBook.refs[0].beginParse();
  const openMarkets = venue.loadDict(Dictionary.Keys.Uint(32), Dictionary.Values.Cell()); openMarkets.set(1, withoutSweep);
  const openWithoutSweep = replaceRef(openCell, 3, replaceRef(openBook, 0, beginCell().storeDict(openMarkets).storeSlice(venue).endCell()));
  const openBase = engineManifest(perpsOpen, perpsOpen.peers.launchPools.keys().map(a => a.toRawString()));
  const openManifest = { ...openBase, perpsMarkets: [{ ...runtimeManifestFixture().perpsMarkets[0]!, marketId: 1, pool: decodePerpsMarket(marketCell).pool.toRawString() }] };
  assert.equal(readCurrentPerpsEngine(openCell, openManifest).pools.size, 1);
  rejects(() => readCurrentPerpsEngine(openWithoutSweep, openManifest), 'operation evidence: Perps funding without its sweep cursor'); checks++;
  // The position stores its holder field (Cell<PxHolder>?); a position cell without the field is not engine storage.
  const positionKey = perpsPositionKey(Address.parse(f.perpsOpen.owner), 1), positionCell = perpsOpen.book.positions.get(positionKey)!;
  assert.notEqual(decodePerpsPosition(positionCell, positionKey).size, 0n); assert.equal(decodePerpsPosition(positionCell, positionKey).level, 1);
  assert(positionCell.bits.at(positionCell.bits.length - 1) && positionCell.refs.length === 2, 'the open position holds its holder');
  const withoutHolder = beginCell().storeBits(positionCell.bits.substring(0, positionCell.bits.length - 1)).storeRef(positionCell.refs[0]).endCell();
  rejects(() => decodePerpsPosition(withoutHolder, positionKey), 'Perps position without its holder field'); checks++;

  // The sale config ends with its settlement reserve; a config ending before it is not one the factory writes.
  const saleConfig = readLaunchChild(cell(f.saleChild)).config!;
  assert.equal(typeof readLaunchSaleConfig(saleConfig).reserve, 'bigint'); checks++;
  const withoutReserve = beginCell().storeBits(saleConfig.bits.substring(0, 16)); saleConfig.refs.forEach(r => withoutReserve.storeRef(r));
  const saleConfigWithoutReserve = withoutReserve.endCell();
  rejects(() => readLaunchSaleConfig(saleConfigWithoutReserve), 'sale config without its settlement reserve'); checks++;

  // Launchpad children of the first contract batch. Initial data is the factory's, per role (it fixes every child address).
  const L = f.launchpad, child = (b64: string) => decodeLaunchChild(cell(b64));
  const withBook = (data: Cell, book: Cell) => new Cell({ bits: data.bits, refs: [...data.refs.slice(0, -1), book] });
  assert.deepEqual(L.initial.map(i => i.role), [0, 1, 2]);
  for (const i of L.initial) {
    const id = { factory: Address.parse(i.factory), creator: Address.parse(i.creator), nonce: BigInt(i.nonce), kind: i.kind as NativeSaleKind, role: i.role as NativeLaunchRole };
    assert(launchInitialData(id, true).equals(cell(i.data)), `launch child ${i.role}: initial data`); checks++;
  }
  // K02: the master's TEP-89 answer names a nominee; the nominee's own first notification binds it as slot 1 and clears it.
  const nominated = decodeLaunchSale(child(L.saleNominated)), boundSale = decodeLaunchSale(child(L.saleBound));
  assert.deepEqual({ nominee: nominated.nominee?.toRawString() ?? null, wallet: nominated.slots.get(1)?.wallet?.toRawString() ?? null }, { nominee: L.nominee, wallet: null });
  assert.deepEqual({ nominee: boundSale.nominee, wallet: boundSale.slots.get(1)?.wallet?.toRawString() ?? null }, { nominee: null, wallet: L.nominee });
  assert.deepEqual([readLaunchSaleNominee(child(L.saleNominated).book), readLaunchSaleNominee(child(L.saleBound).book)], [L.nominee, null]); checks++;
  const boundBook = child(L.saleBound).book, bookBits = boundBook.bits.substring(0, boundBook.bits.length - 2);
  assert(!boundBook.bits.at(boundBook.bits.length - 2) && !boundBook.bits.at(boundBook.bits.length - 1), 'the bound book ends with an empty nominee (addr_none)');
  const nomineeBeside = beginCell().storeBits(bookBits).storeAddress(Address.parse(L.nominee)); boundBook.refs.forEach(r => nomineeBeside.storeRef(r));
  rejects(() => decodeLaunchSale(decodeLaunchChild(withBook(cell(L.saleBound), nomineeBeside.endCell()))), 'a nominee beside a bound project wallet');
  const noNominee = beginCell().storeBits(bookBits); boundBook.refs.forEach(r => noNominee.storeRef(r));
  rejects(() => decodeLaunchSale(decodeLaunchChild(withBook(cell(L.saleBound), noNominee.endCell()))), 'a sale book without its nominee field');
  rejects(() => readLaunchSaleNominee(noNominee.endCell()), 'a sale book without its nominee field'); checks++;
  // K03: 256-bit cumulative counters; the sweep state appears with the creator's first VVSY, which counts the silent transfer.
  const funded = decodeLaunchVesting(child(L.vesting.funded)), synced = decodeLaunchVesting(child(L.vesting.synced));
  assert.deepEqual({ deposited: funded.deposited, sweeps: funded.sweeps }, { deposited: BigInt(L.vesting.deposited), sweeps: null });
  assert(synced.deposited === BigInt(L.vesting.syncedDeposited) && synced.claimed === 0n && synced.returned === 0n && synced.sweeps, 'the synced vesting book'); checks++;
  const completedBook = child(L.vesting.synced).book;
  for (const malformed of [Cell.EMPTY, beginCell().storeUint(1, 256).storeDict(null).endCell(),
    beginCell().storeSlice(completedBook.refs[0].beginParse()).storeBit(true).endCell()]) {
    const book = new Cell({ bits: completedBook.bits, refs: [malformed] });
    rejects(() => decodeLaunchVesting(decodeLaunchChild(withBook(cell(L.vesting.synced), book))), 'invalid vesting sweep');
    checks++;
  }
  const coinsBook = beginCell().storeCoins(funded.deposited).storeCoins(0).storeCoins(0).storeUint(funded.start, 32).storeBit(funded.failed).endCell();
  rejects(() => decodeLaunchVesting(decodeLaunchChild(withBook(cell(L.vesting.funded), coinsBook))), 'a vesting book with coins counters');
  const overClaimed = beginCell().storeUint(1, 256).storeUint(2, 256).storeUint(0, 256).storeUint(0, 32).storeBit(false).storeMaybeRef(null).endCell();
  rejects(() => decodeLaunchVesting(decodeLaunchChild(withBook(cell(L.vesting.funded), overClaimed))), 'claimed beyond deposited'); checks++;
  // K13: a purchase books the exact cost of its tokens (SEVT kind 1: a = cost, b = tokens) and returns the rest in its own transfer.
  assert.deepEqual(L.purchases.map(p => p.rest !== null), [true, true, true, false]);
  for (const p of [...L.purchases, L.owedReturn.purchase]) {
    const a = decodeLaunchSale(child(p.before)), z = decodeLaunchSale(child(p.after)), payment = BigInt(p.payment), q = currentLaunchpadQuote(a, payment, p.now);
    const buyer = Address.parse(p.buyer), old = a.entries.get(buyer), next = z.entries.get(buyer);
    assert(q.tokens > 0n && q.exact > 0n && q.exact <= payment, p.name);
    assert.deepEqual(decodeLaunchSaleEvent(cell(p.event)), { queryId: BigInt(p.queryId), kind: 1, owner: p.buyer, a: q.exact, b: q.tokens }, p.name);
    assert.deepEqual({ raised: z.raised - a.raised, sold: z.sold - a.sold, paid: (next?.paid ?? 0n) - (old?.paid ?? 0n), tokens: (next?.tokens ?? 0n) - (old?.tokens ?? 0n) },
      { raised: q.exact, sold: q.tokens, paid: q.exact, tokens: q.tokens }, p.name);
    if (q.exact === payment) assert.equal(p.rest, null, p.name);
    else {
      assert(p.rest, p.name); const request = tokenTransfer(cell(p.rest));
      assert(isLaunchPurchaseReturn(request, BigInt(p.queryId), payment - q.exact, p.buyer), p.name);
      assert(!isLaunchPurchaseReturn(request, BigInt(p.queryId), payment - q.exact - 1n, p.buyer) && !isLaunchPurchaseReturn(request, BigInt(p.queryId) + 1n, payment - q.exact, p.buyer), p.name);
    }
    checks++;
  }
  rejects(() => decodeLaunchSaleEvent(beginCell().storeSlice(cell(L.purchases[0].event).beginParse()).storeBit(false).endCell()), 'a sale event with trailing bits');
  assert.deepEqual(L.purchases.map(p => [BigInt(p.payment) / 10n ** 9n, decodeLaunchSaleEvent(cell(p.event)).a / 10n ** 9n, decodeLaunchSaleEvent(cell(p.event)).b]),
    [[150n, 100n, 1n], [250n, 220n, 2n], [250n, 190n, 1n], [200n, 200n, 2n]], 'the coarse cases'); checks++;
  // A rest the sale's wallet refuses bounces to the sale, which credits it to the buyer's owed balance (reason 3).
  // The credit opens the sale's next debt account: OwedCredited names it, and OwedOpen carries the debt record to it.
  const o = L.owedReturn, owedAmount = BigInt(o.amount), atCredit = child(o.purchase.after), afterBounce = child(o.after), log = decodeLaunchOwedCredited(cell(o.log));
  assert.deepEqual({ ...log, queryId: undefined }, { id: atCredit.debtJournal!.nextId, slot: 0, owner: o.purchase.buyer, amount: owedAmount, queryId: undefined, reason: 3 });
  assert.equal(tokenTransfer(cell(o.purchase.rest!)).amount, owedAmount);
  const record = launchOwedOpenRecord(cell(o.open), log.id);
  verifyLaunchOwedCredit(atCredit, afterBounce, log, record); checks++;
  rejects(() => verifyLaunchOwedCredit(atCredit, afterBounce, { ...log, amount: owedAmount + 1n }, record), 'an owed credit of another amount');
  rejects(() => verifyLaunchOwedCredit(atCredit, afterBounce, { ...log, slot: 1 }, record), 'an owed credit on another slot');
  rejects(() => verifyLaunchOwedCredit(atCredit, afterBounce, { ...log, owner: L.nominee }, record), 'an owed credit to another owner');
  rejects(() => verifyLaunchOwedCredit(atCredit, afterBounce, { ...log, id: log.id + 1n }, record), 'an owed credit under another account');
  rejects(() => verifyLaunchOwedCredit(atCredit, afterBounce, log, beginCell().storeSlice(record.beginParse()).storeBit(false).endCell()), 'another debt record'); checks++;

  // The fixture also includes an unbound factory the wrapper can construct outside the release.
  for (const o of f.orderFactories) {
    if (o.relay === null) {
      rejects(() => readOrderFactory(cell(o.boc)), 'release factory without its relay'); checks++;
      continue;
    }
    const s = readOrderFactory(cell(o.boc));
    assert.deepEqual({ count: s.queueCount, seq: s.sequence, rows: s.root !== null, relay: s.relay.toRawString() },
      { count: o.rows.length, seq: o.seq, rows: o.rows.length > 0, relay: o.relay }, `order factory ${o.name}`); checks++;
  }
  const orderFactoryCell = (name: string) => cell(f.orderFactories.find(o => o.name === name)!.boc);
  const inserted = f.orderFactories.find(o => o.name === 'inserted')!.rows.at(-1)!, insertedOrder = Address.parse(inserted.order);
  // A manual order leaves the queue unchanged and its OrderInit carries key 0; an automated one inserts the row dueAt:seq.
  assert.equal(orderCreationKey(orderFactoryCell('queued'), orderFactoryCell('queued'), false, inserted.dueAt, insertedOrder), 0n); checks++;
  assert.equal(orderCreationKey(orderFactoryCell('queued'), orderFactoryCell('inserted'), true, inserted.dueAt, insertedOrder),
    (BigInt(inserted.dueAt) << 32n) | BigInt(inserted.seq)); checks++;
  rejects(() => orderCreationKey(orderFactoryCell('queued'), orderFactoryCell('inserted'), true, inserted.dueAt + 1, insertedOrder), 'a row under another due time');
  // Order code and salt alone (the factory before its due queue) is not a layout the contract writes.
  const preQueue = (c: Cell) => { const s = c.beginParse(); return beginCell().storeRef(s.loadRef()).storeUint(s.loadUintBig(64), 64).endCell(); };
  for (const name of ['deployed', 'drained']) {
    rejects(() => readOrderFactory(preQueue(orderFactoryCell(name))), `order factory ${name} without its due queue`);
    rejects(() => orderCreationKey(preQueue(orderFactoryCell(name)), preQueue(orderFactoryCell(name)), false, 0, insertedOrder), `no creation key without the due queue`);
    checks++;
  }
  // Pools execute SWP3 and BuybackExecutor's BBSW alike, so market history reads both.
  assert.deepEqual(f.swaps.map(x => x.buyback), [false, true, true]);
  for (const x of f.swaps) {
    const c = cell(x.boc), read = currentMarketSwap(c);
    assert(read, x.name);
    assert.equal(read.buyback, x.buyback, x.name);
    const w = read.swap;
    assert.deepEqual({ minOut: w.minOut.toString(), deadline: w.deadline, recipient: w.recipient.toRawString(), refundTo: w.refundTo.toRawString(), notifyOrigin: w.notifyOrigin,
      fwdGram: w.fwdGram.toString(), refundFwdGram: w.refundFwdGram.toString(), fwdPayload: w.fwdPayload && boc(w.fwdPayload) },
      { minOut: x.minOut, deadline: x.deadline, recipient: x.recipient, refundTo: x.refundTo, notifyOrigin: x.notifyOrigin, fwdGram: x.fwdGram, refundFwdGram: x.refundFwdGram, fwdPayload: x.fwdPayload }, x.name);
    assert.equal((x.buyback ? decodeSwap(c) : decodeBuybackSwap(c)), null, `${x.name}: read under the other tag`);
    assert.equal(currentMarketSwap(beginCell().storeSlice(c.beginParse()).storeBit(false).endCell()), null, `${x.name}: trailing bit`);
    checks++;
  }
  const buyback = cell(f.swaps[1].boc), inner = buyback.beginParse(); inner.skip(32);
  assert.equal(currentMarketSwap(beginCell().storeUint(0x42425357, 32).endCell()), null, 'a BBSW tag without an order');
  assert.equal(currentMarketSwap(beginCell().storeUint(0x42425357, 32).storeUint(0x42425357, 32).storeSlice(inner).endCell()), null, 'a BBSW inside a BBSW');
  assert.equal(currentMarketSwap(beginCell().storeUint(0x42425358, 32).storeSlice(inner).endCell()), null, 'another tag');
  checks += 3;
  checkCurrentReleaseLayoutCases();
  return checks;
}

async function main() {
  const mode = process.argv[2];
  if (mode === '--refresh') writeFileSync(fixturePath, gzipSync(JSON.stringify(await produce())));
  const fixture: Fixture = JSON.parse(gunzipSync(readFileSync(fixturePath)).toString());
  // The checkout may be a later commit than the one the fixture names (CI checks out the pinned TONSWAP_TOLK_REV):
  // what must agree is every cell it produces, not the commit's name.
  if (mode === '--verify') {
    const produced = await produce();
    assert.deepEqual({ ...produced, contractsCommit: fixture.contractsCommit }, fixture,
      `retained cells differ from the contracts checkout ${produced.contractsCommit}`);
  }
  console.log(`Contract layout checks passed (${check(fixture)}) for contracts ${fixture.contractsCommit}`);
}
main().catch(error => { console.error(error); process.exit(1); });

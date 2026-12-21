/* Produces the stage-1 Perps sandbox captures (src/scripts/fixtures/perps-stage1-sandbox.json.gz).
 *
 * Every transaction and account boundary is an original cell from the contracts checkout's own @ton/sandbox emulator,
 * running the contracts at the checkout's head. Market 1 trades on the checkout's scripted price pool, not on a DLMM
 * pool, and block identities are the sandbox's. These captures qualify the stage-1 layout, events and arithmetic only.
 * RECAPTURE (I4): when the stage-1 contracts freeze, replace them with captures from the pinned native executor
 * against a real pool, with the source closure and producer receipt the other native fixtures carry.
 *
 * Run from the indexer checkout, reading (never writing) a contracts checkout that has its build and node_modules:
 *   TONSWAP_TOLK_DIR=/path/to/tonswap_tolk tsx src/scripts/stage1/perps-stage1-producer.ts [output.json.gz]
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Cell, loadTransaction } from '@ton/core';
import { packStage1Cells } from './perpsStage1Pack';

const TOLK = resolve(process.env.TONSWAP_TOLK_DIR ?? join(__dirname, '../../../../tonswap_tolk'));
// The contracts checkout's own modules: its wrappers must receive cells and addresses of its own @ton/core.
const tolk = (path: string) => require(join(TOLK, path));
const core = tolk('node_modules/@ton/core'), N = 1_000_000_000n;
const { OP } = tolk('wrappers/generated/opcodes');
const { perpsTradeBody, perpsFundDepositBody, PERPS_STAGE1_FEES, PERPS_LISTED_FIRST } = tolk('wrappers/PerpsEngine');
const { t3WalletTransferBody } = tolk('wrappers/T3Wallet');
const { compile } = tolk('tests/helpers/compile');

type Row = { account: string; transactionBoc: string; beforeShardAccountBoc: string; afterShardAccountBoc: string };
type Step = { label: string; from: number; to: number; request?: Record<string, unknown>; note?: string };
type World = any;
type Trade = { kind: 'open' | 'increase' | 'addMargin' | 'removeMargin' | 'close' | 'funding'; queryId: bigint; marketId: number; deadline: number;
  gen?: bigint; size?: bigint; limit?: bigint; leverage?: number; amount?: bigint };

async function world() {
  const { Executor } = tolk('node_modules/@ton/sandbox/dist/executor/Executor');
  const { createPerpsWorld } = tolk('tests/fixtures/perpsFresh');
  const { deployActivityVault } = tolk('tests/fixtures/platformActivity');
  const executor = await Executor.create(), rows: Row[] = [];
  const proxy = new Proxy(executor, { get(target: any, property) {
    if (property === 'runTransaction') return async (args: any) => {
      const result = await target.runTransaction(args);
      if (result.result.success) {
        const tx = loadTransaction(Cell.fromBase64(result.result.transaction).beginParse());
        rows.push({ account: `0:${tx.address.toString(16).padStart(64, '0')}`, transactionBoc: result.result.transaction,
          beforeShardAccountBoc: args.shardAccount, afterShardAccountBoc: result.result.shardAccount });
      }
      return result;
    };
    const value = target[property]; return typeof value === 'function' ? value.bind(target) : value;
  } });
  const w: World = await createPerpsWorld('default', true, false, proxy, { gasVaultFor: async (chain: unknown) => (await deployActivityVault(chain)).address });
  return { w, rows, setup: rows.length };
}
const raw = (a: { toRawString(): string }) => a.toRawString();
const hashOf = async (name: string) => (await compile(name)).hash().toString('hex');
/** What the sandbox's own getters answer at the end of the run, for the T3 root and the wallets an evidence collector
 * identifies: the collector reads wallets through getters, which no retained cell can stand in for. */
async function gettersOf(w: World) {
  const item = (v: any): unknown => v.type === 'int' ? ['num', v.value.toString()] : v.type === 'null' ? ['null'] : v.type === 'tuple' ? ['tuple', v.items.map(item)] : [v.type, v.cell.toBoc().toString('base64')];
  const out: unknown[] = [], call = async (address: any, method: string, args: any[] = []) => {
    const r = await w.chain.runGetMethod(address, method, args);
    out.push({ address: raw(address), method, args: args.map(a => ({ type: a.type, cell: a.cell.toBoc().toString('base64') })), exitCode: r.exitCode, stack: r.stack.map(item) });
    return r;
  };
  await call(w.hub.address, 'get_jetton_data');
  for (const holder of [w.owner.address, w.other.address, w.perps.address, w.risk.address]) {
    const r = await call(w.hub.address, 'get_wallet_address', [{ type: 'slice', cell: tolk('node_modules/@ton/core').beginCell().storeAddress(holder).endCell() }]);
    const wallet = r.stackReader.readAddress();
    if ((await w.chain.getContract(wallet)).accountState?.type === 'active') await call(wallet, 'get_wallet_data');
  }
  return out;
}
async function bindingOf(w: World) {
  const code = async (a: unknown) => { const s = (await w.chain.getContract(a)).accountState; if (s?.type !== 'active' || !s.state.code) throw Error('active account required'); return s.state.code.hash().toString('hex'); };
  return { engine: raw(w.perps.address), engineHash: await code(w.perps.address), governance: raw(w.issuer.address), feeSink: raw(w.feeSink.address),
    activityRelay: raw(w.feeSink.address), treasury: raw(w.treasury.address), riskVault: raw(w.risk.address), riskVaultHash: await code(w.risk.address),
    t3Root: raw(w.hub.address), t3MasterHash: await code(w.hub.address), t3WalletHash: w.walletCode.hash().toString('hex'),
    walletRecordHash: await hashOf('T3WalletRecord'), debtAccountHash: await hashOf('JettonOwedAccount'), proofCodeHash: await hashOf('T3RecoveryProof'),
    // Market 1's pool is the scripted price pool of tests/fixtures/perpsFresh.ts: the pin is that pool's code.
    poolHash: await code(w.pool.address), pool: raw(w.pool.address), launchPools: [] as string[] };
}
function scenario(f: Awaited<ReturnType<typeof world>>) {
  const { w, rows } = f, steps: Step[] = [], owner = raw(w.owner.address), engine = raw(w.perps.address);
  const step = async <T>(label: string, run: () => Promise<T>, note?: string) => { const from = rows.length, result = await run(); steps.push({ label, from, to: rows.length, ...(note ? { note } : {}) }); return result; };
  /** The owner's own wallet transaction that dispatched `body` to `to`: its message is the request. */
  const dispatched = (from: number, to: string, body: any, value: bigint) => {
    const boc = body.toBoc().toString('base64'), want = Cell.fromBase64(boc);
    for (const row of rows.slice(from)) {
      if (row.account !== owner) continue;
      const cell = Cell.fromBase64(row.transactionBoc), tx = loadTransaction(cell.beginParse());
      if (tx.outMessages.values().some(m => m.info.type === 'internal' && m.info.dest.toRawString() === to && m.info.value.coins === value && m.body.equals(want)))
        return { lt: tx.lt.toString(), hash: cell.hash().toString('hex'), valueNano: value.toString(), bodyBoc: boc, bodyHash: want.hash().toString('hex') };
    }
    throw Error('Missing original owner wallet dispatch');
  };
  /** A T3 transfer from the owner's wallet whose query id is the command's, as the web app sends it. */
  const transfer = async (queryId: bigint, amount: bigint, payload: any, forwardValue: bigint) => {
    const wallet = w.wallet(), forwardPayload = core.beginCell().storeBit(true).storeRef(payload).endCell();
    const details = { queryId, response: w.owner.address, forwardValue, forwardPayload, customPayload: null };
    const value: bigint = await wallet.getOutgoingValue({ id: await wallet.getNextId(), originLt: (1n << 64n) - 1n, attempt: 0n, sentAt: 0n, owner: w.owner.address,
      recipient: w.perps.address, burn: false, amount, details });
    const body = t3WalletTransferBody({ queryId, amount, destination: w.perps.address, response: w.owner.address, forwardValue, forwardPayload });
    await w.owner.send({ to: wallet.address, value, body });
    return { to: raw(wallet.address), value, body };
  };
  /** An owner request: T3 with the command as its payload when it deposits, else the command itself. */
  const trade = async (label: string, t: Trade, deposit: bigint, note?: string) => {
    const from = rows.length, command = perpsTradeBody(t), op = command.beginParse().preloadUint(32);
    const sent = deposit > 0n ? await transfer(t.queryId, deposit, command, await w.perps.getMinForward(op))
      : await (async () => { const value: bigint = (await w.perps.getMinValue(op)) + (await w.risk.getSettlementSurcharge(w.owner.address));
        await w.owner.send({ to: w.perps.address, value, body: command }); return { to: engine, value, body: command }; })();
    const d = dispatched(from, sent.to, sent.body, sent.value);
    steps.push({ label, from, to: rows.length, ...(note ? { note } : {}), request: { network: 'localnet', releaseId: 'perps-stage1-sandbox', manifestHash: 'ab'.repeat(32), owner, engine,
      riskVault: raw(w.risk.address), kind: t.kind, marketId: t.marketId, queryId: t.queryId.toString(), gen: t.gen?.toString() ?? null, depositRaw: deposit.toString(),
      sourceWallet: deposit > 0n ? sent.to : null, bodyBoc: d.bodyBoc, bodyHash: d.bodyHash, valueNano: d.valueNano, createdAt: w.chain.now * 1000,
      dispatch: { lt: d.lt, hash: d.hash, valueNano: d.valueNano } } });
  };
  const pending = async (marketId = 1) => { const p = await w.perps.getPendingOpen(w.owner.address, marketId); if (!p) throw Error('no pending order'); return p; };
  const toFill = async (extra = 0, marketId = 1) => { const p = await pending(marketId); if (p.fillAt === 0) throw Error('order was not accepted'); if (w.chain.now < p.fillAt + extra) w.chain.now = p.fillAt + extra; return p; };
  const fill = (label: string, note?: string, marketId = 1) => step(label, async () => { await toFill(0, marketId); await w.perps.sendFill(w.other.getSender(), await w.perps.getMinValue(OP.PX_FILL), w.owner.address, marketId); }, note);
  const price = (label: string, value: bigint) => step(label, () => w.pool.sendPrice(w.issuer.getSender(), N, value));
  const fund = (amount: bigint) => step('fund-deposit', async () => { await transfer(90n, amount, perpsFundDepositBody(90n), await w.perps.getMinForward(OP.PX_FUND_DEPOSIT)); }, 'PXFD from the owner: PXEV kind 12');
  const liquidate = (label: string, note?: string, by: any = w.other) => step(label, async () => { await w.perps.sendLiquidate(by.getSender(),
    (await w.perps.getMinValue(OP.PERPS_LIQUIDATE)) + (await w.risk.getSettlementSurcharge(by.address)), w.owner.address, 1); }, note);
  const activity = (label: string, note?: string) => step(label, async () => { await w.perps.sendActivity(w.other.getSender(),
    (await w.perps.getActivityBudget()) + (await w.risk.getSettlementSurcharge(w.other.address)), 1); }, note);
  const gen = async () => (await w.perps.getPosition(w.owner.address, 1)).gen as bigint;
  const open = (queryId: bigint, size: bigint, leverage: number, limit: bigint, deposit: bigint, label = 'open', note?: string, marketId = 1) =>
    trade(label, { kind: 'open', queryId, marketId, deadline: w.chain.now + 600, size, limit, leverage }, deposit, note);
  return { w, steps, step, trade, pending, toFill, fill, price, fund, liquidate, activity, gen, open };
}
/** tests/fixtures/perpsListing.ts: the release's pool factory, governance's listing terms, and one jetton's public pool
 * as the factory derives it, answering as the scripted price pool. */
async function openListing(s: ReturnType<typeof scenario>, name: string) {
  const { w } = s, { DlmmPoolFactory } = tolk('wrappers/DlmmPoolFactory'), { publicPoolId } = tolk('tests/fixtures/spotPool'), { t3JettonWalletProfile } = tolk('wrappers/jettonWalletBudget');
  const { installPricePool, perpsTestParams } = tolk('tests/fixtures/perpsFresh');
  const factory = w.chain.openContract(DlmmPoolFactory.createFromIdentity({ t3Wallet: t3JettonWalletProfile(w.walletCode), governance: w.issuer.address,
    feeSink: w.feeSink.address, treasury: w.treasury.address, t3Master: w.hub.address, blockedX: null, poolCode: await compile('DlmmPool') }, await compile('DlmmPoolFactory')));
  const publicPool = async (name: string) => { const xMaster = (await w.chain.treasury('perps-x-' + name)).address;
    return { xMaster, pool: await installPricePool(w.chain, await factory.getPoolAddress(publicPoolId(xMaster, 9)), w.issuer.address) }; };
  await s.step('configure-listing', async () => { await factory.sendDeploy(w.issuer.getSender(), 1_000_000_000n);
    await w.perps.sendConfig(w.issuer.getSender(), await w.perps.getMinValue(OP.PX_CONFIG), PERPS_STAGE1_FEES, 0n, { factory: factory.address, oiCap: 15n * N / 2n, params: perpsTestParams({ ceiling: 4, oiCap: 10n * N }) }); },
    'PXCF: governance opens listing with the factory, 7.5 T3 for all listed markets together and the parameters each takes');
  return { ...await publicPool(name), publicPool };
}
const CASES: Record<string, (s: ReturnType<typeof scenario>) => Promise<string>> = {
  async lifecycle(s) {
    const { w } = s;
    await s.fund(3n * N);
    await s.open(100n, 5n * N, 20000, 2n * N, 6n * N); await s.fill('open-fill', 'PXFI from a third party completes the accepted open');
    await s.trade('increase', { kind: 'increase', queryId: 101n, marketId: 1, gen: await s.gen(), deadline: w.chain.now + 600, size: N, limit: 2n * N }, N);
    await s.fill('increase-fill');
    await s.trade('addMargin', { kind: 'addMargin', queryId: 102n, marketId: 1, gen: await s.gen(), deadline: w.chain.now + 600 }, N);
    await s.trade('removeMargin', { kind: 'removeMargin', queryId: 103n, marketId: 1, gen: await s.gen(), deadline: w.chain.now + 600, amount: N / 2n }, 0n);
    await s.price('price-up', 105n * N / 100n);
    await s.trade('close-partial', { kind: 'close', queryId: 104n, marketId: 1, gen: await s.gen(), deadline: w.chain.now + 600, size: 2n * N, limit: 1n }, 0n);
    await s.trade('funding', { kind: 'funding', queryId: 105n, marketId: 1, gen: await s.gen(), deadline: w.chain.now + 600 }, 0n);
    await s.trade('close', { kind: 'close', queryId: 106n, marketId: 1, gen: await s.gen(), deadline: w.chain.now + 600, size: 0n, limit: 1n }, 0n);
    return 'A 2x long: fund deposit, open and increase each completed by a third party\'s PXFI, margin added and removed, a partial close in profit, a funding claim and the full close.';
  },
  async void(s) {
    await s.open(200n, 5n * N, 20000, 2n * N, 6n * N);
    await s.price('uncovered', 0n);
    await s.fill('fill-uncovered', 'the short window ending at fillAt is uncovered: the order is retried 300 s later');
    await s.fill('fill-void', 'the retried window is uncovered too: VOID, the deposit returns less the fee at 2x, which the fund keeps');
    return 'An accepted 2x open whose fill window is uncovered twice: retried once, then voided (reason 12) with the deposit refunded less the 30 bps fee.';
  },
  async commitment(s) {
    const { w } = s;
    await s.fund(N);
    await s.open(300n, 5n * N, 50000, 2n * N, 2n * N);
    await s.price('unpriced', 0n);
    await s.activity('activity-unpriced', 'an unpriced refresh reply while the market holds an accepted order: the first starts the sighting and is no failure yet');
    w.chain.now += 31;
    await s.activity('activity-still-unpriced', 'unpriced again more than 30 s later: PXEV 13 reason 1, the gate closes for an hour');
    await s.price('priced', N);
    await s.fill('fill-gate-closed', 'the gate is closed, but the order was accepted before: it fills at 5x');
    await s.trade('increase', { kind: 'increase', queryId: 301n, marketId: 1, gen: await s.gen(), deadline: w.chain.now + 600, size: N, limit: 2n * N }, N,
      'the gate is still closed: LEVEL (reason 11) on the acceptance reply, refunded in full');
    return 'A 5x open accepted before the market\'s liveness gate closed fills at its level; the increase asked for afterwards is refused at its acceptance: LEVEL, the whole deposit returned.';
  },
  async limit(s) {
    await s.open(400n, 5n * N, 20000, 1005n * N / 1000n, 6n * N);
    await s.price('price-above-limit', 102n * N / 100n);
    await s.fill('fill-limit', 'the fill price is above the long\'s limit: LIMIT (reason 3), refunded in full');
    return 'An accepted 2x long whose fill price exceeds its limit: refused at the fill with the whole deposit returned.';
  },
  async capacityAtAccept(s) {
    await s.open(900n, 5n * N, 50000, 2n * N, 2n * N, 'open', 'no insurance fund: CAPACITY (reason 10) on the acceptance reply, refunded in full inside the owner\'s own graph');
    return 'A 5x open with an empty insurance fund: refused on its acceptance reply, the whole deposit returned.';
  },
  async activityFill(s) {
    await s.open(500n, 5n * N, 20000, 2n * N, 6n * N);
    await s.step('activity-fill', async () => { await s.toFill(); await s.w.perps.sendActivity(s.w.other.getSender(), await s.w.perps.getActivityBudget(), 1); },
      'the activity sweep (PXAC) finds the due fill and completes it');
    return 'An accepted 2x open completed by the activity sweep instead of a PXFI.';
  },
  async expireFill(s) {
    await s.open(600n, 5n * N, 20000, 2n * N, 6n * N);
    await s.step('expire-fill', async () => { await s.toFill(601); await s.w.perps.sendExpire(s.w.other.getSender(), await s.w.perps.getMinValue(OP.PERPS_EXPIRE_OPEN), s.w.owner.address, 1); },
      'PEXO more than 600 s after the fill second completes the order; the completion left after the 600 s grace: PXEV 13 reason 3');
    return 'An accepted 2x open nobody completed until PEXO did, 601 s after its fill second: it fills at the original second and the late completion is a liveness failure.';
  },
  async ownerNext(s) {
    await s.open(700n, 5n * N, 20000, 2n * N, 6n * N);
    const p = await s.toFill();
    await s.trade('close-superseded', { kind: 'close', queryId: 701n, marketId: 1, gen: p.nonce, deadline: s.w.chain.now + 600, size: 0n, limit: 1n }, 0n,
      'the owner\'s next message for the key completes the due fill; the close itself is not carried out');
    return 'An accepted 2x open completed by its owner\'s next message for the same key, which is dropped.';
  },
  async liquidation(s) {
    const { w } = s;
    await s.fund(3n * N);
    await s.open(800n, 10n * N, 100000, 101n * N / 100n, 101n * N / 100n); await s.fill('open-fill');
    await s.trade('increase', { kind: 'increase', queryId: 801n, marketId: 1, gen: await s.gen(), deadline: w.chain.now + 600, size: N, limit: 2n * N }, N,
      'accepted and still waiting when the liquidation below overtakes it');
    await s.price('price-down', 94n * N / 100n);
    await s.liquidate('liquidate-partial', 'PLIQ from a third party: the 10x long steps down to 5x, the liquidator is paid, and the pending increase ends LIQUIDATABLE (reason 5) with its deposit returned');
    // A liquidation is refused on evidence no newer than the last one this position was judged on.
    w.chain.now += 10;
    await s.price('price-gap', 70n * N / 100n);
    await s.liquidate('liquidate-full', 'the rest is closed in full below zero equity: the fund pays the shortfall and the reward');
    return 'A 10x long liquidated in two steps by a third party, the first overtaking an accepted increase.';
  },
  async selfLiquidation(s) {
    const { w } = s;
    await s.fund(3n * N);
    await s.open(810n, 10n * N, 100000, 101n * N / 100n, 101n * N / 100n); await s.fill('open-fill');
    await s.trade('increase', { kind: 'increase', queryId: 811n, marketId: 1, gen: await s.gen(), deadline: w.chain.now + 600, size: N, limit: 2n * N }, N,
      'accepted and still waiting when the owner liquidates their own position');
    await s.price('price-down', 94n * N / 100n);
    await s.liquidate('liquidate-self', 'PLIQ from the owner: the engine sends the overtaken deposit and the keeper reward to the same wallet, as two transfers under one query id', w.owner);
    return 'A 10x long liquidated in part by its own owner, overtaking an accepted increase: two transfers to one wallet under one query id.';
  },
  async capacityAtFill(s) {
    const { pool, xMaster } = await openListing(s, 'a'), { w } = s, first = PERPS_LISTED_FIRST as number;
    await s.step('list-a', async () => { await w.perps.sendList(w.other.getSender(), await w.perps.getMinValue(OP.PX_LIST), pool.address, xMaster, 9, 5n); }, 'market 1000');
    await s.open(1100n, 2n * N, 10000, 20n * N, 14n * N, 'open', 'a 1x long of 2 T3 on the listed market, with a deposit for far more', first);
    await s.step('price-a-pumped', () => pool.sendPrice(w.issuer.getSender(), N, 6n * N));
    await s.fill('fill-capacity', 'at six times the price the order is 12 T3: the 10 T3 it adds to what was reserved do not fit the listed markets\' 7.5 T3: CAPACITY (reason 10), refunded in full', first);
    return 'An accepted open on a listed market whose price was pumped before its fill: the excess over its reservation does not fit the listed markets\' cap, CAPACITY at the fill, the whole deposit returned.';
  },
  async windDown(s) {
    const { w } = s, { evidenceToCell } = tolk('wrappers/utils/oracleEvidence');
    // What a pool without liquidity answers: a well-formed current reply that no window covers.
    const dead = () => w.pool.sendEvidence(w.issuer.getSender(), N, evidenceToCell({ servedAt: BigInt(w.chain.now), at: BigInt(w.chain.now), flags: 0, spot: 0n, short: 0n, medium: 0n, long: 0n, depthDown: 0n, depthUp: 0n }));
    await s.open(1400n, 5n * N, 20000, 2n * N, 6n * N); await s.fill('open-fill');
    await s.price('price-up', 11n * N / 10n);
    w.chain.now += 60;
    await s.activity('activity-priced', 'the last priced reply: the sample the position is later settled at');
    await s.step('dead', dead);
    await s.activity('activity-unpriced', 'the pool answers without a price: the sighting starts');
    w.chain.now += 7 * 86400;
    await s.step('still-dead', dead);
    await s.liquidate('wind-down', 'PLIQ from a third party after seven days without a price: the position closes in full at the last sample, for its owner (PXEV 5 under the sender\'s query id)');
    return 'A 2x long in a market whose pool stopped pricing: after seven days anyone settles it at the last priced sample, and the owner is paid.';
  },
  async voidReach(s) {
    await s.open(1200n, 5n * N, 20000, 2n * N, 6n * N);
    await s.step('fill-out-of-reach', async () => { await s.toFill(16001); await s.w.perps.sendFill(s.w.other.getSender(), await s.w.perps.getMinValue(OP.PX_FILL), s.w.owner.address, 1); },
      'nobody completed the order within the pool ring\'s reach: VOID without a query, the fee kept, a liveness failure (PXEV 13 reason 3)');
    return 'An accepted 2x open nobody completed for 16,000 s after its fill second: voided without an oracle query, refunded less the fee.';
  },
  async listing(s) {
    const { w } = s, lister = await w.chain.treasury('perps-lister'), reclaimer = await w.chain.treasury('perps-reclaimer');
    const a = await openListing(s, 'a'), b = await a.publicPool('b'), first = PERPS_LISTED_FIRST as number;
    await s.step('list-a', async () => { await w.perps.sendList(lister.getSender(), await w.perps.getMinValue(OP.PX_LIST), a.pool.address, a.xMaster, 9, 5n); },
      'PXLS: the pool answers a plain query, the factory confirms it, and market 1000 is listed: PXEV 14');
    await s.step('list-b', async () => { await w.perps.sendList(lister.getSender(), await w.perps.getMinValue(OP.PX_LIST), b.pool.address, b.xMaster, 9, 6n); }, 'market 1001');
    await s.open(1300n, 2n * N, 10000, 2n * N, 3n * N, 'open-listed', 'a 1x long on the listed market 1000, which no release manifest names', first);
    await s.fill('open-listed-fill', undefined, first);
    await s.open(1301n, 2n * N, 10000, 1005n * N / 1000n, 3n * N, 'open-reclaimed', 'a 1x long on market 1001, which is reclaimed after this order ends', first + 1);
    await s.step('price-b-above-limit', () => b.pool.sendPrice(w.issuer.getSender(), N, 102n * N / 100n));
    await s.fill('open-reclaimed-fill', 'LIMIT (reason 3) on market 1001: refunded in full, and the market holds nothing', first + 1);
    await s.step('reclaim-b', async () => { w.chain.now += 7 * 86400; await w.perps.sendReclaim(reclaimer.getSender(), await w.perps.getMinValue(OP.PX_RECLAIM), first + 1, 3n); },
      'PXRC: market 1001 had no exposure and no order for seven days: PXEV 15');
    return 'Permissionless listing: two markets listed on public pools, a 1x position opened on the first, an order refused on the second, and the idle second reclaimed.';
  },
  async sweep(s) {
    await s.fund(3n * N);
    const { w } = s;
    await s.open(1000n, 10n * N, 100000, 101n * N / 100n, 101n * N / 100n); await s.fill('open-fill');
    await s.trade('increase', { kind: 'increase', queryId: 1001n, marketId: 1, gen: await s.gen(), deadline: w.chain.now + 600, size: N, limit: 2n * N }, N,
      'accepted and still waiting when the sweep below overtakes it: its deposit joins the owner debt the sweep opens');
    await s.price('price-down', 94n * N / 100n);
    await s.activity('sweep', 'PXAC: the refresh reply sights the position and the sweep liquidates it; the reward stays in the fund');
    return 'A 10x long stepped down by the activity sweep, which overtakes an accepted increase.';
  },
};
async function main() {
  const out = resolve(process.argv[2] ?? join(__dirname, '../fixtures/perps-stage1-sandbox.json.gz')), cells: string[] = [], index = new Map<string, number>();
  const ref = (boc: string) => { let i = index.get(boc); if (i === undefined) { i = cells.length; cells.push(boc); index.set(boc, i); } return i; };
  const cases = [];
  for (const [name, run] of Object.entries(CASES)) {
    if (process.env.PERPS_STAGE1_CASE && process.env.PERPS_STAGE1_CASE !== name) continue;
    const f = await world(), s = scenario(f), description = await run(s);
    cases.push({ name, description, owner: raw(f.w.owner.address), other: raw(f.w.other.address), binding: await bindingOf(f.w), setup: f.setup, steps: s.steps,
      now: f.w.chain.now, getters: await gettersOf(f.w),
      transactions: f.rows.map(row => ({ account: row.account, tx: ref(row.transactionBoc), before: ref(row.beforeShardAccountBoc), after: ref(row.afterShardAccountBoc) })) });
    console.log(`${name}: ${f.rows.length - f.setup} transactions after ${f.setup} of setup`);
  }
  const commit = execFileSync('git', ['-C', TOLK, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const fixture = { schema: 'tonswap-perps-stage1-sandbox-v1',
    qualification: 'Original transactions and account boundaries from the contracts checkout\'s @ton/sandbox emulator at the named commit. Market 1 uses the checkout\'s scripted price pool; block identities, the release id and the manifest hash are sandbox mocks. Not a native-executor capture and not a deployment: recapture when the stage-1 contracts freeze (I4).',
    contractsCommit: commit, cases, cells: packStage1Cells(cells) };
  const bytes = gzipSync(Buffer.from(JSON.stringify(fixture)), { level: 9 });
  writeFileSync(out, bytes);
  console.log(`${out}: ${cases.length} cases, ${cells.length} cells, ${bytes.length} bytes, contracts ${commit}`);
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });

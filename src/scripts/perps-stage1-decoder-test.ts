import assert from 'node:assert/strict';
import { Address, beginCell, Cell } from '@ton/core';
import { activeOrderAccount, verifyOrderTransaction } from '../orders/evidence';
import { decodeOracleEvidence, decodeOracleQuery, decodeOracleResult, decodePerpsEcho, decodePerpsEvent, decodePerpsFill, decodePerpsHolder, decodePerpsPosition, decodePerpsTrade,
  oracleVerdict, perpsEngineBound, perpsLevelOf, perpsMarketId, perpsPendingDue, perpsPendingOrders, perpsPositionKey, readPerpsEngineState, readPerpsEvents,
  PERPS_FILL, PERPS_MARKETS, PERPS_OP, PERPS_REASON } from '../ledger/perpsEngine';
import { perpsStage1Fixture } from './support/perpsStage1Fixture';

/* Every engine boundary, event, echo and evidence cell of the stage-1 sandbox captures goes through the one decoder.
 * The captures are sandbox originals on a scripted pool (see support/perpsStage1Fixture.ts): RECAPTURE (I4). */
const op = (body: Cell | undefined) => body && !body.isExotic && body.bits.length >= 32 ? body.beginParse().preloadUint(32) : -1;
const seen = { kinds: new Set<number>(), reasons: new Set<number>(), fails: new Set<number>(), echoes: new Set<string>(), levels: new Set<number>(), markets: new Set<number>() };
let states = 0, events = 0, evidences = 0, historical = 0, depthReplies = 0, unbuildable = 0, pendings = 0, positions = 0;
const fixture = perpsStage1Fixture();
assert.match(fixture.contractsCommit, /^[0-9a-f]{40}$/);
for (const c of fixture.cases) {
  const engine = c.binding.perps.engine, raw = engine.toRawString();
  for (const row of c.rows) {
    const t = verifyOrderTransaction(row);
    // An oracle query the engine sent names its echo; only an admission asks for the pool's depths.
    if (row.account === raw) for (const m of t.tx.outMessages.values()) {
      if (m.info.type !== 'internal' || ![PERPS_OP.oracleQuery, PERPS_OP.oracleDepthQuery].includes(op(m.body) as never)) continue;
      const q = decodeOracleQuery(m.body), echo = decodePerpsEcho(q.echo);
      assert.equal(q.depth, echo.kind === 'pending', `${c.name}: only an admission sends a depth query`);
      assert.equal(q.at !== 0n, echo.kind === 'fill', `${c.name}: only a completion asks for a past second`);
    }
    if (row.account !== raw) continue;
    for (const shard of [t.before, t.after]) {
      if (shard.account?.storage.state.type !== 'active') continue;
      const state = readPerpsEngineState(activeOrderAccount(shard, c.binding.perps.engineHash).data); states++;
      assert(perpsEngineBound(state, c.binding.perps), `${c.name}: engine identity`);
      assert.deepEqual(state.book.fees, [30, 30, 30, 20, 10]);
      for (const id of state.book.markets.keys()) seen.markets.add(id);
      for (const [key, p] of perpsPendingOrders(state)) { pendings++; assert.equal(perpsPositionKey(p.owner, p.marketId), key); seen.levels.add(p.terms.level); assert(['nothing', 'expire', 'fill', 'void'].includes(perpsPendingDue(p, t.tx.now))); }
      for (const [key, cell] of state.book.positions) {
        const position = decodePerpsPosition(cell, key), holder = decodePerpsHolder(cell); positions++;
        assert(holder && perpsPositionKey(holder.owner, holder.marketId) === key && position.size !== 0n && position.level < 5);
        assert.throws(() => decodePerpsPosition(cell, key ^ 1n), /holder differs/);
      }
    }
    if (!t.succeeded) continue;
    const logged = readPerpsEvents(t.tx.outMessages.values(), engine);
    assert.deepEqual(logged.undecoded, [], `${c.name}: every engine event decodes`);
    for (const e of logged.events) { events++; seen.kinds.add(e.kind); if (e.type === 'controller') seen.fails.add(e.reason); else seen.reasons.add(e.reason); }
    if (op(t.tx.inMessage?.body) !== PERPS_OP.oracleResult) continue;
    const result = decodeOracleResult(t.tx.inMessage!.body), echo = decodePerpsEcho(result.echo); seen.echoes.add(echo.kind);
    let evidence;
    try { evidence = decodeOracleEvidence(result.evidence); } catch { unbuildable++; continue; }
    evidences++;
    if (evidence.historical) { historical++; assert.equal(echo.kind, 'fill'); assert.equal(evidence.spot, 0n); assert.equal(evidence.depthDown | evidence.depthUp, 0n); }
    else if (echo.kind === 'pending') { depthReplies++; assert(evidence.depthDown > 0n && evidence.depthUp > 0n, 'an admission reply carries both depths'); }
    else assert.equal(evidence.depthDown | evidence.depthUp, 0n, 'a plain reply carries no depth');
  }
}
for (const kind of [1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 15]) assert(seen.kinds.has(kind), `event kind ${kind} captured`);
for (const reason of [PERPS_REASON.limit, PERPS_REASON.liquidatable, PERPS_REASON.capacity, PERPS_REASON.level, PERPS_REASON.void]) assert(seen.reasons.has(reason), `refusal reason ${reason} captured`);
for (const fail of [1, 3]) assert(seen.fails.has(fail), `controller reason ${fail} captured`);
for (const echo of ['pending', 'fill', 'exit', 'funding', 'remove', 'liquidate', 'refresh', 'sweep', 'list']) assert(seen.echoes.has(echo), `echo ${echo} captured`);
for (const level of [0, 1, 3, 4]) assert(seen.levels.has(level), `pending order at level ${level} captured`);
assert(seen.markets.has(1) && seen.markets.has(PERPS_MARKETS.listedFirst) && seen.markets.has(PERPS_MARKETS.listedFirst + 1), 'registered and listed markets captured');
assert(historical >= 10 && depthReplies >= 10 && unbuildable >= 1);

// Events: the layouts of every kind, and what the engine cannot have written.
const owner = Address.parse('0:' + '11'.repeat(32));
const event = (kind: number, reason: number, marketId: number, queryId: bigint, detail: Cell) => beginCell().storeUint(PERPS_OP.event, 32).storeUint(kind, 8).storeUint(reason, 16).storeAddress(owner).storeUint(marketId, 32).storeUint(queryId, 64).storeRef(detail).endCell();
const trade = (fee = 0n) => beginCell().storeInt(-5n, 128).storeCoins(7n).storeInt(-3n, 128).storeCoins(fee).storeCoins(2n).storeCoins(1n);
const liquidation = decodePerpsEvent(event(6, 0, 1, 9n, trade(11n).storeCoins(4n).storeCoins(3n).storeUint(74, 16).endCell()));
assert.deepEqual({ ...liquidation, owner: null }, { kind: 6, reason: 0, owner: null, marketId: 1, queryId: 9n, type: 'liquidation', size: -5n, fill: 7n, marginDelta: -3n, penalty: 11n, lpPayout: 2n, unpaidLoss: 1n, reward: 4n, fundPaid: 3n, overshootBps: 74 });
const controller = decodePerpsEvent(event(13, 3, 7, 0n, beginCell().storeUint(4, 8).storeUint(2, 8).storeUint(1800000000, 32).storeUint(5n, 64).storeUint(6n, 64).endCell()));
assert.deepEqual({ ...controller, owner: null }, { kind: 13, reason: 3, owner: null, marketId: 7, queryId: 0n, type: 'controller', allowed: 4, allowedBy: 2, failedAt: 1800000000, varianceDay: 5n, varianceWeek: 6n });
const deposit = decodePerpsEvent(event(12, 0, 0, 3n, beginCell().storeInt(0n, 128).storeCoins(0n).storeInt(0n, 128).storeCoins(8n).storeCoins(0n).storeCoins(0n).endCell()));
assert(deposit.type === 'fundDeposit' && deposit.amount === 8n);
const listed = decodePerpsEvent(event(14, 0, 1000, 5n, beginCell().storeAddress(owner).storeAddress(owner).storeUint(9, 8).storeCoins(12n).endCell()));
assert(listed.type === 'listed' && listed.xDecimals === 9 && listed.fee === 12n);
const reclaimed = decodePerpsEvent(event(15, 0, 1001, 3n, beginCell().storeAddress(owner).storeUint(77, 32).endCell()));
assert(reclaimed.type === 'reclaimed' && reclaimed.activeAt === 77);
for (const reason of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) { const e = decodePerpsEvent(event(8, reason, 4_000_000_000, 1n, trade(reason === 12 ? 15n : 0n).endCell())); assert(e.type === 'trade' && e.reason === reason && e.marketId === 4_000_000_000); }
for (const kind of [1, 2, 3, 4, 5, 7, 9, 11]) assert.equal(decodePerpsEvent(event(kind, 0, 5, 1n, trade().endCell())).kind, kind);
const rejected: [string, Cell][] = [
  ['kind 0', event(0, 0, 1, 1n, trade().endCell())], ['kind 10', event(10, 0, 1, 1n, trade().endCell())], ['kind 16', event(16, 0, 1, 1n, trade().endCell())],
  ['reason 13', event(8, 13, 1, 1n, trade().endCell())], ['a refusal without a reason', event(8, 0, 1, 1n, trade().endCell())], ['a reason on a trade', event(5, 3, 1, 1n, trade().endCell())],
  ['a liquidation without its tail', event(6, 0, 1, 1n, trade().endCell())], ['a trade with a liquidation tail', event(5, 0, 1, 1n, trade().storeCoins(4n).storeCoins(3n).storeUint(1, 16).endCell())],
  ['a controller event with a trade detail', event(13, 0, 1, 0n, trade().endCell())], ['controller reason 5', event(13, 5, 1, 0n, beginCell().storeUint(4, 8).storeUint(0, 8).storeUint(0, 32).storeUint(0n, 64).storeUint(0n, 64).endCell())],
  ['an allowed level beyond the ladder', event(13, 0, 1, 0n, beginCell().storeUint(5, 8).storeUint(0, 8).storeUint(0, 32).storeUint(0n, 64).storeUint(0n, 64).endCell())],
  ['a fund deposit in a market', event(12, 0, 1, 3n, beginCell().storeInt(0n, 128).storeCoins(0n).storeInt(0n, 128).storeCoins(8n).storeCoins(0n).storeCoins(0n).endCell())],
  ['a listing below the listed ids', event(14, 0, 999, 5n, beginCell().storeAddress(owner).storeAddress(owner).storeUint(9, 8).storeCoins(12n).endCell())],
  ['market 0', event(5, 0, 0, 1n, trade().endCell())],
];
// A wrong bound is the decoder's own refusal; a wrong layout runs the slice out or leaves bits over.
for (const [name, cell] of rejected) assert.throws(() => decodePerpsEvent(cell), name);
// An engine event that does not decode is reported with its body, and never mistaken for no event.
const engine = Address.parse('0:' + '22'.repeat(32)), log = (body: Cell, src = engine) => ({ info: { type: 'external-out', src }, body });
const report = readPerpsEvents([log(rejected[0][1]), log(event(5, 0, 1, 1n, trade().endCell())), log(rejected[3][1], owner), log(beginCell().storeUint(1, 32).endCell())], engine);
assert.equal(report.events.length, 1);
assert.deepEqual(report.undecoded, [{ bodyHash: rejected[0][1].hash().toString('hex'), error: 'Current Perps ledger: Perps event bounds' }]);

// Commands: any market id, and only ladder leverage has a level.
const open = (marketId: number, leverage: number) => beginCell().storeUint(PERPS_OP.open, 32).storeUint(1n, 64).storeUint(marketId, 32).storeInt(5n, 128).storeCoins(2n).storeUint(leverage, 32).storeUint(1800000600, 32).endCell();
assert.equal(decodePerpsTrade(open(1000, 50000)).marketId, 1000); assert.equal(decodePerpsTrade(open(0xfffffffe, 100000)).marketId, 0xfffffffe);
// 0 and 0xffffffff are the activity notice's rotation ids, never markets.
assert.throws(() => decodePerpsTrade(open(0, 10000)), /Invalid Perps market/); assert.throws(() => decodePerpsTrade(open(0xffffffff, 10000)), /Invalid Perps market/); assert.throws(() => perpsMarketId(2 ** 32));
assert.deepEqual([10000, 20000, 30000, 50000, 100000].map(perpsLevelOf), [0, 1, 2, 3, 4]);
for (const leverage of [0, 9999, 15000, 40000, 100001]) assert.throws(() => perpsLevelOf(leverage), /ladder level/);
const fill = decodePerpsFill(beginCell().storeUint(PERPS_OP.fill, 32).storeUint(4n, 64).storeAddress(owner).storeUint(1000, 32).endCell());
assert(fill.owner.equals(owner) && fill.marketId === 1000 && fill.queryId === 4n);

// Evidence: 904 bits, and only what a pool can have built.
const evidenceCell = (v: { servedAt: bigint; at: bigint; flags: number; prices?: bigint[]; depths?: bigint[] }) => { const b = beginCell().storeUint(v.servedAt, 64).storeUint(v.at, 64).storeUint(v.flags, 8); for (const n of [...(v.prices ?? [10n ** 9n, 10n ** 9n, 10n ** 9n, 10n ** 9n]), ...(v.depths ?? [0n, 0n])]) b.storeUint(n, 128); return b.endCell(); };
const current = decodeOracleEvidence(evidenceCell({ servedAt: 100n, at: 100n, flags: 15, depths: [5n, 6n] }));
assert(oracleVerdict.priced(current, 130n) && !oracleVerdict.priced(current, 131n) && oracleVerdict.aligned(current) && current.depthUp === 6n);
const past = decodeOracleEvidence(evidenceCell({ servedAt: 500n, at: 402n, flags: 16 | 2 | 4 | 8, prices: [0n, 11n * 10n ** 8n, 10n ** 9n, 10n ** 9n] }));
assert.deepEqual(oracleVerdict.fillEvidence(past, 402n), { answers: true, covered: true });
assert.deepEqual(oracleVerdict.fillEvidence(past, 403n), { answers: false, covered: false });
assert.deepEqual(oracleVerdict.fillEvidence(decodeOracleEvidence(evidenceCell({ servedAt: 500n, at: 402n, flags: 16, prices: [0n, 0n, 0n, 0n] })), 402n), { answers: true, covered: false });
assert.deepEqual(oracleVerdict.fillEvidence(current, 100n), { answers: false, covered: false });
assert.equal(oracleVerdict.fill(decodeOracleEvidence(evidenceCell({ servedAt: 1n, at: 1n, flags: 15, prices: [10n ** 9n, 11n * 10n ** 8n, 9n * 10n ** 8n, 10n ** 9n] })), true), 11n * 10n ** 8n);
for (const [name, cell] of [
  ['the 648-bit layout', beginCell().storeUint(1n, 64).storeUint(1n, 64).storeUint(15, 8).storeUint(1n, 128).storeUint(1n, 128).storeUint(1n, 128).storeUint(1n, 128).endCell()],
  ['an unknown flag', evidenceCell({ servedAt: 1n, at: 1n, flags: 47 })], ['a price without its flag', evidenceCell({ servedAt: 1n, at: 1n, flags: 13 })],
  ['a flag without its price', evidenceCell({ servedAt: 1n, at: 1n, flags: 15, prices: [10n ** 9n, 0n, 10n ** 9n, 10n ** 9n] })],
  ['current evidence for another second', evidenceCell({ servedAt: 2n, at: 1n, flags: 15 })], ['historical evidence with a spot', evidenceCell({ servedAt: 2n, at: 1n, flags: 31 })],
  ['depth without a healthy spot', evidenceCell({ servedAt: 2n, at: 1n, flags: 30, prices: [0n, 10n ** 9n, 10n ** 9n, 10n ** 9n], depths: [1n, 0n] })],
] as [string, Cell][]) assert.throws(() => decodeOracleEvidence(cell), name);

// The time rule of a pending order (px_due).
const order = [...fixture.cases.flatMap(c => c.rows.filter(r => r.account === c.binding.perps.engine.toRawString()).flatMap(r => { const shard = verifyOrderTransaction(r).after; return [...perpsPendingOrders(readPerpsEngineState(activeOrderAccount(shard, c.binding.perps.engineHash).data)).values()]; }))].find(p => p.fillAt !== 0 && p.sentAt === 0 && !p.reservation)!;
assert.equal(perpsPendingDue(order, order.fillAt - 1), 'nothing'); assert.equal(perpsPendingDue(order, order.fillAt), 'fill');
assert.equal(perpsPendingDue(order, order.fillAt + PERPS_FILL.reach), 'fill'); assert.equal(perpsPendingDue(order, order.fillAt + PERPS_FILL.reach + 1), 'void');
assert.equal(perpsPendingDue({ ...order, fillAt: 0 }, order.requestedAt + 59), 'nothing'); assert.equal(perpsPendingDue({ ...order, fillAt: 0 }, order.requestedAt + 60), 'expire');
assert.equal(perpsPendingDue({ ...order, sentAt: order.fillAt }, order.fillAt + 60), 'nothing'); assert.equal(perpsPendingDue({ ...order, sentAt: order.fillAt }, order.fillAt + 61), 'expire');
console.log(`Stage-1 Perps decoder: ${fixture.cases.length} sandbox cases at contracts ${fixture.contractsCommit.slice(0, 8)}, ${states} engine states, ${pendings} pending orders, ${positions} positions, ${events} events of ${seen.kinds.size} kinds, ${evidences} evidence cells (${historical} historical, ${depthReplies} with depth, ${unbuildable} a pool cannot have built) decoded; malformed events are reported. Sandbox captures on a scripted pool: recapture at the contract freeze.`);

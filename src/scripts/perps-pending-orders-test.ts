/* Two-step Perps orders on the stage-1 sandbox captures (support/perpsStage1Fixture.ts): the tracker that follows
 * every order through the engine's transactions, the pending-orders answer, and the completion an operation's
 * evidence names when someone else ended its order. The head, release identity and pool are the sandbox's:
 * RECAPTURE (I4) at the contract freeze. */
import assert from 'node:assert/strict';
import { Cell } from '@ton/core';
import Fastify from 'fastify';
import { inspectNativePerpsEvidence } from '../ledger/currentPerpsProof';
import { decodeCurrentPerpsOperations } from '../ledger/currentPerps';
import { PERPS_FILL, PERPS_REASON } from '../ledger/perpsEngine';
import { PERPS_PENDING_WINDOW, perpsPendingHorizon, perpsPendingStatus, readPerpsEngineBoundary, trackPerpsPendingOrders, type PerpsPendingOrder } from '../ledger/perpsPendingOrders';
import { verifyOrderTransaction } from '../orders/evidence';
import { collectPerpsOperationEvidence, readPerpsOperationRequest } from '../runtime/perpsOperationEvidence';
import { collectPerpsEvents, collectPerpsMarkets, collectPerpsPending } from '../runtime/perpsPendingEvidence';
import { ProductEvidenceError } from '../runtime/productEvidence';
import { PERPS_EVENTS_PATH, PERPS_MARKETS_PATH, PERPS_PENDING_PATH, registerPerpsRoutes } from '../api/perpsRoutes';
import { perpsStage1Adapter, perpsStage1Fixture, perpsStage1Manifest, type PerpsStage1Case } from './support/perpsStage1Fixture';

const R = PERPS_REASON;
/** Every order of each case, oldest first: how it ended, the reason of a refusal and what the refusal returned. */
const ORDERS: Record<string, [kind: 'open' | 'increase', outcome: PerpsPendingOrder['outcome'], reason: number | null, refund: string | null][]> = {
  lifecycle: [['open', 'committed', null, '0'], ['increase', 'committed', null, '0']],
  void: [['open', 'voided', R.void, '5985000000']], level: [['open', 'refunded', R.level, '1990000000']], limit: [['open', 'refunded', R.limit, '6000000000']],
  capacityAtAccept: [['open', 'refunded', R.capacity, '2000000000']], activityFill: [['open', 'committed', null, '0']], expireFill: [['open', 'committed', null, '0']],
  ownerNext: [['open', 'committed', null, '0']], liquidation: [['open', 'committed', null, '0'], ['increase', 'refunded', R.liquidatable, '1000000000']],
  capacityAtFill: [['open', 'refunded', R.capacity, '5985000000']], voidReach: [['open', 'voided', R.void, '5985000000']],
  listing: [['open', 'committed', null, '0']], sweep: [['open', 'committed', null, '0'], ['increase', 'refunded', R.liquidatable, '1000000000']],
};
const boundariesOf = (c: PerpsStage1Case, rows = c.rows) => rows.flatMap(row => { const b = readPerpsEngineBoundary(row, { address: c.binding.perps.engine, codeHash: c.binding.perps.engineHash }); return b ? [b] : []; });

async function main() {
  let checks = 0; const fixture = perpsStage1Fixture(), realNow = Date.now;
  assert.equal(PERPS_PENDING_WINDOW, 302 + 300 + 600 + 16000); assert.equal(perpsPendingHorizon(1000), 1000 + 600 + 16000);
  for (const c of fixture.cases) {
    // The tracker: one row per order, from the engine's boundaries alone.
    const boundaries = boundariesOf(c), orders = [...trackPerpsPendingOrders(boundaries).values()].filter(o => o.owner === c.owner).sort((a, b) => BigInt(a.nonce) < BigInt(b.nonce) ? -1 : 1);
    assert.deepEqual(orders.map(o => [o.kind, o.outcome, o.reason, o.refundAmountRaw]), ORDERS[c.name], c.name);
    for (const o of orders) {
      assert(o.requestTx && o.outcomeTx && o.outcomeAt >= o.requestedAt && o.requestTx.unixTime === o.requestedAt && !o.issue, `${c.name}: request and end transactions`);
      assert.equal(o.eventKind, o.outcome === 'committed' ? (o.kind === 'open' ? 1 : 2) : 8, c.name);
      const accepted = o.fillAt !== 0;
      // Acceptance fixes the fill second 302 s after the price the order was accepted on; a retry moves it 300 s once.
      if (accepted) assert(o.acceptedTx && o.fillAt - (o.retried ? PERPS_FILL.retry : 0) >= o.requestedAt + PERPS_FILL.delay - PERPS_FILL.grace && BigInt(o.notionalRaw) > 0n, `${c.name}: fill second`);
      else assert(o.acceptedTx === null && o.notionalRaw === '0' && o.sentTx === null, `${c.name}: never accepted`);
      if (o.outcome === 'committed') assert(o.sentTx && o.reservedTx && o.sentAt >= o.fillAt && o.servedAt >= o.fillAt && BigInt(o.reservedPriceRaw!) > 0n && BigInt(o.outcomeTx.lt) > BigInt(o.reservedTx.lt), `${c.name}: sent, reserved, committed`);
      // A refusal after acceptance for VOID, LEVEL or CAPACITY returns less than the deposit; any other returns it all.
      if (o.outcome !== 'committed') assert.equal(BigInt(o.refundAmountRaw!) < BigInt(o.depositRaw), accepted && ([R.void, R.level, R.capacity] as number[]).includes(o.reason!), `${c.name}: charge`);
      assert.equal(perpsPendingStatus(o, o.outcomeAt), 'ended');
      checks++;
    }
    // The same order while it is open, at each step: the rows up to a boundary give the status at that time.
    for (const o of orders) {
      const until = (ref: { lt: string } | null) => ref ? trackPerpsPendingOrders(boundaries.filter(b => b.lt <= BigInt(ref.lt))).get(o.nonce)! : null;
      const requested = until(o.requestTx)!; assert(requested.outcome === null && requested.fillAt === 0 || requested.outcomeTx?.lt === o.requestTx!.lt, c.name);
      if (requested.outcome === null) { assert.equal(perpsPendingStatus(requested, o.requestedAt), 'requested'); assert.equal(perpsPendingStatus(requested, o.requestedAt + PERPS_FILL.replyTtl), 'expirable'); }
      const accepted = until(o.acceptedTx);
      if (accepted && accepted.outcome === null && accepted.sentAt === 0) {
        assert.equal(perpsPendingStatus(accepted, accepted.fillAt - 1), 'accepted'); assert.equal(perpsPendingStatus(accepted, accepted.fillAt), 'due');
        assert.equal(perpsPendingStatus(accepted, accepted.fillAt + PERPS_FILL.reach), 'due'); assert.equal(perpsPendingStatus(accepted, accepted.fillAt + PERPS_FILL.reach + 1), 'voidable');
      }
      const sent = until(o.sentTx); if (sent && sent.outcome === null && sent.servedAt === 0) { assert.equal(perpsPendingStatus(sent, sent.sentAt), 'sent'); assert.equal(perpsPendingStatus(sent, sent.sentAt + PERPS_FILL.replyTtl + 1), 'expirable'); }
      const reserved = until(o.reservedTx); if (reserved && reserved.outcome === null) assert.equal(perpsPendingStatus(reserved, reserved.servedAt), 'reserved');
      checks++;
    }
    // Boundaries need not be contiguous; an order whose end is not among them stays open and is never given an outcome.
    for (const o of orders) { const without = trackPerpsPendingOrders(boundaries.filter(b => b.ref.hash !== o.outcomeTx!.hash)).get(o.nonce); if (without) assert.equal(without.outcome, null, `${c.name}: no end, no outcome`); checks++; }
    assert.throws(() => trackPerpsPendingOrders([...boundaries].reverse()), /out of order/);
  }
  // A retried order: its first window was not covered, so the fill second moved once.
  const retried = [...trackPerpsPendingOrders(boundariesOf(fixture.cases.find(c => c.name === 'void')!)).values()][0];
  assert(retried.retried && retried.outcome === 'voided', 'the voided order was retried first'); checks++;
  // An order removed by a transaction that logs nothing for it is reported, never dropped or guessed.
  { const c = fixture.cases.find(c => c.name === 'limit')!, boundaries = boundariesOf(c), end = boundaries.find(b => b.events.events.some(e => e.kind === 8 && e.reason === R.limit))!;
    const silent = boundaries.map(b => b === end ? { ...b, events: { events: [], undecoded: [] } } : b), row = [...trackPerpsPendingOrders(silent).values()][0];
    assert.deepEqual([row.outcome, row.issue, row.refundAmountRaw], ['unknown', 'perps_order_event_missing', null]);
    const garbled = boundaries.map(b => b === end ? { ...b, events: { events: [], undecoded: [{ bodyHash: 'ee'.repeat(32), error: 'x' }] } } : b);
    assert.equal([...trackPerpsPendingOrders(garbled).values()][0].issue, 'perps_event_undecoded:' + 'ee'.repeat(32)); checks += 2; }

  const reached = { seam: 0, window: 0 }, seenTypes = new Set<string>();
  try {
    for (const c of fixture.cases) {
      const manifest = perpsStage1Manifest(c) as any, a = perpsStage1Adapter(c); Date.now = () => a.head.utime * 1000;
      // The pending answer: the engine's history back from the head, the owner's orders, and nobody else's.
      const answer = await collectPerpsPending(manifest, a.source, a.store, c.owner);
      assert.equal(answer.schema, 'tonswap-perps-pending-v1'); assert.deepEqual(answer.rules, { fillDelay: 302, retryDelay: 300, grace: 30, expiry: 600, reach: 16000, replyTtl: 60 });
      assert.equal(answer.coverage.fromUnixTime, a.head.utime - PERPS_PENDING_WINDOW);
      // The sandbox world sets the engine up by writing its account once without a transaction, during setup. A walk
      // that reaches back to it cannot join the two states and must say so; one that stops inside the window is complete.
      const engineRows = c.rows.filter(row => row.account === c.binding.perps.engine.toRawString()), seam = engineRows.findIndex((row, i) => i > 0 && !Cell.fromBase64(row.beforeShardAccountBoc).equals(Cell.fromBase64(engineRows[i - 1].afterShardAccountBoc)));
      assert(seam > 0 && c.rows.indexOf(engineRows[seam]) < c.setup, `${c.name}: the only break in the engine's history is in setup`);
      const reaches = verifyOrderTransaction(engineRows[seam]).tx.now >= answer.coverage.fromUnixTime; reached[reaches ? 'seam' : 'window']++;
      assert.deepEqual(answer.coverage.gaps, reaches ? [{ code: 'archive_evidence_unavailable', account: c.binding.perps.engine.toRawString(), lt: verifyOrderTransaction(engineRows[seam - 1]).tx.lt.toString() }] : [], `${c.name}: ${JSON.stringify(answer.coverage)}`);
      assert.equal(answer.coverage.complete, !reaches, c.name);
      const expected = ORDERS[c.name].filter((_o, i) => { const all = [...trackPerpsPendingOrders(boundariesOf(c)).values()].filter(o => o.owner === c.owner).sort((x, y) => BigInt(x.nonce) < BigInt(y.nonce) ? -1 : 1); return all[i].outcomeAt >= answer.coverage.fromUnixTime; });
      assert.deepEqual([...answer.orders].reverse().map(o => [o.kind, o.outcome, o.reason, o.refundAmountRaw]), expected, `${c.name}: pending answer`);
      assert(answer.orders.every(o => o.owner === c.owner && o.status === 'ended' && (o.fillAt === 0 ? o.endsBy === 0 : o.endsBy === o.fillAt + 16600)));
      const others = (await collectPerpsPending(manifest, a.source, a.store, c.other)).orders, mine = new Set(answer.orders.map(o => o.nonce));
      assert(others.every(o => o.owner === c.other && !mine.has(o.nonce)), `${c.name}: another owner is answered only their own`); checks += 2;
      // The engine's history withheld: the answer says it is incomplete and lists no order it did not read.
      { const bare = perpsStage1Adapter(c); bare.control.missingAccount = c.binding.perps.engine.toRawString();
        const partial = await collectPerpsPending(manifest, bare.source, bare.store, c.owner);
        assert(!partial.coverage.complete && partial.coverage.gaps.length === 1 && partial.orders.length === 0, `${c.name}: history withheld`); checks++; }
      const wrong = { ...manifest, contracts: { ...manifest.contracts, PerpsEngine: { ...manifest.contracts.PerpsEngine, codeHash: '00'.repeat(32) } } };
      await assert.rejects(collectPerpsPending(wrong, a.source, a.store, c.owner), (e: unknown) => e instanceof ProductEvidenceError && e.status === 503); checks++;

      // The market list is the engine's, whatever the ids; the feed is every engine event that is not an owner's trade.
      const markets = await collectPerpsMarkets(manifest, a.source, a.store), last = boundariesOf(c).at(-1)!.after.book;
      assert.deepEqual(markets.markets.map(m => [m.marketId, m.pool, m.listed]), [...last.markets].sort(([x], [y]) => x - y).map(([id, m]) => [id, m.pool.toRawString(), id >= 1000]), `${c.name}: markets`);
      assert(markets.marketCount === markets.markets.length && markets.feesBps.join() === '30,30,30,20,10' && markets.fundRaw === last.fund.toString()
        && markets.markets.reduce((sum, m) => sum + BigInt(m.longOpenRaw) + BigInt(m.shortOpenRaw), 0n).toString() === markets.openNotionalRaw
        && markets.markets.reduce((sum, m) => sum + BigInt(m.fundTargetRaw), 0n).toString() === markets.fundTargetRaw, `${c.name}: market sums`);
      const feed = await collectPerpsEvents(manifest, a.source, a.store), logged = boundariesOf(c).filter(b => b.ref.unixTime >= feed.coverage.fromUnixTime).flatMap(b => b.events.events).filter(e => e.type !== 'trade');
      assert.deepEqual(feed.events.map(e => [e.type, e.marketId, e.queryId]).reverse(), logged.map(e => [e.type, e.marketId, e.queryId.toString()]), `${c.name}: feed`);
      assert.deepEqual(feed.coverage, answer.coverage); assert.equal(feed.undecoded.length, 0);
      for (const e of feed.events) seenTypes.add(e.type);
      if (c.name !== 'listing') assert.deepEqual([markets.listingOpen, markets.listedOiRaw, markets.listedOiCapRaw], [false, '0', '0'], `${c.name}: listing closed`);
      if (c.name === 'listing') {
        // list-a, list-b, then b reclaimed: the engine holds one listed market, and the feed has all three events.
        assert.equal(markets.listedOiCapRaw, '7500000000'); assert.equal(markets.listedOiRaw, markets.markets.filter(m => m.listed).reduce((sum, m) => sum + BigInt(m.longOpenRaw) + BigInt(m.shortOpenRaw) + BigInt(m.pendingNotionalRaw), 0n).toString());
        assert(BigInt(markets.listedOiRaw) > 0n && markets.listingOpen && markets.markets.filter(m => m.listed).length === 1 && markets.markets.some(m => m.listed && m.marketId === 1000 && m.symbol === null && BigInt(m.longOpenRaw) + BigInt(m.shortOpenRaw) > 0n), 'the listed market is in the list');
        // A reclaim needs the market idle for longer than the window, so the two listings are older than the feed reaches.
        assert.deepEqual(boundariesOf(c).flatMap(b => b.events.events).filter(e => e.type === 'listed' || e.type === 'reclaimed').map(e => [e.type, e.marketId]), [['listed', 1000], ['listed', 1001], ['reclaimed', 1001]]);
        assert.deepEqual(feed.events.filter(e => e.type === 'listed' || e.type === 'reclaimed').map(e => [e.type, e.marketId]), [['reclaimed', 1001]]);
      }
      checks += 2;

      // Operation evidence: an order someone else ended is found by its nonce, and the answer names how it ended.
      for (const step of c.steps) {
        if (!step.request) continue; const p = step.request, name = `${c.name}/${step.label}`, parsed = readPerpsOperationRequest(p, manifest);
        const evidence = await collectPerpsOperationEvidence(manifest, a.source, a.store, parsed); assert(evidence.coverage.complete, `${name}: ${JSON.stringify(evidence.coverage)}`);
        const full = inspectNativePerpsEvidence(p, c.binding, c.rows), collected = inspectNativePerpsEvidence(p, c.binding, evidence.transactions);
        assert.deepEqual(collected, full, `${name}: the collected rows prove what the whole run proves`);
        const economics = decodeCurrentPerpsOperations(c.owner, c.binding, evidence.transactions).find(o => o.request.bodyHash === p.bodyHash)!.economics;
        assert.deepEqual({ ...economics, evidenceHashes: [] }, { ...decodeCurrentPerpsOperations(c.owner, c.binding, c.rows).find(o => o.request.bodyHash === p.bodyHash)!.economics, evidenceHashes: [] }, `${name}: economics from the collected rows`);
        const entry = p.kind === 'open' || p.kind === 'increase', done = evidence.completion;
        assert.equal(done !== null, entry, `${name}: completion`);
        if (done) {
          const order = [...trackPerpsPendingOrders(boundariesOf(c)).values()].find(o => o.nonce === done.nonce)!;
          assert(order && order.queryId === p.queryId && done.end.hash === order.outcomeTx!.hash && done.end.account === p.engine && done.fillAt <= order.fillAt, `${name}: the completion is the order's end`);
          const hashes = new Set(evidence.transactions.map(row => verifyOrderTransaction(row).hash));
          assert(done.transactions.length >= 1 && done.transactions.every(t => hashes.has(t.hash)) && done.transactions.at(-1)!.hash === done.end.hash, `${name}: its hops are among the rows`);
          // Who completed it: a third party's PXFI or PEXO, the activity relay, a liquidator, or the owner's own next message.
          if (done.start) assert(done.start.account === p.engine && done.sender !== null && done.transactions[0].account === done.sender && done.transactions[1].hash === done.start.hash, `${name}: start and sender`);
          if (c.name === 'ownerNext') assert(done.sender !== null && done.sender !== p.engine, name);
        }
        // Without the engine the order's end cannot be shown, and coverage says so.
        if (entry) { a.control.missingAccount = p.engine; assert(!(await collectPerpsOperationEvidence(manifest, a.source, a.store, parsed)).coverage.complete, `${name}: engine withheld`); a.control.missingAccount = ''; }
        checks++;
      }
    }
    // An order still in the engine's book: no end is searched for, and the operation stays pending.
    { const c = fixture.cases.find(c => c.name === 'lifecycle')!, open = c.request('open'), boundaries = boundariesOf(c), order = [...trackPerpsPendingOrders(boundaries).values()].find(o => o.queryId === open.queryId)!;
      const cut = c.rows.findIndex(row => verifyOrderTransaction(row).hash === order.sentTx!.hash), early = { ...c, rows: c.rows.slice(0, cut), now: order.fillAt - 100,
        getters: c.getters.filter(g => g.method !== 'get_wallet_data') } as PerpsStage1Case;
      const manifest = perpsStage1Manifest(early) as any, a = perpsStage1Adapter(early); Date.now = () => a.head.utime * 1000;
      const answer = await collectPerpsPending(manifest, a.source, a.store, c.owner);
      assert.deepEqual(answer.orders.map(o => [o.kind, o.outcome, o.status, o.fillAt, o.endsBy, o.sentAt]), [['open', null, 'accepted', order.fillAt, order.fillAt + 16600, 0]]); checks++;
      const evidence = await collectPerpsOperationEvidence(manifest, a.source, a.store, readPerpsOperationRequest(open, manifest));
      assert.equal(evidence.completion, null); assert.equal(inspectNativePerpsEvidence(open, c.binding, evidence.transactions).status, 'pending'); checks++; }
    assert.deepEqual([...seenTypes].sort(), ['controller', 'fundDeposit', 'liquidation', 'reclaimed'], 'the feed carried every kind the window holds');
    assert(reached.window > 0 && reached.seam > 0, `complete and gapped histories are both covered: ${JSON.stringify(reached)}`);
  } finally { Date.now = realNow; }

  // The route: exactly one owner parameter, raw or friendly, and the runtime's answer or its refusal.
  const app = Fastify(), owner = fixture.cases[0].owner, seen: string[] = []; let fail: Error | null = null;
  const sendError = (reply: any, status: number, code: string, message: string) => reply.status(status).send({ error: { code, message } });
  registerPerpsRoutes(app, { markets: async signal => { assert(signal); return { schema: 'tonswap-perps-markets-v1' } as never; }, events: async signal => { assert(signal); return { schema: 'tonswap-perps-events-v1' } as never; },
    pending: async (o, signal) => { assert(signal); seen.push(o); if (fail) throw fail; return { schema: 'tonswap-perps-pending-v1', owner: o } as never; },
    visitor: () => 'test', sendError, sendBusy: (reply, error) => sendError(reply, error.status, 'busy', error.message), warn: () => {} });
  const off = Fastify(); registerPerpsRoutes(off, { visitor: () => 'test', sendError, sendBusy: () => {}, warn: () => {} });
  try {
    const ok = await app.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${owner}` }); assert.equal(ok.statusCode, 200); assert.equal(ok.headers['cache-control'], 'no-store'); assert.deepEqual(ok.json(), { schema: 'tonswap-perps-pending-v1', owner });
    const { Address } = await import('@ton/core'), friendly = await app.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${Address.parse(owner).toString()}` }); assert.equal(friendly.json().owner, owner);
    for (const url of [PERPS_PENDING_PATH, `${PERPS_PENDING_PATH}?owner=x`, `${PERPS_PENDING_PATH}?owner=${owner}&limit=1`, `${PERPS_PENDING_PATH}?owner=-1:${'0'.repeat(64)}`, `${PERPS_PENDING_PATH}?owner=${owner}&owner=${owner}`])
      assert.equal((await app.inject({ method: 'GET', url })).statusCode, 400, url);
    assert.equal(seen.length, 2, 'a bad request reads nothing');
    fail = new ProductEvidenceError(503, 'upstream_unavailable'); assert.equal((await app.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${owner}` })).statusCode, 503);
    fail = Error('unexpected'); const hidden = await app.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${owner}` }); assert.equal(hidden.statusCode, 503); assert(!hidden.body.includes('unexpected'));
    assert.equal((await off.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${owner}` })).statusCode, 503); checks += 5;
    for (const [path, schema] of [[PERPS_MARKETS_PATH, 'tonswap-perps-markets-v1'], [PERPS_EVENTS_PATH, 'tonswap-perps-events-v1']]) {
      const read = await app.inject({ method: 'GET', url: path }); assert.equal(read.statusCode, 200); assert.equal(read.headers['cache-control'], 'no-store'); assert.equal(read.json().schema, schema);
      assert.equal((await app.inject({ method: 'GET', url: `${path}?marketId=1` })).statusCode, 400); assert.equal((await off.inject({ method: 'GET', url: path })).statusCode, 503); checks++;
    }
  } finally { await app.close(); await off.close(); }
  console.log(`Perps pending orders (stage 1): ${checks} tracker, pending-answer, completion-evidence and route checks passed on sandbox captures of contracts ${fixture.contractsCommit.slice(0, 8)}. Recapture at the contract freeze.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

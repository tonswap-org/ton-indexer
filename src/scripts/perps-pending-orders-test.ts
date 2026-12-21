/* Two-step Perps orders on the stage-1 sandbox captures (support/perpsStage1Fixture.ts): the tracker that follows
 * every order through the engine's transactions, the pending-orders answer, and the completion an operation's
 * evidence names when someone else ended its order. The head, release identity and pool are the sandbox's:
 * RECAPTURE (I4) at the contract freeze. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { inspectNativePerpsEvidence } from '../ledger/currentPerpsProof';
import { decodeCurrentPerpsOperations } from '../ledger/currentPerps';
import { PERPS_EVENT, PERPS_FILL, PERPS_REASON } from '../ledger/perpsEngine';
import { PERPS_PENDING_WINDOW, perpsPendingHorizon, perpsPendingStatus, readPerpsEngineBoundary, trackPerpsPendingOrders, type PerpsPendingOrder } from '../ledger/perpsPendingOrders';
import { verifyOrderTransaction } from '../orders/evidence';
import { collectPerpsOperationEvidence, readPerpsOperationRequest } from '../runtime/perpsOperationEvidence';
import { collectPerpsEvents, collectPerpsMarkets, collectPerpsPending } from '../runtime/perpsPendingEvidence';
import { ProductEvidenceError } from '../runtime/productEvidence';
import { PERPS_HISTORY_SECONDS, PerpsCursorMoved, PostgresPerpsStore } from '../runtime/perpsStore';
import { stepPerpsTracker } from '../runtime/perpsTracker';
import { PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { PERPS_EVENTS_PATH, PERPS_MARKETS_PATH, PERPS_PENDING_PATH, registerPerpsRoutes } from '../api/perpsRoutes';
import { perpsStage1Adapter, perpsStage1Fixture, perpsStage1Manifest, type PerpsStage1Case } from './support/perpsStage1Fixture';

const R = PERPS_REASON;
/** Every order of each case, oldest first: how it ended, the reason of a refusal and what the refusal returned. */
const ORDERS: Record<string, [kind: 'open' | 'increase', outcome: PerpsPendingOrder['outcome'], reason: number | null, refund: string | null][]> = {
  lifecycle: [['open', 'committed', null, '0'], ['increase', 'committed', null, '0']],
  void: [['open', 'voided', R.void, '5985000000']], commitment: [['open', 'committed', null, '0'], ['increase', 'refunded', R.level, '1000000000']], limit: [['open', 'refunded', R.limit, '6000000000']],
  capacityAtAccept: [['open', 'refunded', R.capacity, '2000000000']], activityFill: [['open', 'committed', null, '0']], expireFill: [['open', 'committed', null, '0']],
  ownerNext: [['open', 'committed', null, '0']], liquidation: [['open', 'committed', null, '0'], ['increase', 'refunded', R.liquidatable, '1000000000']],
  capacityAtFill: [['open', 'refunded', R.capacity, '14000000000']], windDown: [['open', 'committed', null, '0']], voidReach: [['open', 'voided', R.void, '5985000000']],
  listing: [['open', 'committed', null, '0'], ['open', 'refunded', R.limit, '3000000000']],
  selfLiquidation: [['open', 'committed', null, '0'], ['increase', 'refunded', R.liquidatable, '1000000000']], sweep: [['open', 'committed', null, '0'], ['increase', 'refunded', R.liquidatable, '1000000000']],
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
      // Acceptance fixes the fill second 302 s after the price the order was accepted on, at most 30 s old by then; a retry moves it 300 s once.
      if (accepted) assert(o.acceptedTx && o.fillAt - (o.retried ? PERPS_FILL.retry : 0) >= o.requestedAt + PERPS_FILL.delay - 30 && BigInt(o.notionalRaw) > 0n, `${c.name}: fill second`);
      else assert(o.acceptedTx === null && o.notionalRaw === '0' && o.sentTx === null, `${c.name}: never accepted`);
      if (o.outcome === 'committed') assert(o.sentTx && o.reservedTx && o.sentAt >= o.fillAt && o.servedAt >= o.fillAt && BigInt(o.reservedPriceRaw!) > 0n && BigInt(o.outcomeTx.lt) > BigInt(o.reservedTx.lt), `${c.name}: sent, reserved, committed`);
      // Only a void returns less than the deposit.
      if (o.outcome !== 'committed') assert.equal(BigInt(o.refundAmountRaw!) < BigInt(o.depositRaw), o.reason === R.void, `${c.name}: charge`);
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

  let filtered = 0, narrowed = 0, assetsSeen = 0, oldListings = 0; const seenTypes = new Set<string>(), db = new PGlite(), pool: LedgerSqlPool = { query: async (sql, params) => !params && sql.includes(';') ? { rows: (await db.exec(sql)).at(-1)?.rows ?? [] } : db.query(sql, params), connect: async () => pool, end: async () => {} };
  await new PostgresLedgerStore(pool).initialize();
  // One database, one release per case: the tables are bound by manifest hash.
  const perpsFor = (name: string) => new PostgresPerpsStore(pool, createHash('sha256').update(name).digest('hex'));
  /** The case as the chain was after its first `rows` transactions. */
  const at = (c: PerpsStage1Case, rows: number, now?: number) => { const cut = { ...c, rows: c.rows.slice(0, rows), now: now ?? verifyOrderTransaction(c.rows[rows - 1]).tx.now, getters: c.getters.filter(g => g.method !== 'get_wallet_data') } as PerpsStage1Case;
    const a = perpsStage1Adapter(cut); Date.now = () => a.head.utime * 1000; return { manifest: perpsStage1Manifest(cut) as any, a }; };
  const follow = async (manifest: any, a: ReturnType<typeof perpsStage1Adapter>, perps: PostgresPerpsStore, walk = 7) => { const steps: string[] = [];
    for (;;) { const step = await stepPerpsTracker(manifest, a.source, a.store, perps, { walk, pages: 1 }); steps.push(step); assert(steps.length < 400, 'the tracker ends'); if (step !== 'catching-up') return steps; } };
  try {
    for (const c of fixture.cases) {
      // The tracker starts when the world is set up, and follows the engine from there: a few rows a step, to the head.
      const perps = perpsFor(c.name), start = at(c, c.setup);
      assert.equal(await stepPerpsTracker(start.manifest, start.a.source, start.a.store, perps), 'seeded'); assert.equal(await stepPerpsTracker(start.manifest, start.a.source, start.a.store, perps), 'current');
      const started = (await perps.cursor())!; assert(started.fromUtime === start.a.head.utime && started.tip === null);
      const manifest = perpsStage1Manifest(c) as any, a = perpsStage1Adapter(c); Date.now = () => a.head.utime * 1000;
      // Before it has read on, the answer says so: the book is exact, the history is not complete.
      const behind = await collectPerpsPending(manifest, a.source, a.store, perps, c.owner);
      assert.deepEqual([behind.coverage.complete, behind.coverage.gaps, behind.coverage.readUnixTime], [false, [{ code: 'perps_tracker_behind', account: c.binding.perps.engine.toRawString(), lt: started.last.lt }], start.a.head.utime], c.name);
      const steps = await follow(manifest, a, perps), engineSteps = c.rows.slice(c.setup).filter(row => row.account === c.binding.perps.engine.toRawString()).length;
      assert.equal(steps.at(-1), 'advanced', `${c.name}: ${steps.join()}`); assert.equal(steps.length, Math.ceil(engineSteps / 7), `${c.name}: a long history takes several steps`);
      assert.equal(await stepPerpsTracker(manifest, a.source, a.store, perpsFor(c.name)), 'current', 'a new process continues from the stored cursor');
      const answer = await collectPerpsPending(manifest, a.source, a.store, perps, c.owner);
      assert.equal(answer.schema, 'tonswap-perps-pending-v1'); assert.deepEqual(answer.rules, { fillDelay: 302, retryDelay: 300, grace: 600, expiry: 600, reach: 16000, replyTtl: 60 });
      assert.deepEqual(answer.coverage, { complete: true, gaps: [], fromUnixTime: start.a.head.utime, readUnixTime: a.head.utime }, c.name);
      // Every order of the run, whatever its age: the 4.8 h window no longer bounds the history.
      assert.deepEqual([...answer.orders].reverse().map(o => [o.kind, o.outcome, o.reason, o.refundAmountRaw]), ORDERS[c.name], `${c.name}: pending answer`);
      const whole = [...trackPerpsPendingOrders(boundariesOf(c, c.rows.slice(c.setup))).values()].filter(o => o.owner === c.owner).sort((x, y) => BigInt(x.nonce) > BigInt(y.nonce) ? -1 : 1);
      assert.deepEqual(JSON.parse(JSON.stringify(answer.orders.map(({ status: _s, endsBy: _e, ...o }) => o))), JSON.parse(JSON.stringify(whole)), `${c.name}: stored rows are the tracker's rows`);
      assert(answer.nextCursor === null && answer.orders.every(o => o.owner === c.owner && o.status === 'ended' && o.requestTx && (o.fillAt === 0 ? o.endsBy === 0 : o.endsBy === o.fillAt + 16600)));
      // Ended orders page by one, newest first, to the same list.
      { const paged: string[] = []; let cursor: string | undefined;
        do { const page = await collectPerpsPending(manifest, a.source, a.store, perps, c.owner, { limit: 1, cursor }); assert(page.orders.length <= 1); paged.push(...page.orders.map(o => o.nonce)); cursor = page.nextCursor ?? undefined; } while (cursor);
        assert.deepEqual(paged, answer.orders.map(o => o.nonce), `${c.name}: pages`); }
      await assert.rejects(collectPerpsPending(manifest, a.source, a.store, perps, c.owner, { cursor: '!' }), (e: unknown) => e instanceof ProductEvidenceError && e.status === 400);
      await assert.rejects(collectPerpsPending(manifest, a.source, a.store, perps, c.owner, { limit: 201 }), (e: unknown) => e instanceof ProductEvidenceError && e.status === 400);
      const others = (await collectPerpsPending(manifest, a.source, a.store, perps, c.other)).orders, mine = new Set(answer.orders.map(o => o.nonce));
      assert(others.every(o => o.owner === c.other && !mine.has(o.nonce)), `${c.name}: another owner is answered only their own`); checks += 3;
      // A release whose tracker has not started answers from the book alone, and says so.
      { const none = await collectPerpsPending(manifest, a.source, a.store, perpsFor(c.name + ':new'), c.owner);
        assert.deepEqual([none.coverage.complete, none.coverage.gaps[0].code, none.coverage.fromUnixTime, none.orders.length], [false, 'perps_tracker_not_started', a.head.utime, 0], c.name); checks++; }
      const wrong = { ...manifest, contracts: { ...manifest.contracts, PerpsEngine: { ...manifest.contracts.PerpsEngine, codeHash: '00'.repeat(32) } } };
      await assert.rejects(collectPerpsPending(wrong, a.source, a.store, perps, c.owner), (e: unknown) => e instanceof ProductEvidenceError && e.status === 503);
      await assert.rejects(stepPerpsTracker(wrong, a.source, a.store, perps)); checks++;


      // The market list is the engine's, whatever the ids; the feed is every engine event that is not an owner's trade.
      const markets = await collectPerpsMarkets(manifest, a.source, a.store, perps), last = boundariesOf(c).at(-1)!.after.book;
      assert.deepEqual(markets.markets.map(m => [m.marketId, m.pool, m.listed]), [...last.markets].sort(([x], [y]) => x - y).map(([id, m]) => [id, m.pool.toRawString(), id >= 1000]), `${c.name}: markets`);
      assert(markets.marketCount === markets.markets.length && markets.feesBps.join() === '30,30,30,20,10' && markets.fundRaw === last.fund.toString()
        && markets.markets.reduce((sum, m) => sum + BigInt(m.longOpenRaw) + BigInt(m.shortOpenRaw), 0n).toString() === markets.openNotionalRaw
        && markets.markets.reduce((sum, m) => sum + BigInt(m.fundTargetRaw), 0n).toString() === markets.fundTargetRaw, `${c.name}: market sums`);
      const feed = await collectPerpsEvents(manifest, a.source, a.store, perps), logged = boundariesOf(c, c.rows.slice(c.setup)).flatMap(b => b.events.events.filter(e => e.type !== 'trade' || b.liquidating && e.kind === PERPS_EVENT.close));
      assert.deepEqual(feed.events.map(e => [e.type, e.marketId, e.queryId]).reverse(), logged.map(e => [e.type === 'trade' ? 'windDown' : e.type, e.marketId, e.queryId.toString()]), `${c.name}: feed`);
      if (c.name === 'windDown') { const wound = feed.events.filter(e => e.type === 'windDown'); assert(wound.length === 1 && wound[0].owner === c.owner && markets.openNotionalRaw === '0', 'the owner\'s feed shows the settled position'); }
      assert.deepEqual(feed.coverage, answer.coverage); assert.equal(feed.undecoded.length, 0); assert.equal(feed.nextCursor, null);
      { const paged: string[] = []; let cursor: string | undefined;
        do { const page = await collectPerpsEvents(manifest, a.source, a.store, perps, { limit: 1, cursor }); paged.push(...page.events.map(e => e.tx.lt + e.type)); cursor = page.nextCursor ?? undefined; } while (cursor);
        assert.deepEqual(paged, feed.events.map(e => e.tx.lt + e.type), `${c.name}: feed pages`); }
      for (const e of feed.events) seenTypes.add(e.type);
      // A listed market carries the token its listing logged, marked unverified; a governance market carries none.
      for (const m of markets.markets) { const listing = feed.events.find(e => e.type === 'listed' && e.marketId === m.marketId && e.pool === m.pool);
        assert.deepEqual(m.asset, m.listed && listing?.type === 'listed' ? { master: listing.xMaster, decimals: listing.xDecimals, verified: false } : null, `${c.name}: market ${m.marketId} asset`); if (m.asset) assetsSeen++; }
      assert.deepEqual((await collectPerpsMarkets(manifest, a.source, a.store)).markets.map(m => m.asset).filter(Boolean), [], `${c.name}: no tracker, no asset`);
      // A market outlives the feed's window: a listing far older than 90 days, pruned around, still names the token.
      if (markets.markets.some(m => m.asset)) { const hash = createHash('sha256').update(c.name).digest('hex'), listed = `manifest_hash='${hash}' AND type='listed'`;
        const times = (await pool.query(`SELECT lt::text AS lt,position,unix_time FROM current_perps_events WHERE ${listed}`)).rows, others = async () => Number((await pool.query(`SELECT count(*)::int AS n FROM current_perps_events WHERE manifest_hash='${hash}' AND type<>'listed'`)).rows[0].n), before = await others();
        await pool.query(`UPDATE current_perps_events SET unix_time=1 WHERE ${listed}`); await perps.prune(markets.asOf.unixTime - PERPS_HISTORY_SECONDS + 1000);
        assert.equal(Number((await pool.query(`SELECT count(*)::int AS n FROM current_perps_events WHERE ${listed}`)).rows[0].n), times.length, 'listings are never pruned'); assert.equal(await others(), before, 'this prune removed nothing recent');
        assert.deepEqual((await collectPerpsMarkets(manifest, a.source, a.store, perps)).markets.map(m => m.asset), markets.markets.map(m => m.asset), `${c.name}: an old listing still names the token`);
        assert((await collectPerpsEvents(manifest, a.source, a.store, perps, { type: 'listed' })).events.length === 0, 'the feed keeps its window');
        assert.equal(new Set((await perps.listings()).map(l => l.marketId)).size, (await perps.listings()).length, 'one listing per market id');
        for (const t of times) await pool.query(`UPDATE current_perps_events SET unix_time=$1 WHERE manifest_hash=$2 AND lt=$3::numeric AND position=$4`, [t.unix_time, hash, t.lt, t.position]); oldListings++; }
      // A filtered read skips every other row and still pages to its end; a cursor from one filter is a place any other can continue from.
      for (const filter of [{ owner: c.owner }, { owner: c.other }, { type: 'liquidation' as const }, { owner: c.owner, type: 'liquidation' as const }, { owner: c.owner, type: 'windDown' as const }, { type: 'controller' as const }]) {
        const want = feed.events.filter(e => (filter.owner === undefined || e.owner === filter.owner) && (!('type' in filter) || e.type === filter.type)).map(e => e.tx.lt + e.type), paged: string[] = []; let cursor: string | undefined, pagesRead = 0;
        do { const page = await collectPerpsEvents(manifest, a.source, a.store, perps, { ...filter, limit: 1, cursor }); assert(page.events.length <= 1 && page.undecoded.length === 0); paged.push(...page.events.map(e => e.tx.lt + e.type)); cursor = page.nextCursor ?? undefined; pagesRead++; } while (cursor);
        assert.deepEqual(paged, want, `${c.name}: filtered feed ${JSON.stringify(filter)}`); assert(pagesRead <= Math.max(1, want.length), `${c.name}: a filtered page is never empty before the end`);
        filtered += want.length; if (want.length && want.length < feed.events.length) narrowed++; }
      await assert.rejects(collectPerpsEvents(manifest, a.source, a.store, perps, { type: 'undecoded' as never }), (e: unknown) => e instanceof ProductEvidenceError && e.status === 400);
      await assert.rejects(collectPerpsEvents(manifest, a.source, a.store, perps, { owner: 'x' }), (e: unknown) => e instanceof ProductEvidenceError && e.status === 400);
      assert.equal(markets.listedNetLossRaw, last.listedNetLoss.toString());
      if (!['listing', 'capacityAtFill'].includes(c.name)) assert.deepEqual([markets.listingOpen, markets.listedOiRaw, markets.listedOiCapRaw], [false, '0', '0'], `${c.name}: listing closed`);
      if (c.name === 'listing') {
        // list-a, list-b, then b reclaimed: the engine holds one listed market, and the feed has all three events.
        assert.equal(markets.listedOiCapRaw, '7500000000'); assert.equal(markets.listedOiRaw, markets.markets.filter(m => m.listed).reduce((sum, m) => sum + BigInt(m.longOpenRaw) + BigInt(m.shortOpenRaw) + BigInt(m.pendingNotionalRaw), 0n).toString());
        assert(BigInt(markets.listedOiRaw) > 0n && markets.listingOpen && markets.markets.filter(m => m.listed).length === 1 && markets.markets.some(m => m.listed && m.marketId === 1000 && m.symbol === null && BigInt(m.longOpenRaw) + BigInt(m.shortOpenRaw) > 0n), 'the listed market is in the list');
        assert.deepEqual(feed.events.filter(e => e.type === 'listed' || e.type === 'reclaimed').map(e => [e.type, e.marketId]).reverse(), [['listed', 1000], ['listed', 1001], ['reclaimed', 1001]]);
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
    // An order while the engine holds it: the tables carry its transactions, the book its present state; when the
    // tracker has not yet read its end, the answer says exactly that.
    { const c = fixture.cases.find(c => c.name === 'lifecycle')!, open = c.request('open'), boundaries = boundariesOf(c), order = [...trackPerpsPendingOrders(boundaries).values()].find(o => o.queryId === open.queryId)!;
      const cut = c.rows.findIndex(row => verifyOrderTransaction(row).hash === order.sentTx!.hash), perps = perpsFor('open-order'), start = at(c, c.setup);
      await stepPerpsTracker(start.manifest, start.a.source, start.a.store, perps);
      const early = at(c, cut, order.fillAt - 100); assert.equal((await follow(early.manifest, early.a, perps)).at(-1), 'advanced');
      const answer = await collectPerpsPending(early.manifest, early.a.source, early.a.store, perps, c.owner);
      assert.deepEqual(answer.orders.map(o => [o.kind, o.outcome, o.status, o.fillAt, o.endsBy, o.sentAt, o.requestTx?.hash, o.acceptedTx?.hash]), [['open', null, 'accepted', order.fillAt, order.fillAt + 16600, 0, order.requestTx!.hash, order.acceptedTx!.hash]]); assert(answer.coverage.complete); checks++;
      const evidence = await collectPerpsOperationEvidence(early.manifest, early.a.source, early.a.store, readPerpsOperationRequest(open, early.manifest));
      assert.equal(evidence.completion, null); assert.equal(inspectNativePerpsEvidence(open, c.binding, evidence.transactions).status, 'pending'); checks++;
      const late = perpsStage1Adapter(c), manifest = perpsStage1Manifest(c) as any; Date.now = () => late.head.utime * 1000;
      const unread = (await collectPerpsPending(manifest, late.source, late.store, perps, c.owner));
      assert.deepEqual(unread.orders.map(o => [o.nonce, o.outcome, o.status, o.issue]), [[order.nonce, null, 'ended', 'perps_order_end_unread']]); assert(!unread.coverage.complete); checks++;
      // A transaction inside the open-order window that the chain cannot serve yet: the tracker waits and skips nothing.
      const engine = c.binding.perps.engine.toRawString(), missing = verifyOrderTransaction(c.rows.filter(row => row.account === engine).at(-3)!), before = await perps.cursor();
      late.control.missingBoundary = `${engine}:${missing.tx.lt}:${missing.hash}`;
      assert.equal((await follow(manifest, late, perps)).at(-1), 'waiting'); assert.equal((await follow(manifest, late, perps)).at(-1), 'waiting');
      assert.deepEqual((await perps.cursor())!.last, before!.last, 'nothing was applied past the gap');
      late.control.missingBoundary = ''; assert.equal((await follow(manifest, late, perps)).at(-1), 'advanced');
      assert.deepEqual((await collectPerpsPending(manifest, late.source, late.store, perps, c.owner)).orders.map(o => [o.kind, o.outcome]).reverse(), ORDERS.lifecycle.map(o => [o[0], o[1]])); checks += 2; }
    // History that can no longer be read, older than any order can still be open: the tracker restarts after it, on the
    // record. The order that was open before the gap is closed as unknown, and fromUnixTime moves to the restart.
    { const c = fixture.cases.find(c => c.name === 'listing')!, perps = perpsFor('lost-history'), engine = c.binding.perps.engine.toRawString(), start = at(c, c.setup);
      await stepPerpsTracker(start.manifest, start.a.source, start.a.store, perps);
      const stale = { ...[...trackPerpsPendingOrders(boundariesOf(fixture.cases[0])).values()][0], nonce: '999999', owner: c.owner, outcome: null, outcomeTx: null, outcomeAt: 0 } as PerpsPendingOrder;
      await pool.query(`INSERT INTO current_perps_orders(manifest_hash,nonce,owner,ended_at,detail) VALUES($1,999999,$2,0,$3)`, [createHash('sha256').update('lost-history').digest('hex'), c.owner, JSON.stringify(stale)]);
      const late = perpsStage1Adapter(c), manifest = perpsStage1Manifest(c) as any; Date.now = () => late.head.utime * 1000;
      const after = c.rows.slice(c.setup).filter(row => row.account === engine).map(row => verifyOrderTransaction(row)), lost = after[0], next = after[1];
      assert(next.tx.now < late.head.utime - PERPS_PENDING_WINDOW, 'the lost transaction is older than the window');
      late.control.missingBoundary = `${engine}:${lost.tx.lt}:${lost.hash}`;
      assert.equal((await follow(manifest, late, perps)).at(-1), 'advanced');
      const answer = await collectPerpsPending(manifest, late.source, late.store, perps, c.owner);
      assert.deepEqual([answer.coverage.complete, answer.coverage.fromUnixTime], [true, next.tx.now]);
      assert.deepEqual(answer.orders.map(o => [o.nonce, o.outcome, o.issue ?? null]), [['999999', 'unknown', 'perps_tracker_gap'], ['2', 'refunded', null], ['1', 'committed', null]]); checks += 2; }
    // Two writers cannot interleave, and old history is dropped while open orders are kept.
    { const perps = perpsFor('lifecycle'), cursor = (await perps.cursor())!, hash = createHash('sha256').update('lifecycle').digest('hex');
      await assert.rejects(perps.apply({ lt: '1', hash: '00'.repeat(32) }, cursor.last, [], [], { done: true, head: null }), PerpsCursorMoved);
      await assert.rejects(perps.confirm({ lt: cursor.last.lt, hash: 'ff'.repeat(32) }, { utime: 1, seqno: 1 }), PerpsCursorMoved);
      assert.equal(await perps.seed({ engine: cursor.engine, fromUtime: 5, last: cursor.last, readUtime: 5, readSeqno: 5 }, []), false, 'a second seed changes nothing'); assert.deepEqual(await perps.cursor(), cursor);
      const count = async (table: string) => Number((await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE manifest_hash=$1`, [hash])).rows[0].n), orders = await count('current_perps_orders'), events = await count('current_perps_events');
      assert(orders === 2 && events > 0); await perps.prune(cursor.fromUtime + PERPS_HISTORY_SECONDS - 10); assert.deepEqual([await count('current_perps_orders'), await count('current_perps_events')], [orders, events]);
      await pool.query(`UPDATE current_perps_orders SET ended_at=0 WHERE manifest_hash=$1 AND nonce=(SELECT min(nonce) FROM current_perps_orders WHERE manifest_hash=$1)`, [hash]);
      await perps.prune(cursor.readUtime + PERPS_HISTORY_SECONDS + 100_000); assert.deepEqual([await count('current_perps_orders'), await count('current_perps_events')], [1, 0], 'only the open order remains'); checks += 2; }
    assert.deepEqual([...seenTypes].sort(), ['controller', 'fundDeposit', 'liquidation', 'listed', 'reclaimed', 'windDown'], 'the feed carried every kind'); assert(assetsSeen > 0 && oldListings > 0, 'a listed market carried its token'); assert(filtered > 0 && narrowed > 0, `filters matched rows and left others out: ${filtered}, ${narrowed}`); console.log(`events filters: ${filtered} rows over ${narrowed} narrowed reads`);
    // The owner filter and the type filter each read their own index in order: no sort, no scan of other owners' rows.
    for (const [where, index] of [["owner='0:" + '11'.repeat(32) + "'", 'current_perps_events_owner'], ["type='liquidation'", 'current_perps_events_type']]) {
      await db.exec('SET enable_seqscan=off; SET enable_bitmapscan=off');
      const plan = JSON.stringify((await db.query(`EXPLAIN (FORMAT JSON) SELECT lt FROM current_perps_events WHERE manifest_hash='${'ab'.repeat(32)}' AND unix_time>=0 AND ${where} ORDER BY lt DESC,position DESC LIMIT 21`)).rows);
      assert(plan.includes(index) && !plan.includes('"Sort"'), `${index}: ${plan}`); checks++; }
  } finally { Date.now = realNow; await db.close(); }

  // The route: exactly one owner parameter, raw or friendly, and the runtime's answer or its refusal.
  const app = Fastify(), owner = fixture.cases[0].owner, seen: string[] = [], pages: unknown[] = []; let fail: Error | null = null;
  const sendError = (reply: any, status: number, code: string, message: string) => reply.status(status).send({ error: { code, message } });
  registerPerpsRoutes(app, { markets: async signal => { assert(signal); return { schema: 'tonswap-perps-markets-v1' } as never; }, events: async (page, signal) => { assert(signal); pages.push(page); return { schema: 'tonswap-perps-events-v1' } as never; },
    pending: async (o, page, signal) => { assert(signal); seen.push(o); pages.push(page); if (fail) throw fail; return { schema: 'tonswap-perps-pending-v1', owner: o } as never; },
    visitor: () => 'test', sendError, sendBusy: (reply, error) => sendError(reply, error.status, 'busy', error.message), warn: () => {} });
  const off = Fastify(); registerPerpsRoutes(off, { visitor: () => 'test', sendError, sendBusy: () => {}, warn: () => {} });
  try {
    const ok = await app.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${owner}` }); assert.equal(ok.statusCode, 200); assert.equal(ok.headers['cache-control'], 'no-store'); assert.deepEqual(ok.json(), { schema: 'tonswap-perps-pending-v1', owner });
    const { Address } = await import('@ton/core'), friendly = await app.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${Address.parse(owner).toString()}` }); assert.equal(friendly.json().owner, owner);
    for (const url of [PERPS_PENDING_PATH, `${PERPS_PENDING_PATH}?owner=x`, `${PERPS_PENDING_PATH}?owner=${owner}&limit=0`, `${PERPS_PENDING_PATH}?owner=${owner}&limit=201`, `${PERPS_PENDING_PATH}?owner=${owner}&cursor=a.b`, `${PERPS_PENDING_PATH}?owner=${owner}&page=2`, `${PERPS_PENDING_PATH}?owner=-1:${'0'.repeat(64)}`, `${PERPS_PENDING_PATH}?owner=${owner}&owner=${owner}`])
      assert.equal((await app.inject({ method: 'GET', url })).statusCode, 400, url);
    assert.equal(seen.length, 2, 'a bad request reads nothing');
    assert.equal((await app.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${owner}&limit=200&cursor=MTI` })).statusCode, 200); assert.deepEqual(pages.splice(0), [{}, {}, { limit: 200, cursor: 'MTI' }]);
    fail = new ProductEvidenceError(503, 'upstream_unavailable'); assert.equal((await app.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${owner}` })).statusCode, 503);
    fail = Error('unexpected'); const hidden = await app.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${owner}` }); assert.equal(hidden.statusCode, 503); assert(!hidden.body.includes('unexpected'));
    assert.equal((await off.inject({ method: 'GET', url: `${PERPS_PENDING_PATH}?owner=${owner}` })).statusCode, 503); checks += 5;
    for (const [path, schema] of [[PERPS_MARKETS_PATH, 'tonswap-perps-markets-v1'], [PERPS_EVENTS_PATH, 'tonswap-perps-events-v1']]) {
      const read = await app.inject({ method: 'GET', url: path }); assert.equal(read.statusCode, 200); assert.equal(read.headers['cache-control'], 'no-store'); assert.equal(read.json().schema, schema);
      assert.equal((await app.inject({ method: 'GET', url: `${path}?marketId=1` })).statusCode, 400);
      if (path === PERPS_EVENTS_PATH) { pages.splice(0);
        assert.equal((await app.inject({ method: 'GET', url: `${path}?owner=${Address.parse(owner).toString()}&type=liquidation&limit=20` })).statusCode, 200); assert.deepEqual(pages.splice(0), [{ limit: 20, owner, type: 'liquidation' }]);
        for (const bad of ['owner=x', 'type=undecoded', 'type=trade', `owner=${owner}&owner=${owner}`, 'type=liquidation&type=listed', `owner=-1:${'0'.repeat(64)}`]) assert.equal((await app.inject({ method: 'GET', url: `${path}?${bad}` })).statusCode, 400, bad); } assert.equal((await app.inject({ method: 'GET', url: `${path}?limit=5` })).statusCode, path === PERPS_EVENTS_PATH ? 200 : 400); assert.equal((await off.inject({ method: 'GET', url: path })).statusCode, 503); checks++;
    }
  } finally { await app.close(); await off.close(); }
  console.log(`Perps pending orders (stage 1): ${checks} tracker, pending-answer, completion-evidence and route checks passed on sandbox captures of contracts ${fixture.contractsCommit.slice(0, 8)}. The contracts are the frozen stage-1 commit; block identities and the price pool are the sandbox's.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

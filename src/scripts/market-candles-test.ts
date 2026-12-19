import { fixtureChainSource, type FixtureChainSource } from './support/chainFixture';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Address, Cell, loadTransaction } from '@ton/core';
import { loadConfig } from '../config';
import { registerRoutes } from '../api/routes';
import { IndexerService } from '../indexerService';
import { MemoryStore } from '../store/memoryStore';
import { loadOpcodes } from '../utils/opcodes';
import { classifyTransaction } from '../utils/txClassifier';
import { decodeOriginalTransaction } from '../data/transactionEvidence';
import { readDlmmPoolTrade } from '../utils/dlmmPoolTrade';
import type { RawTransaction } from '../data/dataSource';
import { currentDlmmSpotOriginals } from './support/currentDlmmFixture';
import { currentRouteFixture } from './support/currentRouteFixture';

/** Candles on recorded candidate pool histories: each pool prints the swaps it
 * executed, with the executed amounts, and nothing for refunds or requests. */
const opcodes = loadOpcodes();
const config = { ...loadConfig(), network: 'localnet' as const, responseCacheEnabled: false };
const unavailable = async (): Promise<never> => { throw Error('Unexpected source request'); };
// Pools outside the recorded worlds are never-deployed accounts with an empty history.
const source: FixtureChainSource = fixtureChainSource({ network: 'localnet', head: unavailable,
  getAccountState: async () => ({ balance: '0', accountState: 'uninitialized', lastTxLt: '0', lastTxHash: Buffer.alloc(32).toString('base64') }),
  getTransactions: unavailable, runGetMethod: unavailable, walletBalance: unavailable, jettonMetadata: unavailable, close: async () => {} });
type Evidence = { account: string; transactionBoc: string };
const raw = (e: Evidence) => decodeOriginalTransaction(Cell.fromBase64(e.transactionBoc), Address.parse(e.account));
const history = (pool: string, evidence: Evidence[]) =>
  evidence.filter(e => e.account === pool).map(raw).sort((a, b) => BigInt(a.lt) < BigInt(b.lt) ? 1 : -1);
function service(pool: string, rows: RawTransaction[], complete = true) {
  const store = new MemoryStore(config);
  store.addTransactions(pool, rows.map(row => classifyTransaction(pool, row, opcodes)));
  if (complete) {
    store.setBalance(pool, { address: pool, balance: '0', lastTxLt: rows[0].lt, lastTxHash: rows[0].hash, updatedAt: Date.now() });
    store.markHistoryComplete(pool);
  }
  return new IndexerService(config, store, source, opcodes, []);
}
/** The pool transaction that accepted a request, read independently of the reader under test. */
function acceptance(rows: RawTransaction[], queryId: string, afterLt: string) {
  const found = rows.filter(row => {
    if (BigInt(row.lt) <= BigInt(afterLt)) return false;
    const m = loadTransaction(Cell.fromBase64(row.rawBoc!).beginParse()).inMessage;
    if (m?.info.type !== 'internal') return false;
    const s = m.body.beginParse();
    return s.remainingBits >= 96 && s.loadUint(32) === 0x7362d09c && s.loadUintBig(64).toString() === queryId;
  }).sort((a, b) => BigInt(a.lt) < BigInt(b.lt) ? -1 : 1);
  assert(found.length > 0, `no pool transaction accepted query ${queryId}`);
  return found[0];
}
const decimal = (rawAmount: string, decimals: number) => Number(BigInt(rawAmount)) / 10 ** decimals;

function spotTrades() {
  let executed = 0, refunded = 0;
  for (const c of currentDlmmSpotOriginals()) {
    const r = c.request, rows = history(r.pool, c.completeTransactions), accepted = acceptance(rows, r.queryId, r.dispatch.lt);
    const trade = readDlmmPoolTrade(r.pool, accepted);
    if (c.refund) {
      assert.equal(trade, null, `${c.file}: a refunded swap is not a trade`);
      refunded++;
      continue;
    }
    assert(trade, `${c.file}: executed swap`);
    assert.equal(trade.inSide, r.side);
    assert.equal(trade.origin, r.owner);
    assert.equal(trade.amountInRaw, r.amountRaw, `${c.file}: executed input`);
    assert.equal(trade.amountOutRaw, c.expectedOutput, `${c.file}: executed output, not the requested minimum`);
    assert.equal(trade.grossFeeT3Raw, c.expectedGrossFeeT3);
    assert.equal(trade.protocolFeeT3Raw, c.expectedProtocolFeeT3);
    // Only the pool's own successful transaction and its own SWE3 log make a trade.
    assert.equal(readDlmmPoolTrade(r.owner, accepted), null);
    assert.equal(readDlmmPoolTrade(r.pool, { ...accepted, success: false }), null);
    assert.equal(readDlmmPoolTrade(r.pool, { ...accepted, outMessages: accepted.outMessages.filter(m => m.destination) }), null);
    assert.equal(readDlmmPoolTrade(r.pool, { ...accepted, outMessages: accepted.outMessages.map(m => m.destination ? m : { ...m, source: r.owner }) }), null);
    assert.equal(readDlmmPoolTrade(r.pool, { ...accepted, inMessage: { ...accepted.inMessage!, bounced: true } }), null);
    executed++;
  }
  assert.equal(executed, 4);
  assert.equal(refunded, 4);
}

/** The last default-config capture holds the world's full pool history:
 * T3->X executed, T3->X refunded, X->T3 executed and X->T3 refunded. */
async function spotCandles() {
  const cases = currentDlmmSpotOriginals().filter(c => c.config === 'default');
  const last = cases.reduce((a, b) => BigInt(a.request.dispatch.lt) > BigInt(b.request.dispatch.lt) ? a : b);
  const pool = last.request.pool, rows = history(pool, last.completeTransactions);
  const x = last.binding.identity.x.decimals, t3 = last.binding.identity.t3.decimals;
  const expected = cases.filter(c => !c.refund).sort((a, b) => BigInt(a.request.dispatch.lt) < BigInt(b.request.dispatch.lt) ? -1 : 1).map(c => {
    const accepted = acceptance(rows, c.request.queryId, c.request.dispatch.lt);
    const [base, quote] = c.request.side === 0
      ? [decimal(c.expectedOutput, x), decimal(c.request.amountRaw, t3)]
      : [decimal(c.request.amountRaw, x), decimal(c.expectedOutput, t3)];
    return { lt: accepted.lt, base, quote, price: quote / base, utime: accepted.utime };
  });
  assert.equal(expected.length, 2);
  const svc = service(pool, rows);
  const day = await svc.getMarketCandles('spot:USDT-T3', pool, { assetDecimals: x, quoteDecimals: t3, interval: '1d' });
  assert.equal(day.history_complete, true);
  assert.equal(day.candle_count, 1, 'the sandbox world trades within one day');
  const candle = day.candles[0];
  assert.equal(candle.tradeCount, 2, 'two executed swaps; the two refunds print nothing');
  assert.equal(candle.open, expected[0].price);
  assert.equal(candle.close, expected[1].price);
  assert.equal(candle.high, Math.max(...expected.map(t => t.price)));
  assert.equal(candle.low, Math.min(...expected.map(t => t.price)));
  assert.equal(candle.volumeBase, expected[0].base + expected[1].base);
  assert.equal(candle.volumeQuote, expected[0].quote + expected[1].quote);
  assert.deepEqual(candle.sourceTxIds.map(id => id.split(':')[0]), expected.map(t => t.lt));
  const minute = await svc.getMarketCandles('spot:USDT-T3', pool, { assetDecimals: x, quoteDecimals: t3, interval: '1m' });
  assert.equal(minute.candles.reduce((n, c) => n + c.tradeCount, 0), 2);
  const lastOnly = await svc.getMarketCandles('spot:USDT-T3', pool, { assetDecimals: x, quoteDecimals: t3, interval: '1m', limit: 1 });
  assert.deepEqual(lastOnly.candles.map(c => c.ts), [minute.candles.at(-1)!.ts]);
  const window = await svc.getMarketCandles('spot:USDT-T3', pool, { assetDecimals: x, quoteDecimals: t3, interval: '1d',
    fromUtime: expected[1].utime, toUtime: expected[1].utime });
  assert.equal(window.candles.reduce((n, c) => n + c.tradeCount, 0), expected[0].utime === expected[1].utime ? 2 : 1);
  return { pool, rows, x, t3, svc };
}

/** A coordinator route prints one trade at each pool it executed in: success
 * prints both hops, a first-pool refund prints nothing, and a second-pool or
 * coordinator refund (the user keeps the intermediate T3) prints only the first hop. */
function routeTrades() {
  const seen = new Map<string, number>();
  for (const { file, capture: c } of currentRouteFixture().cases()) {
    const r = c.request, e = c.expected, after = (row: RawTransaction) => BigInt(row.lt) > BigInt(r.dispatch.lt);
    const hop1 = readDlmmPoolTrade(r.pool, acceptance(history(r.pool, c.completeTransactions), c.pending.queryId, r.dispatch.lt));
    const hop2 = history(r.pool2, c.completeTransactions).filter(after).map(row => readDlmmPoolTrade(r.pool2, row))
      .filter(t => t && t.origin === r.coordinator && t.amountInRaw === e.intermediate);
    if (c.mode === 'first-refund') {
      assert.equal(hop1, null, `${file}: the first pool refunded`);
      assert.equal(hop2.length, 0, `${file}: nothing reached the second pool`);
      assert.equal(e.refund, e.amountIn);
    } else {
      assert(hop1, `${file}: first hop`);
      assert.equal(hop1.inSide, 1);
      assert.equal(hop1.origin, r.owner);
      assert.equal(hop1.amountInRaw, e.amountIn);
      assert.equal(hop1.amountOutRaw, e.intermediate);
      if (c.mode === 'success') {
        assert.equal(hop2.length, 1, `${file}: second hop`);
        assert.equal(hop2[0]!.inSide, 0);
        assert.equal(hop2[0]!.amountOutRaw, e.amountOut);
      } else if (c.mode === 'coordinator-refund') {
        // The coordinator refused the second hop and returned the T3 itself: the second pool never ran after the dispatch.
        assert.equal(history(r.pool2, c.completeTransactions).filter(after).length, 0, `${file}: the second pool never ran`);
        assert.equal(e.refund, e.intermediate);
      } else {
        assert.equal(c.mode, 'second-refund');
        assert.equal(hop2.length, 0, `${file}: the second pool refunded the intermediate T3`);
        assert.equal(e.refund, e.intermediate);
      }
    }
    seen.set(c.mode, (seen.get(c.mode) ?? 0) + 1);
  }
  assert.deepEqual([...seen].sort(), [['coordinator-refund', 3], ['first-refund', 3], ['second-refund', 3], ['success', 3]]);
}

async function routes(spot: Awaited<ReturnType<typeof spotCandles>>) {
  const { pool, x, svc } = spot;
  const url = (key: string, address: string, query = `&asset_symbol=USDT&quote_symbol=T3&asset_decimals=${x}&quote_decimals=9&interval=1d`) =>
    `/api/indexer/v1/markets/${encodeURIComponent(key)}/candles?market_address=${encodeURIComponent(address)}${query}`;
  const trades = (response: { json(): any }) => response.json().candles.reduce((n: number, c: any) => n + c.tradeCount, 0);
  const app = Fastify();
  registerRoutes(app, config, svc);
  const plain = await app.inject({ url: url('spot:USDT-T3', pool) });
  assert.equal(plain.statusCode, 200);
  assert.equal(trades(plain), 2);
  assert.equal((await app.inject({ url: url('spot:USDT-T3', pool, '&asset_symbol=USDT&quote_symbol=T3&from_utime=200&to_utime=100') })).statusCode, 400);
  assert.equal((await app.inject({ url: url('spot:USDT-T3', 'invalid') })).statusCode, 400);
  assert.equal((await app.inject({ url: url('spot:USDT-T3', pool, '&asset_symbol=T3&quote_symbol=USDT') })).statusCode, 400,
    'pool executions are quoted in T3');
  await app.close();
  const other = `0:${'c'.repeat(64)}`, perpsPool = `0:${'d'.repeat(64)}`;
  const market = (marketKey: string, marketAddress: string, assetSymbol: string, assetDecimals: number) => ({ marketKey, marketAddress,
    tokenRoot: `0:${'b'.repeat(64)}`, assetSymbol, quoteSymbol: 'T3', assetDecimals, quoteDecimals: 9, tokenRootCodeHash: 'e'.repeat(64),
    poolCodeHash: 'f'.repeat(64) });
  const canonicalApp = Fastify();
  registerRoutes(canonicalApp, config, svc, undefined, undefined, undefined, undefined, { LaunchpadFixedPool: pool }, {
    releaseId: 'local-run-1', registryHash: 'a'.repeat(64), manifestHash: 'b'.repeat(64),
    spotMarkets: [market('spot:USDT-T3', pool, 'USDT', x), market('spot:USDC-T3', other, 'USDC', 6)],
    approvedComparisons: [{ templateId: 2, baseSymbol: 'USDT', comparisonSymbol: 'USDC', basePool: pool, comparisonPool: other }],
    markets: [{ ...market('spot:USDT-T3', pool, 'USDT', x), saleModel: 'fixed', sale: pool, lpVault: pool, optionAddress: pool, perpsMarketId: 1,
      perpsPool, perpsPoolCodeHash: 'e'.repeat(64), perpsCandleMarketKey: 'perps-oracle:1', optionSeriesId: 'series-1', coverPolicyId: 'cover-1' }],
  } as any);
  const canonical = await canonicalApp.inject({ url: url('spot:USDT-T3', pool) });
  assert.equal(canonical.statusCode, 200);
  assert.equal(canonical.json().asset_symbol, 'USDT');
  assert.equal(trades(canonical), 2);
  const comparison = (key: string, address: string) => url(key, address, '&asset_symbol=USDC&quote_symbol=T3&asset_decimals=6&quote_decimals=9&interval=1m');
  assert.equal((await canonicalApp.inject({ url: comparison('spot:USDC-T3', other) })).statusCode, 200, 'a comparison-only spot pool is available');
  assert.equal((await canonicalApp.inject({ url: comparison('spot:USDC-T3', pool) })).statusCode, 400);
  assert.equal((await canonicalApp.inject({ url: comparison('perps-oracle:2', other) })).statusCode, 404, 'no phantom perps market');
  assert.equal((await canonicalApp.inject({ url: url('spot:USDT-T3', pool, `&asset_symbol=SPOOF&quote_symbol=T3&asset_decimals=${x}&quote_decimals=9`) })).statusCode, 400);
  assert.equal((await canonicalApp.inject({ url: url('spot:OTHER-T3', pool, '&asset_symbol=OTHER&quote_symbol=T3') })).statusCode, 404);
  assert.equal((await canonicalApp.inject({ url: url('perps-oracle:1', perpsPool) })).statusCode, 200);
  assert.equal((await canonicalApp.inject({ url: url('perps-oracle:1', pool) })).statusCode, 400, 'the spot pool cannot supply the perps chart');
  assert.equal((await canonicalApp.inject({ url: url('spot:USDT-T3', perpsPool) })).statusCode, 400);
  assert.equal((await canonicalApp.inject({ url: url('perps-oracle:2', perpsPool) })).statusCode, 404);
  await canonicalApp.close();
}

async function partialHistory(spot: Awaited<ReturnType<typeof spotCandles>>) {
  const svc = service(spot.pool, spot.rows, false), queued: string[] = [];
  svc.setBackfillEnqueue(address => queued.push(address));
  const candles = await svc.getMarketCandles('spot:USDT-T3', spot.pool, { assetDecimals: spot.x, quoteDecimals: spot.t3, interval: '1d' });
  assert.equal(candles.history_complete, false);
  assert.deepEqual(queued, [spot.pool]);
}

async function main() {
  spotTrades();
  const spot = await spotCandles();
  routeTrades();
  await routes(spot);
  await partialHistory(spot);
  console.log('market candles: executed candidate swaps print their executed amounts; refunds print nothing; each route hop prints at its own pool');
}
main().catch(error => {
  console.error(error);
  process.exit(1);
});

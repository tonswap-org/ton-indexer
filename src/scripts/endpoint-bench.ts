/**
 * Repeatable cost benchmark for the chain reads behind the web app's first screens and money paths.
 *
 * Wall time measured from a developer machine is dominated by its distance to the lite servers and by
 * machine load. This benchmark therefore records the real lite answers once, then replays them through
 * the real service objects (IndexerService, BalanceService, the lite chain source with its proof checks)
 * with a fixed simulated round-trip time, and reports per endpoint:
 *   - lite queries and serial lite round trips (cold: new process head; warm: head reused),
 *   - CPU per request (process.cpuUsage, median), replayed wall time (median),
 *   - response bytes and an output digest (equal digests mean equal answers across checkouts).
 * Scenarios: readFresh swap and DEX price batches, balances, account state, a getter, wallet history, candles.
 *
 *   record: tsx src/scripts/endpoint-bench.ts record --network <mainnet|testnet> --manifest <release manifest JSON> \
 *             --peers <lite pool of that network> --out <answers JSON> [--owner <address>] [--trust-state <directory>]
 *   replay: tsx src/scripts/endpoint-bench.ts replay --answers <answers JSON> [--rtt-ms 40] [--iterations 15]
 *
 * Recording sends a few dozen read-only lite queries at one pinned head. The target network comes only from --network,
 * which must be the manifest's network; the recording keeps it and replay uses it. Replay needs no network access.
 * The head is proven from a trusted key block. The recording keeps the key block it started from and every proof
 * after it; --trust-state keeps the newest proven key block between recordings, so that only the first recording
 * on a machine holds the walk from the network's published init block (some hundred large answers).
 */
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Address, type TupleItem } from '@ton/core';
import type { LiteEngine } from 'ton-lite-client';
import type { TLFunction } from 'ton-tl';
import { BalanceService } from '../balances/balanceService';
import { loadConfig } from '../config';
import { AbortableLitePeer, type LiteQueryOptions } from '../data/boundedLiteEngine';
import type { FreshReadCall } from '../data/freshRead';
import { createJettonWalletReader } from '../data/jettonWallet';
import { ChainTrust, loadChainTrust, type ChainTrustOptions } from '../data/chainTrust';
import { createLiteChainSource } from '../data/liteClientSource';
import { loadLiteserverPool, type LiteserverPeer } from '../data/liteserverPool';
import { IndexerService } from '../indexerService';
import { MemoryStore } from '../store/memoryStore';
import { loadOpcodes } from '../utils/opcodes';

type Token = { symbol: string; root: string; decimals: number; masterCodeHash: string; walletCodeHash: string };
type BenchNetwork = 'mainnet' | 'testnet';
type Recording = { network: BenchNetwork; recordedAt: number; bin: string; owner: string; tokens: Token[]; markets: Array<{ symbol: string; pool: string }>;
  /** The trusted key block the recorded proofs start from. */
  anchor: { seqno: number; rootHash: string; fileHash: string };
  head: unknown; answers: Record<string, unknown> };
const benchNetwork = (value: unknown, source: string): BenchNetwork => {
  if (value !== 'mainnet' && value !== 'testnet') throw Error(`${source} must be mainnet or testnet`);
  return value;
};
const argument = (name: string, fallback?: string) => {
  const index = process.argv.indexOf(`--${name}`);
  const value = index > 0 ? process.argv[index + 1] : fallback;
  if (value === undefined) throw Error(`--${name} is required`);
  return value;
};
const encode = (value: unknown): unknown => Buffer.isBuffer(value) || value instanceof Uint8Array ? { $b: Buffer.from(value).toString('base64') }
  : typeof value === 'bigint' ? { $n: value.toString() } : Array.isArray(value) ? value.map(encode)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, encode(v)])) : value;
const decode = (value: any): any => value && typeof value === 'object' && '$b' in value ? Buffer.from(value.$b, 'base64')
  : value && typeof value === 'object' && '$n' in value ? BigInt(value.$n) : Array.isArray(value) ? value.map(decode)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)])) : value;
const keyOf = (request: unknown) => JSON.stringify(encode(request));
const HEAD = 'liteServer.getMasterchainInfoExt';
const raw = (address: string) => Address.parse(address).toRawString();
const logger = { debug() {}, info() {}, warn() {}, error() {} };

function scenarios(recording: Pick<Recording, 'bin' | 'owner' | 'tokens' | 'markets'>) {
  const usdt = recording.markets.find(market => market.symbol === 'USDT') ?? recording.markets[0];
  const t3 = recording.tokens.find(token => token.symbol === 'T3') ?? recording.tokens[0];
  const swap: FreshReadCall[] = [{ kind: 'account', address: raw(usdt.pool) },
    { kind: 'getter', address: raw(usdt.pool), method: 'get_pool_info', args: [] },
    { kind: 'getter', address: raw(usdt.pool), method: 'get_bin', args: [{ type: 'int', value: BigInt(recording.bin) }] }];
  // The platform's DEX price batch: the T3 root, then per spot market its token root, pool, pool info and oracle.
  const dex: FreshReadCall[] = [{ kind: 'account', address: raw(t3.root) }];
  for (const market of recording.markets) {
    const token = recording.tokens.find(row => row.symbol === market.symbol);
    if (!token) throw Error(`no token for spot market ${market.symbol}`);
    dex.push({ kind: 'account', address: raw(token.root) }, { kind: 'account', address: raw(market.pool) },
      { kind: 'getter', address: raw(market.pool), method: 'get_pool_info', args: [] },
      { kind: 'getter', address: raw(market.pool), method: 'oracle_evidence', args: [{ type: 'int', value: 0n }] as TupleItem[] });
  }
  return {
    'readFresh swap (3 calls)': (s: Services) => s.service.readFresh(swap),
    [`readFresh dex (${dex.length} calls)`]: (s: Services) => s.service.readFresh(dex),
    // The same batch as the platform sends it: code hashes instead of code BOCs.
    [`readFresh dex code hashes (${dex.length} calls)`]: (s: Services) =>
      s.service.readFresh(dex.map(call => call.kind === 'account' ? { ...call, code: 'hash' as const } : call)),
    [`balances (${recording.tokens.length} tokens)`]: (s: Services) => s.balances.read(recording.owner),
    'state (pool account)': (s: Services) => s.service.getState(usdt.pool),
    'runGetMethod get_pool_info': (s: Services) => s.service.runGetMethod(usdt.pool, 'get_pool_info', []),
    // Wallet history and candles sync the account's recent transactions into the store, then answer from it.
    'wallet history page 1 (pool)': (s: Services) => s.service.getTransactions(usdt.pool, 1),
    'candles 1h x168 (pool)': (s: Services) => s.service.getMarketCandles(`spot:${usdt.symbol}-T3`, usdt.pool,
      { assetDecimals: recording.tokens.find(token => token.symbol === usdt.symbol)?.decimals, quoteDecimals: 9, interval: '1h', limit: 168 }),
  } as Record<string, (s: Services) => Promise<unknown>>;
}
type Services = ReturnType<typeof services>;
function services(network: BenchNetwork, engineFactory: (peer: LiteserverPeer) => LiteEngine, tokens: Token[], peers: LiteserverPeer[], trust: ChainTrustOptions) {
  const source = createLiteChainSource({ network, trust, logger, engineFactory, peers });
  const roots = tokens.map(token => ({ master: token.root, symbol: token.symbol, decimals: token.decimals,
    masterCodeHash: token.masterCodeHash, walletCodeHash: token.walletCodeHash }));
  const config = { ...loadConfig(), network };
  const service = new IndexerService(config, new MemoryStore(config), source, loadOpcodes(), roots);
  const balances = new BalanceService({ head: options => source.head(options), roots, network,
    reader: createJettonWalletReader({ source, tokens: roots }) });
  return { source, service, balances };
}

async function record() {
  const network = benchNetwork(argument('network'), '--network');
  const manifest = JSON.parse(readFileSync(argument('manifest'), 'utf8'));
  if (manifest.network !== `ton:${network}`) throw Error(`--network ${network} differs from the manifest's network ${manifest.network}`);
  const tokens: Token[] = manifest.tokens.map((token: Token) => ({ symbol: token.symbol, root: token.root, decimals: token.decimals,
    masterCodeHash: token.masterCodeHash, walletCodeHash: token.walletCodeHash }));
  const markets: Recording['markets'] = manifest.spotMarkets.map((market: { symbol: string; pool: string }) => ({ symbol: market.symbol, pool: market.pool }));
  const answers: Record<string, unknown> = {};
  let head: unknown, recordedAt = 0;
  const trust = loadChainTrust(network, argument('peers'), argument('trust-state', '') || undefined), start = new ChainTrust(network, trust).keyBlock();
  const anchor = { seqno: start.seqno, rootHash: start.rootHash.toString('hex'), fileHash: start.fileHash.toString('hex') };
  // Every head query after the first returns the first answer, so every recorded read is at one block.
  const live = services(network, peer => {
    const engine = new AbortableLitePeer(`tcp://${peer.host}:${peer.port}`, peer.publicKey);
    const query = engine.query.bind(engine);
    engine.query = (async (f: TLFunction<unknown, unknown>, request: any, options?: LiteQueryOptions) => {
      if (request.kind === HEAD && head) return decode(head);
      const value = await query(f, request, options);
      if (request.kind === HEAD) { head ??= encode(value); recordedAt ||= Date.now(); } else answers[keyOf(request)] = encode(value);
      return value;
    }) as typeof engine.query;
    return engine;
  }, tokens, loadLiteserverPool(argument('peers')), trust);
  try {
    const usdt = markets.find(market => market.symbol === 'USDT') ?? markets[0];
    // The first read opens the peer connections; a read that finds none ready yet is refused, so retry.
    let probe: Awaited<ReturnType<typeof live.source.read>> | undefined;
    for (let attempt = 1; !probe; attempt++) {
      try { probe = await live.source.read([{ kind: 'getter', address: raw(usdt.pool), method: 'get_pool_info', args: [] }], { lane: 'fresh' }); }
      catch (error) { if (attempt === 10) throw error; await new Promise(resolve => setTimeout(resolve, 1_000)); }
    }
    const info = probe.results[0], active = info.kind === 'getter' ? info.stack[7] : undefined;
    if (active?.type !== 'int') throw Error('get_pool_info has no active bin');
    const recording = { network, bin: active.value.toString(), owner: raw(argument('owner', usdt.pool)), tokens, markets, anchor };
    for (const [name, run] of Object.entries(scenarios(recording))) { await run(live); console.log('recorded', name); }
    writeFileSync(argument('out'), JSON.stringify({ recordedAt, ...recording, head, answers } satisfies Recording));
    console.log(`recorded ${Object.keys(answers).length} answers at one head into ${argument('out')}`);
  } finally { await live.source.close(); }
}

/** Answers from the recording after a fixed round-trip time. A query's round-trip level is one more than
 * the deepest query that had completed when it was issued, which counts serial lite round trips. */
class ReplayEngine extends EventEmitter implements LiteEngine {
  static run = { queries: 0, done: 0, depth: 0 };
  constructor(private readonly recording: Recording, private readonly rttMs: number) { super(); }
  async query<REQ, RES>(_f: TLFunction<REQ, RES>, request: REQ): Promise<RES> {
    const run = ReplayEngine.run, level = run.done + 1;
    run.queries++; run.depth = Math.max(run.depth, level);
    const kind = (request as { kind?: string }).kind;
    const value = kind === HEAD ? this.recording.head : this.recording.answers[keyOf(request)];
    if (value === undefined) throw Error(`no recorded answer for ${kind}`);
    await new Promise(resolve => this.rttMs > 0 ? setTimeout(resolve, this.rttMs) : setImmediate(resolve));
    run.done = Math.max(run.done, level);
    return decode(value) as RES;
  }
  isReady() { return true; }
  isClosed() { return false; }
  close() {}
}

async function replay() {
  const recording: Recording = JSON.parse(readFileSync(argument('answers'), 'utf8'));
  benchNetwork(recording.network, 'The recording\'s network (re-record with --network)');
  const rttMs = Number(argument('rtt-ms', '40')), iterations = Number(argument('iterations', '15'));
  const realNow = Date.now.bind(Date);
  let offset = 0;
  Date.now = () => realNow() - offset;
  const table: Array<Record<string, string | number>> = [];
  for (const [name, run] of Object.entries(scenarios(recording))) {
    const samples: Record<'cold' | 'warm', Array<{ queries: number; depth: number; cpu: number; wall: number }>> = { cold: [], warm: [] };
    let bytes = 0, digest = '';
    for (let iteration = 0; iteration < iterations + 2; iteration++) {
      offset = realNow() - recording.recordedAt; // the recorded head is current for this iteration
      const live = services(recording.network, () => new ReplayEngine(recording, rttMs), recording.tokens, [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }],
        { anchor: { workchain: -1, shard: '-9223372036854775808', seqno: recording.anchor.seqno, rootHash: Buffer.from(recording.anchor.rootHash, 'hex'), fileHash: Buffer.from(recording.anchor.fileHash, 'hex') } });
      try {
        for (const phase of ['cold', 'warm'] as const) {
          ReplayEngine.run = { queries: 0, done: 0, depth: 0 };
          const cpu = process.cpuUsage(), started = performance.now();
          const result = await run(live);
          const used = process.cpuUsage(cpu), wall = performance.now() - started;
          // The first two iterations warm the JIT and are not reported.
          if (iteration >= 2) samples[phase].push({ ...ReplayEngine.run, cpu: (used.user + used.system) / 1_000, wall });
          const body = JSON.stringify(result, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
          bytes = Buffer.byteLength(body);
          // Request and sync times are the only fields that differ between equal answers.
          digest = createHash('sha256').update(JSON.stringify(result, (key, value) => ['queriedAt', 'synced_at'].includes(key) ? undefined
            : typeof value === 'bigint' ? value.toString() : value)).digest('hex').slice(0, 16);
        }
      } finally { await live.source.close(); }
    }
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
    const row = (phase: 'cold' | 'warm') => ({ queries: median(samples[phase].map(s => s.queries)), depth: median(samples[phase].map(s => s.depth)),
      cpu: median(samples[phase].map(s => s.cpu)).toFixed(1), wall: median(samples[phase].map(s => s.wall)).toFixed(1) });
    const cold = row('cold'), warm = row('warm');
    table.push({ endpoint: name, n: samples.cold.length, 'queries cold/warm': `${cold.queries}/${warm.queries}`,
      'round trips cold/warm': `${cold.depth}/${warm.depth}`, 'cpu ms cold/warm': `${cold.cpu}/${warm.cpu}`,
      [`wall ms @${rttMs}ms rtt cold/warm`]: `${cold.wall}/${warm.wall}`, bytes, digest });
  }
  console.table(table);
  console.log(JSON.stringify({ rttMs, iterations, recordedAt: recording.recordedAt, table }));
}

const mode = process.argv[2];
(mode === 'record' ? record() : mode === 'replay' ? replay() : Promise.reject(Error('usage: endpoint-bench.ts record|replay ...')))
  .then(() => process.exit(0), error => { console.error(error); process.exit(1); });

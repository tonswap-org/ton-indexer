import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Address, beginCell, Cell, parseTuple, serializeTuple, type TupleItem } from '@ton/core';
import { runtime } from '@ton/tasm';
import { LiteClient } from 'ton-lite-client';
import type { TLFunction } from 'ton-tl';
import { AbortableLitePeer, BoundedLiteEngine, type LiteQueryOptions } from '../data/boundedLiteEngine';
import { loadChainTrust, type ChainTrustOptions } from '../data/chainTrust';
import type { ChainHead } from '../data/dataSource';
import type { FreshReadCall } from '../data/freshRead';
import { createLiteChainSource } from '../data/liteClientSource';
import { getterMethodId } from '../data/localGetter';
import { loadLiteserverPool } from '../data/liteserverPool';
import { FakeLiteEngine } from './support/fakeLiteEngine';

/**
 * Parity of the indexer's get-methods with a lite server's, on real testnet state.
 *
 * Offline (the default) it replays a recording: every lite-server answer the indexer's own source took at one
 * testnet block (head proof, account states with their proofs, the block and its configuration proof, libraries),
 * and, for each get-method, the answer a lite server gave to `liteServer.runSmcMethod` at that block. The source
 * runs each get-method from the recording, here, and the result must equal the lite server's: the exit code, and
 * the stack as the indexer publishes it (parsed and serialized again, which is the same for both).
 *
 *   tsx src/scripts/getter-parity-test.ts --record <release-manifest.json> <testnet-global.config.json> <state-dir> [peer]
 * records anew from one public testnet lite server (read-only, one query at a time), from the contracts of a
 * testnet release manifest: every get-method without arguments their deployed code has, `get_wallet_address`
 * of each jetton master for one owner and the get-methods of the wallet it names. `state-dir` keeps the newest
 * trusted key block between recordings (`chain-trust.testnet.json`).
 */
const FIXTURE = join(__dirname, 'fixtures/getter-parity-testnet.json.gz');
const logger = { info() {}, debug() {}, error() {}, warn() {} };

type Encoded = unknown;
const encode = (value: unknown): Encoded => {
  if (value instanceof Uint8Array) return { $b: Buffer.from(value).toString('base64') };
  if (typeof value === 'bigint') return { $n: value.toString() };
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, encode(v)]));
  return value;
};
const decode = (value: Encoded): unknown => {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.$b === 'string' && Object.keys(record).length === 1) return Buffer.from(record.$b, 'base64');
    if (typeof record.$n === 'string' && Object.keys(record).length === 1) return BigInt(record.$n);
    return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, decode(v)]));
  }
  return value;
};
const requestKey = (request: unknown) => JSON.stringify(encode(request));

type Case = { address: string; method: string; args: string; lite: { exitCode: number; result: string | null } };
type Recording = { recordedAt: string; peer: string; anchor: { seqno: number; rootHash: string; fileHash: string }; head: ChainHead;
  cases: Case[]; answers: Array<[string, Encoded]> };

const trustOf = (anchor: Recording['anchor']): ChainTrustOptions => ({ anchor: { workchain: -1, shard: '-9223372036854775808', seqno: anchor.seqno,
  rootHash: Buffer.from(anchor.rootHash, 'hex'), fileHash: Buffer.from(anchor.fileHash, 'hex') } });
const argsCell = (args: TupleItem[]) => serializeTuple(args).toBoc({ idx: false }).toString('base64');
/** A stack as the indexer publishes it. */
const published = (stack: TupleItem[]) => serializeTuple(stack).hash().toString('hex');

class RecordingPeer extends AbortableLitePeer {
  constructor(host: string, publicKey: Buffer, private readonly sink: Map<string, Encoded>) { super(host, publicKey); }
  override async query<REQ, RES>(f: TLFunction<REQ, RES>, req: REQ, options: LiteQueryOptions = {}): Promise<RES> {
    const answer = await super.query(f, req, options);
    const key = requestKey(req);
    if (!this.sink.has(key)) this.sink.set(key, encode(answer));
    return answer;
  }
}

/** Get-method names of the release's sources (TONSWAP_TOLK_DIR) that take no arguments, by method id. */
function argumentFreeGetters(): Map<number, string> {
  const tolk = resolve(process.env.TONSWAP_TOLK_DIR ?? join(__dirname, '../../../tonswap_tolk'));
  const arities = new Map<string, Set<number>>();
  const walk = (path: string) => {
    for (const entry of readdirSync(path)) {
      const child = join(path, entry);
      if (statSync(child).isDirectory()) walk(child);
      else if (child.endsWith('.tolk'))
        for (const match of readFileSync(child, 'utf8').matchAll(/^\s*get\s+(?:fun\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*\(([^)]*)\)/gm)) {
          const set = arities.get(match[1]) ?? new Set<number>();
          set.add(match[2].trim() ? match[2].split(',').length : 0);
          arities.set(match[1], set);
        }
    }
  };
  walk(join(tolk, 'contracts'));
  // Standard jetton get-methods and the SCCP bridge minter's state, which no source here declares.
  for (const name of ['get_jetton_data', 'get_wallet_data', 'get_sccp_state']) arities.set(name, new Set([0]));
  return new Map([...arities].filter(([, set]) => set.size === 1 && set.has(0)).map(([name]) => [getterMethodId(name), name]));
}

/** Method ids of deployed code (none when its root is a library reference or it does not decompile). */
function deployedMethods(codeBoc: string | null | undefined): number[] {
  if (!codeBoc) return [];
  try {
    const top = runtime.decompileCell(Cell.fromBase64(codeBoc)) as unknown as Array<{ $: string; arg1?: { methods: Array<{ id: number }> } }>;
    return top.find(instruction => instruction.$ === 'DICTPUSHCONST')?.arg1?.methods.map(method => method.id) ?? [];
  } catch { return []; }
}

async function record(manifestPath: string, globalConfig: string, stateDirectory: string, peerIndex: number) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const peer = loadLiteserverPool(resolve(globalConfig))[peerIndex];
  assert(peer, 'a lite server of the global config');
  // Catch up from the saved key block first, unrecorded: the recording then starts at the newest key block.
  const saved = loadChainTrust('testnet', resolve(globalConfig), resolve(stateDirectory));
  const walker = createLiteChainSource({ network: 'testnet', peers: [peer], trust: saved, logger });
  try { await walker.head(); } finally { await walker.close(); }
  const anchor = (JSON.parse(readFileSync(saved.statePath!, 'utf8')) as { keyBlock: Recording['anchor'] }).keyBlock;

  const answers = new Map<string, Encoded>();
  const source = createLiteChainSource({ network: 'testnet', peers: [peer], trust: trustOf(anchor), logger,
    engineFactory: p => new RecordingPeer(`tcp://${p.host}:${p.port}`, p.publicKey, answers) });
  const referenceEngine = new BoundedLiteEngine([new AbortableLitePeer(`tcp://${peer.host}:${peer.port}`, peer.publicKey)]);
  const reference = new LiteClient({ engine: referenceEngine });
  const cases: Case[] = [];
  try {
    const head = await source.head();
    const block = { workchain: -1, shard: head.shard, seqno: head.seqno, rootHash: Buffer.from(head.rootHashHex, 'hex'), fileHash: Buffer.from(head.fileHashHex, 'hex') };
    const names = argumentFreeGetters();
    const owner = Address.parse(manifest.contracts.TestnetFaucet?.address ?? manifest.contracts.Treasury.address);
    const addresses = new Set<string>();
    const pending: string[] = [];
    const add = (value: unknown) => {
      if (typeof value !== 'string' || !/^-?\d+:[0-9a-f]{64}$/i.test(value)) return;
      const raw = Address.parse(value).toRawString();
      if (!addresses.has(raw)) { addresses.add(raw); pending.push(raw); }
    };
    for (const entry of Object.values(manifest.contracts ?? {})) add((entry as { address?: string }).address ?? entry);
    for (const token of manifest.tokens ?? []) add(token.root);
    for (const market of [...manifest.spotMarkets ?? [], ...manifest.perpsMarkets ?? []]) add(market.pool);
    for (const option of manifest.options ?? []) add(option.option);
    add(manifest.sccp?.minter);
    for (let index = 0; index < pending.length; index++) {
      const address = pending[index];
      const state = await source.getAccountState(address, { at: head });
      const ids = deployedMethods(state.codeBoc);
      const calls: FreshReadCall[] = ids.filter(id => names.has(id)).slice(0, 14)
        .map(id => ({ kind: 'getter', address, method: names.get(id)!, args: [] }));
      if (ids.includes(getterMethodId('get_wallet_address')))
        calls.push({ kind: 'getter', address, method: 'get_wallet_address', args: [{ type: 'slice', cell: beginCell().storeAddress(owner).endCell() }] });
      // A wallet whose code is a library reference shows no methods; its standard ones are asked for anyway.
      if (!ids.length && state.codeBoc) calls.push({ kind: 'getter', address, method: 'get_wallet_data', args: [] });
      if (!calls.length) continue;
      const started = performance.now();
      const local = await source.read(calls, { at: head });
      console.log(`${address} ${calls.length} get-methods here in ${(performance.now() - started).toFixed(0)} ms`);
      for (const [i, call] of calls.entries()) {
        if (call.kind !== 'getter') continue;
        const params = call.args.length ? serializeTuple(call.args).toBoc({ idx: false, crc32: false }) : Buffer.alloc(0);
        const lite = await reference.runMethod(Address.parse(address), call.method, params, block);
        cases.push({ address, method: call.method, args: argsCell(call.args), lite: { exitCode: lite.exitCode, result: lite.result } });
        if (call.method === 'get_wallet_address' && lite.exitCode === 0 && lite.result) {
          const [wallet] = parseTuple(Cell.fromBase64(lite.result));
          if (wallet?.type === 'slice') add(wallet.cell.beginParse().loadAddress().toRawString());
        }
        const answer = local.results[i];
        const same = answer.kind === 'getter' && answer.exitCode === lite.exitCode
          && published(answer.stack) === published(lite.result ? parseTuple(Cell.fromBase64(lite.result)) : []);
        if (!same) console.log(`  DIFFERS ${call.method}: here ${answer.kind === 'getter' ? answer.exitCode : '?'}, lite server ${lite.exitCode}`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    const recording: Recording = { recordedAt: new Date().toISOString(), peer: `${peer.host}:${peer.port}`, anchor, head, cases, answers: [...answers] };
    writeFileSync(FIXTURE, gzipSync(JSON.stringify(recording), { level: 9 }));
    console.log(`recorded ${cases.length} get-methods of ${new Set(cases.map(row => row.address)).size} accounts at ${head.seqno}, ${answers.size} lite answers`);
  } finally { await source.close(); referenceEngine.close(); }
}

async function replay() {
  assert(existsSync(FIXTURE), 'the recorded corpus');
  const recording = JSON.parse(gunzipSync(readFileSync(FIXTURE)).toString('utf8')) as Recording;
  const answers = new Map(recording.answers);
  const engine = new FakeLiteEngine(async request => {
    const answer = answers.get(requestKey(request));
    if (answer === undefined) throw new Error(`not recorded: ${request.kind}`);
    return decode(answer);
  });
  engine.provesHeads = false;
  const source = createLiteChainSource({ network: 'testnet', peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }],
    trust: trustOf(recording.anchor), logger, engineFactory: () => engine });
  try {
    const head = await source.head();
    assert.deepEqual({ ...head }, recording.head, 'the recorded head is proven from the recorded key block');
    const byAddress = new Map<string, Case[]>();
    for (const row of recording.cases) byAddress.set(row.address, [...byAddress.get(row.address) ?? [], row]);
    const exits = new Set<number>();
    let compared = 0, answered = 0;
    for (const [address, rows] of byAddress) {
      const calls: FreshReadCall[] = rows.map(row => ({ kind: 'getter', address, method: row.method, args: parseTuple(Cell.fromBase64(row.args)) }));
      const { results } = await source.read(calls, { at: head });
      for (const [i, row] of rows.entries()) {
        const here = results[i];
        assert(here.kind === 'getter');
        const lite = row.lite.result ? parseTuple(Cell.fromBase64(row.lite.result)) : [];
        assert.equal(here.exitCode, row.lite.exitCode, `${address} ${row.method}: exit code`);
        assert.equal(published(here.stack), published(lite), `${address} ${row.method}: stack`);
        compared++; if (here.exitCode === 0) answered++;
        exits.add(here.exitCode);
      }
    }
    assert(compared >= 50 && answered >= 30, `a corpus worth the name (${compared} compared, ${answered} answered)`);
    assert.equal(engine.requests.filter(row => row.request.kind === 'liteServer.runSmcMethod').length, 0);
    console.log(`getter parity ok: ${compared} get-methods of ${byAddress.size} testnet accounts at masterchain block ${head.seqno} equal the lite server's answers (${answered} exit 0; exit codes ${[...exits].sort((a, b) => a - b).join(', ')})`);
  } finally { await source.close(); }
}

const [mode, ...rest] = process.argv.slice(2);
(mode === '--record' ? record(rest[0], rest[1], rest[2], Number(rest[3] ?? 0)) : replay()).catch(error => { console.error(error); process.exitCode = 1; });

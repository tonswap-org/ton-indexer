import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { Cell, Dictionary, beginCell, loadShardAccount, type DictionaryValue } from '@ton/core';
import Fastify from 'fastify';
import { registerRoutes } from '../api/routes';
import { loadConfig } from '../config';
import type { AccountStateResponse, ChainHead } from '../data/dataSource';
import { FreshReadUnavailableError } from '../data/freshRead';
import { createLiteChainSource } from '../data/liteClientSource';
import { IndexerService } from '../indexerService';
import { MemoryStore } from '../store/memoryStore';
import { loadOpcodes } from '../utils/opcodes';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';
import { fakeChainSource } from './support/fakeChainSource';
import { FakeLiteEngine, masterAnswer, proofBlock, proofMasterchain } from './support/fakeLiteEngine';
import { TEST_TRUST } from './support/signedChain';

/** `code: 'hash'` on a readFresh account call returns `code_hash` instead of `code_boc`: the representation
 * hash of the code root that the full answer carries, from the same proven account state. */
const shardAccount = Cell.fromBoc(readFileSync(join(__dirname, 'fixtures/perps-intermediate-state/predecessor.boc')))[0];
const account = shardAccount.refs[0], address = loadShardAccount(shardAccount.beginParse()).account!.addr;
const raw = address.toRawString();
const storage = loadShardAccount(shardAccount.beginParse()).account!.storage.state;
if (storage.type !== 'active' || !storage.state.code) throw Error('fixture account must be active with code');
const provenCodeHash = storage.state.code.hash().toString('hex');
const logger = { info() {}, debug() {}, error() {}, warn() {} };
const value: DictionaryValue<Cell> = {
  serialize: (cell, builder) => { builder.storeUint(0, 5).storeCoins(0).storeBit(false).storeSlice(cell.beginParse()); },
  parse: slice => slice.asCell(),
};
const accounts = Dictionary.empty(Dictionary.Keys.BigUint(256), value).set(BigInt(`0x${address.hash.toString('hex')}`), shardAccount);
const blockTime = 1_000_000;
const shard = proofBlock(70, blockTime - 1, 0, { accounts: beginCell().storeDict(accounts).storeUint(0, 5).storeCoins(0).storeBit(false).endCell() });
const master = proofMasterchain(100, blockTime, shard);
const head: ChainHead = { workchain: -1, shard: master.id.shard, seqno: master.id.seqno, utime: blockTime,
  rootHashHex: master.id.rootHash.toString('hex'), fileHashHex: master.id.fileHash.toString('hex') };
// Closing a source closes its peers, so each source gets its own.
const newEngine = () => new FakeLiteEngine(async request => {
  if (request.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(master);
  if (request.kind === 'liteServer.getAccountState')
    return { id: master.id, shardblk: shard.id, state: account.toBoc(), proof: shard.proof, shardProof: master.proof };
  throw Error(`unexpected query ${request.kind}`);
});
const metadata = (() => { const runtime = runtimeManifestFixture();
  return { runtime, releaseId: runtime.releaseId, manifestHash: runtime.manifestHash, registryHash: '' }; })();
const serviceFor = (source: ConstructorParameters<typeof IndexerService>[2]) => {
  const config = { ...loadConfig(), network: 'testnet' as const };
  return new IndexerService(config, new MemoryStore(config), source, loadOpcodes(), []);
};

async function sourceHashesTheProvenCodeRoot() {
  const engine = newEngine();
  const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger, engineFactory: () => engine,
    peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }] });
  try {
    const state = await source.getAccountState(raw, { at: head });
    assert.equal(state.codeHash, provenCodeHash, 'the hash is of the code root inside the proven ShardAccount');
    assert.equal(Cell.fromBase64(state.codeBoc!).hash().toString('hex'), state.codeHash, 'and of the code root codeBoc carries');
    const proven = loadShardAccount(Cell.fromBase64(state.shardAccountBoc!).beginParse()).account!.storage.state;
    assert.ok(proven.type === 'active' && proven.state.code!.hash().toString('hex') === state.codeHash);
  } finally { await source.close(); }
}

async function routeReturnsHashFromTheSameRead() {
  const clock = mock.method(Date, 'now', () => blockTime * 1_000 + 500); // the fixture head is current
  const engine = newEngine();
  const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger, engineFactory: () => engine,
    peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }] });
  const app = Fastify({ logger: false });
  registerRoutes(app, { network: 'testnet' }, serviceFor(source), undefined, undefined, undefined, undefined, {}, metadata);
  try {
    const before = engine.requests.filter(row => row.request.kind === 'liteServer.getAccountState').length;
    const response = await app.inject({ method: 'POST', url: '/api/indexer/v1/readFresh',
      payload: { calls: [{ kind: 'account', address: raw, code: 'hash' }, { kind: 'account', address: raw }] } });
    assert.equal(response.statusCode, 200, response.body);
    const [hashed, full] = response.json().results;
    assert.equal(engine.requests.filter(row => row.request.kind === 'liteServer.getAccountState').length, before + 1,
      'both rows come from one proven account read at the batch head');
    assert.equal(hashed.code_hash, provenCodeHash);
    assert.equal(hashed.code_hash, Cell.fromBase64(full.code_boc).hash().toString('hex'), 'the hash is of the code the full answer carries');
    assert.equal('code_boc' in hashed, false, 'a hash row carries no code BOC');
    assert.equal('code_hash' in full, false, 'a default row is unchanged');
    const { code_hash: _hash, ...hashedRest } = hashed, { code_boc: _boc, ...fullRest } = full;
    assert.deepEqual(hashedRest, fullRest, 'every other field is the same observation');
    assert.ok(JSON.stringify(hashed).length < JSON.stringify(full).length, 'the hash row is smaller than the full row');
    for (const code of ['boc', 'HASH', true, null, provenCodeHash]) {
      const refused = await app.inject({ method: 'POST', url: '/api/indexer/v1/readFresh', payload: { calls: [{ kind: 'account', address: raw, code }] } });
      assert.equal(refused.statusCode, 400, `code: ${JSON.stringify(code)} is not an account read option`);
    }
    const getter = await app.inject({ method: 'POST', url: '/api/indexer/v1/readFresh',
      payload: { calls: [{ kind: 'getter', address: raw, method: 'seqno', stack: [], code: 'hash' }] } });
    assert.equal(getter.statusCode, 400, 'code applies to account reads only');
  } finally { await app.close(); await source.close(); clock.mock.restore(); }
}

async function serviceRefusesAMissingOrInconsistentHash() {
  const now = Math.floor(Date.now() / 1_000);
  const live = { ...head, utime: now };
  const boc = beginCell().storeUint(7, 8).endCell().toBoc().toString('base64');
  const stateWith = (patch: Partial<AccountStateResponse>): AccountStateResponse => ({ balance: '1', accountState: 'active',
    codeBoc: boc, codeHash: Cell.fromBase64(boc).hash().toString('hex'), dataBoc: boc, lastTxLt: '5', lastTxHash: Buffer.alloc(32, 1).toString('base64'), ...patch });
  const read = (state: AccountStateResponse) => serviceFor(fakeChainSource({ network: 'testnet',
    read: async calls => ({ head: live, results: calls.map(call => ({ kind: 'account' as const, address: call.address, state })) }) }))
    .readFresh([{ kind: 'account', address: raw, code: 'hash' }]);
  const ok = await read(stateWith({}));
  assert.equal(ok.results[0].kind === 'account' && ok.results[0].code_hash, Cell.fromBase64(boc).hash().toString('hex'));
  const absent = await read(stateWith({ accountState: 'uninitialized', codeBoc: null, codeHash: null, dataBoc: null, lastTxLt: undefined, lastTxHash: undefined }));
  assert.equal(absent.results[0].kind === 'account' && absent.results[0].code_hash, null, 'an account without code has a null hash');
  for (const codeHash of [undefined, null, 'A'.repeat(64), 'ab', '']) {
    await assert.rejects(read(stateWith({ codeHash })), FreshReadUnavailableError, `a source hash ${JSON.stringify(codeHash)} beside code is refused, never recomputed`);
  }
  for (const codeHash of [undefined, Cell.fromBase64(boc).hash().toString('hex')]) {
    await assert.rejects(read(stateWith({ accountState: 'uninitialized', codeBoc: null, codeHash, dataBoc: null, lastTxLt: undefined, lastTxHash: undefined })),
      FreshReadUnavailableError, `a source hash ${JSON.stringify(codeHash)} without code is refused`);
  }
}

async function main() {
  await sourceHashesTheProvenCodeRoot(); await routeReturnsHashFromTheSameRead(); await serviceRefusesAMissingOrInconsistentHash();
  console.log('fresh read code hash: proven code root, same read as the full answer, strict request option and refusal without a source hash passed');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

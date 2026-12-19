import assert from 'node:assert/strict';
import { Address, beginCell, Cell, CellType, Dictionary, serializeTuple, type TupleItem } from '@ton/core';
import { Executor } from '@ton/sandbox';
import { createLiteChainSource } from '../data/liteClientSource';
import { ChainReadError } from '../data/dataSource';
import { getterMethodId, INACTIVE_ACCOUNT_EXIT_CODE, LITE_GETTER_GAS_LIMIT, LocalGetterUnavailableError, runProvenGetter } from '../data/localGetter';
import { FakeLiteEngine } from './support/fakeLiteEngine';
import { constantGetterCode, GETTER_CONFIG, getterWorld, type GetterWorld } from './support/getterWorld';
import { TEST_TRUST } from './support/signedChain';

const logger = { info() {}, debug() {}, error() {}, warn() {} };
const contract = new Address(0, Buffer.alloc(32, 0x11)), other = new Address(0, Buffer.alloc(32, 0x22));
const looping = new Address(0, Buffer.alloc(32, 0x44)), absent = new Address(0, Buffer.alloc(32, 0x33));
const op = (hex: string) => Buffer.from(hex, 'hex');
/** DROP the method id; NOW; BALANCE FIRST; MYADDR; MYCODE HASHCU; 8 CONFIGOPTPARAM HASHCU: what a getter can read of
 * its context besides the fee configuration derived from it. */
const contextCode = beginCell().storeBuffer(Buffer.concat([op('30'), op('f823'), op('f827'), op('6f10'), op('f828'), op('f82a'), op('f900'),
  op('78'), op('f833'), op('f900')])).endCell();
/** `1000 0 GETGASFEE`: the price of 1000 gas in the basechain, from the configuration tuple the emulator derives. */
const feeCode = beginCell().storeBuffer(Buffer.concat([op('30'), op('8103e8'), op('70'), op('f836')])).endCell();
/** DROP; AGAIN over an empty body (`PUSHCONT {}` then `AGAIN`): runs until the gas limit stops it. */
const loopCode = beginCell().storeBuffer(Buffer.concat([op('30'), op('90'), op('ea')])).endCell();

const sourceFor = (engine: FakeLiteEngine) => createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, logger,
  peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }], engineFactory: () => engine });
const count = (engine: FakeLiteEngine, kind: string) => engine.requests.filter(row => row.request.kind === kind).length;
const unavailable = (error: unknown) => error instanceof ChainReadError && error.code === 'upstream_unavailable';
const honestly = (world: GetterWorld) => async (request: any) => {
  const answer = world.answer(request);
  if (answer === undefined) throw new Error(`unexpected ${request.kind}`);
  return answer;
};

async function contextIsTheLiteServers() {
  // The shard block holding the account is older than the masterchain head: a lite server runs the getter at the
  // shard state's time, not the head's.
  const world = getterWorld({ accounts: [{ address: contract, code: contextCode, balance: 123_456_789n }, { address: other, code: feeCode },
    { address: looping, code: loopCode }], utime: 1_700_000_100, shardUtime: 1_700_000_090 });
  // A lying server: every runSmcMethod answer is a forgery the source must never ask for.
  const engine = new FakeLiteEngine(async request => request.kind === 'liteServer.runSmcMethod'
    ? { id: request.id, shardblk: world.shard.id, exitCode: 0, result: serializeTuple([{ type: 'int', value: 666n }]).toBoc() }
    : honestly(world)(request));
  const source = sourceFor(engine);
  try {
    const { exitCode, stack } = await source.runGetMethod(contract.toRawString(), 'context', [], { at: world.head });
    assert.equal(exitCode, 0);
    const config = Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(), GETTER_CONFIG);
    const [now, balance, myself, codeHash, param8] = stack as [TupleItem, TupleItem, TupleItem, TupleItem, TupleItem];
    assert.deepEqual(now, { type: 'int', value: 1_700_000_090n }, 'now is the generation time of the shard state holding the account');
    assert.deepEqual(balance, { type: 'int', value: 123_456_789n }, 'balance is the proven account balance');
    assert.equal(myself.type === 'slice' && myself.cell.beginParse().loadAddress().equals(contract), true, 'own address is the account');
    assert.deepEqual(codeHash, { type: 'int', value: BigInt(`0x${contextCode.hash().toString('hex')}`) }, 'code is the proven code');
    assert.deepEqual(param8, { type: 'int', value: BigInt(`0x${config.get(8)!.hash().toString('hex')}`) }, 'configuration is the proven one of the block');
    const fee = await source.runGetMethod(other.toRawString(), 'fee', [], { at: world.head });
    assert.equal(fee.exitCode, 0); assert.equal(fee.stack[0].type === 'int' && fee.stack[0].value > 0n, true, 'fee instructions read the derived configuration tuple');
    const loop = await source.runGetMethod(looping.toRawString(), 'spin', [], { at: world.head });
    assert.equal(loop.exitCode, -14, 'an endless getter runs out of the lite server\'s gas, as there');
    const missing = await source.runGetMethod(absent.toRawString(), 'context', [], { at: world.head });
    assert.deepEqual(missing, { exitCode: INACTIVE_ACCOUNT_EXIT_CODE, stack: [] }, 'an absent account answers as a lite server does');
    assert.equal(count(engine, 'liteServer.runSmcMethod'), 0, 'no lite server is asked to run a getter');
    assert.equal(count(engine, 'liteServer.getConfigAll'), 1, 'one configuration proof serves every getter of the key-block epoch');
  } finally { await source.close(); }
}

async function forgeriesAreRefused() {
  const world = getterWorld({ accounts: [{ address: contract, code: constantGetterCode([{ type: 'int', value: 1n }]) }] });
  const lying = getterWorld({ accounts: [{ address: contract, code: constantGetterCode([{ type: 'int', value: 2n }]) }], seqno: 99, utime: 1_700_000_050 });
  for (const forge of ['account-bytes', 'config'] as const) {
    const engine = new FakeLiteEngine(async request => {
      // Another state's account bytes under the honest proof; or another block's configuration proof.
      if (forge === 'account-bytes' && request.kind === 'liteServer.getAccountState')
        return { ...await honestly(world)(request) as object, state: (lying.answer({ ...request, id: lying.master.id }) as { state: Buffer }).state };
      if (forge === 'config' && request.kind === 'liteServer.getConfigAll') return { ...lying.answer({ ...request, id: lying.master.id }) as object, id: world.master.id };
      return honestly(world)(request);
    });
    const source = sourceFor(engine);
    try { await assert.rejects(source.runGetMethod(contract.toRawString(), 'value', [], { at: world.head }), `forged ${forge} is refused`); }
    finally { await source.close(); }
  }
  // An unproven head label is never read at.
  const engine = new FakeLiteEngine(honestly(world));
  const source = sourceFor(engine);
  try {
    await assert.rejects(source.runGetMethod(contract.toRawString(), 'value', [], { at: { ...world.head, rootHashHex: 'c'.repeat(64) } }));
    assert.equal(count(engine, 'liteServer.getAccountState'), 0);
  } finally { await source.close(); }
}

async function librariesAreTakenByHash() {
  const library = constantGetterCode([{ type: 'int', value: 77n }]);
  const reference = (cell: Cell) => beginCell().storeUint(CellType.Library, 8).storeBuffer(cell.hash()).endCell({ exotic: true });
  const world = getterWorld({ accounts: [{ address: contract, code: reference(library) }] });
  let served = library;
  const engine = new FakeLiteEngine(async request => request.kind === 'liteServer.getLibraries'
    ? { kind: 'liteServer.libraryResult', result: [{ kind: 'liteServer.libraryEntry', hash: library.hash(), data: served.toBoc() }] }
    : honestly(world)(request));
  const source = sourceFor(engine);
  try {
    // A code root that is a library reference (as a jetton wallet whose code lives in a library) runs from the library.
    assert.deepEqual(await source.runGetMethod(contract.toRawString(), 'value', [], { at: world.head }), { exitCode: 0, stack: [{ type: 'int', value: 77n }] });
    served = constantGetterCode([{ type: 'int', value: 78n }]);
    await assert.rejects(source.runGetMethod(contract.toRawString(), 'other', [], { at: world.head }), unavailable, 'a library whose hash differs is refused');
  } finally { await source.close(); }

  // A library the code reaches only while running is reported by the emulator, fetched, and the run repeated.
  const executor = await Executor.create();
  const inner = constantGetterCode([{ type: 'int', value: 5n }]);
  // PUSHREFCONT <library reference> (0x8a), EXECUTE (0xd8): the inner code drops the method id itself.
  const outer = beginCell().storeBuffer(op('8a')).storeRef(reference(inner)).storeBuffer(op('d8')).endCell();
  const holder = getterWorld({ accounts: [{ address: contract, code: outer }] });
  const answer = holder.answer({ kind: 'liteServer.getAccountState', id: holder.master.id, account: { workchain: 0, id: contract.hash } }) as { state: Buffer };
  const shardAccount = beginCell().storeRef(Cell.fromBoc(answer.state)[0]).storeUint(0, 256).storeUint(0, 64).endCell();
  const input = { address: contract, method: 'value', args: [], config: GETTER_CONFIG, account: { shardAccount, genUtime: 1_700_000_000, genLt: 1n } };
  const asked: string[] = [];
  assert.deepEqual(await runProvenGetter(executor, input, async hashes => { asked.push(...hashes.map(hash => hash.toString('hex'))); return [inner]; }),
    { exitCode: 0, stack: [{ type: 'int', value: 5n }] });
  assert.deepEqual(asked, [inner.hash().toString('hex')]);
  await assert.rejects(runProvenGetter(executor, input, async () => []), LocalGetterUnavailableError, 'an unavailable library refuses the read');
}

async function main() {
  assert.equal(getterMethodId('get_wallet_data'), 97026, 'the method id ton-lite-client asks a lite server for');
  assert.equal(LITE_GETTER_GAS_LIMIT, 300_000n);
  await contextIsTheLiteServers();
  await forgeriesAreRefused();
  await librariesAreTakenByHash();
  console.log('local getter ok: lite-server context on proven state, no runSmcMethod, forgeries refused, libraries by hash');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

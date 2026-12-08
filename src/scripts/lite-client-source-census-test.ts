import assert from 'node:assert/strict';
import { Blockchain } from '@ton/sandbox';
import { ChainReadError } from '../data/dataSource';
import { createLiteChainSource } from '../data/liteClientSource';
import { LiteServerAnswerError } from '../data/boundedLiteEngine';
import { FakeLiteEngine } from './support/fakeLiteEngine';

export async function exactReadAdmissionTest() {
  const chain = await Blockchain.create();
  const owner = await chain.treasury('exact-read-admission');
  const [tx] = await chain.getTransactions(owner.address, { limit: 1 });
  const held = { ids: [{ workchain: 0 }], transactions: tx.raw.toBoc() };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const engine = new FakeLiteEngine(async request => {
    assert.equal(request.kind, 'liteServer.getTransactions');
    await gate;
    return held;
  });
  const source = createLiteChainSource({ network: 'testnet',
    peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32, 1) }],
    logger: { info() {}, debug() {}, warn() {}, error() {} }, engineFactory: () => engine });
  const read = (definiteAbsence: boolean, signal?: AbortSignal) => source.getTransactions(owner.address.toRawString(),
    1, String(tx.lt), tx.raw.hash().toString('base64'), { definiteAbsence, signal });
  const code = (name: string) => (error: unknown) => error instanceof ChainReadError && error.code === name;
  try {
    const abort = new AbortController();
    const cancelled = assert.rejects(read(true, abort.signal), code('upstream_timeout'));
    const admitted = Promise.all([read(true), read(true), read(true)]);
    const excess = Promise.allSettled([read(true), read(true)]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(engine.requests.length, 4, 'only four initial exact reads reach a peer');
    assert((await excess).every(r => r.status === 'rejected' && code('upstream_unavailable')(r.reason)));
    const ordinary = read(false);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(engine.requests.length, 4, 'ordinary history waits for capacity on the same peer');
    abort.abort();
    await cancelled;
    const replacement = read(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(engine.requests.length, 5, 'an ordinary history read takes the freed wire slot');
    release();
    for (const page of [...await admitted, await ordinary, await replacement, await read(true)])
      assert.equal(page[0].rawBoc, tx.raw.toBoc().toString('base64'));
    engine.handler = async () => { throw new LiteServerAnswerError(-400, 'lt not in db'); };
    for (let i = 0; i < 6; i++) {
      const before: number = engine.requests.length;
      await assert.rejects(read(true), code('upstream_unavailable'));
      assert.equal(engine.requests.length, before + 2, 'unavailable census releases its slot for the next caller');
    }
  } finally { release(); await source.close(); }
  console.log('Exact-read admission bounds first wire attempts and releases slots after success, abort and unavailable history.');
}
if (require.main === module) exactReadAdmissionTest().catch(error => { console.error(error); process.exitCode = 1; });

import assert from 'node:assert/strict';
import test from 'node:test';
import { Address } from '@ton/core';
import Fastify from 'fastify';
import { registerRoutes } from '../api/routes';
import { loadConfig } from '../config';
import { createLiteChainSource } from '../data/liteClientSource';
import { IndexerService } from '../indexerService';
import { MemoryStore } from '../store/memoryStore';
import { loadOpcodes } from '../utils/opcodes';
import { FakeLiteEngine, masterAnswer } from './support/fakeLiteEngine';
import { constantGetterCode, getterWorld } from './support/getterWorld';
import { TEST_TRUST } from './support/signedChain';

const methods = ['runGetMethod', 'getAddressInformation', 'getAddressBalance'];
const address = '0:' + 'a'.repeat(64);

for (const url of ['/jsonRPC', '/api/v2/jsonRPC']) {
  test(url + ' continues an observation on a worker that recently saw the preceding head', async () => {
    const epoch = Math.floor(Date.now() / 1000);
    // The account's get-method answers with the sequence number of the block whose state it runs on.
    const blocks = [100, 101].map((seqno, i) => getterWorld({ seqno, utime: epoch - 1 + i, shardSeqno: 60 + i, shardUtime: epoch - 3 + i,
      accounts: [{ address: Address.parse(address), code: constantGetterCode([{ type: 'int', value: BigInt(seqno) }]) }] }));
    let tip = 0;
    let elapsedMs = 0;
    const realNow = Date.now;
    Date.now = () => epoch * 1000 + elapsedMs;

    // Both workers reach the same up-to-date peer. Only their process-local
    // observation times differ, as after a load-balanced HTTP handoff.
    function worker() {
      const requests: string[] = [];
      const peer = new FakeLiteEngine(async req => {
        requests.push(req.kind);
        if (req.kind === 'liteServer.getMasterchainInfoExt') return masterAnswer(blocks[tip].master);
        const block = blocks.slice(0, tip + 1).find(b => b.master.id.seqno === req.id.seqno);
        if (!block) throw Error('unavailable sequence');
        if (req.kind === 'liteServer.lookupBlock') return { id: block.master.id, headerProof: block.master.headerProof };
        const answer = block.answer(req);
        if (answer === undefined) throw Error('unexpected query ' + req.kind);
        return answer;
      });
      const source = createLiteChainSource({ network: 'testnet', trust: TEST_TRUST, peers: [{ host: '127.0.0.1', port: 1, publicKey: Buffer.alloc(32) }],
        logger: { info() {}, debug() {}, error() {}, warn() {} }, engineFactory: () => peer });
      const config = loadConfig(), app = Fastify();
      registerRoutes(app, config, new IndexerService(config, new MemoryStore(config), source, loadOpcodes(), []),
        undefined, undefined, undefined, undefined, undefined, undefined, { source });
      const call = (method: string, seqno?: number) => app.inject({ method: 'POST', url, payload: { method, id: 1,
        params: { address, ...(method === 'runGetMethod' ? { method: 'seqno', stack: [] } : {}), ...(seqno === undefined ? {} : { seqno }) } } });
      return { call, requests, close: async () => { await app.close(); await source.close(); } };
    }
    const warm = worker(), starting = worker();
    try {
      const previous = await warm.call('runGetMethod');
      assert.equal(previous.json().result.block_id.seqno, 100);
      tip = 1;
      elapsedMs = 150;
      const observed = await starting.call('runGetMethod');
      assert.equal(observed.statusCode, 200);
      const boundary = observed.json().result.block_id;
      assert.equal(boundary.seqno, 101);
      assert.deepEqual(observed.json().result.stack, [['num', '101']]);
      const before = warm.requests.length;
      const immediate = await Promise.all(methods.map(m => warm.call(m, boundary.seqno)));
      const refreshed = warm.requests.length - before;
      elapsedMs = 1100;
      for (const m of methods) {
        const control = await warm.call(m, boundary.seqno);
        assert.equal(control.statusCode, 200);
        assert.deepEqual(control.json().result.block_id, boundary);
      }
      assert.deepEqual(immediate.map(r => r.statusCode), [200, 200, 200],
        'the peer already has the exact observed block; peer queries during handoff = ' + refreshed);
      for (const reply of immediate) assert.deepEqual(reply.json().result.block_id, boundary);
    } finally {
      Date.now = realNow;
      await Promise.all([warm.close(), starting.close()]);
    }
  });
}

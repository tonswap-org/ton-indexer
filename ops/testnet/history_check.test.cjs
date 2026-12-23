'use strict';
// Offline: original-transaction pages built from sandbox transactions. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { beginCell, storeTransaction, toNano } = require('@ton/core');
const { Blockchain } = require('@ton/sandbox');
const site = require('./site.example.json');
const { configure, validate } = require('./history_check.cjs');

const release = (engine, manifestHash = site.previous.manifestHash) => ({ globalId: -3, manifestHash,
  services: { indexer: site.public.baseUrl }, contracts: { PerpsEngine: { address: engine } } });
const row = (tx) => {
  const cell = beginCell().store(storeTransaction(tx)).endCell();
  return { transaction_id: { lt: String(tx.lt), hash: cell.hash().toString('base64') }, data: cell.toBoc().toString('base64') };
};

test('accepts linked pages to genesis and refuses a gap, a foreign row or a wrong cursor', async () => {
  const chain = await Blockchain.create();
  const engine = await chain.treasury('engine'), payer = await chain.treasury('payer');
  for (let i = 0; i < 3; i++) await payer.send({ to: engine.address, value: toNano('1') });
  const history = (await chain.getTransactions(engine.address)).sort((a, b) => (a.lt < b.lt ? 1 : -1));
  assert(history.length >= 4);
  configure({ ...site, perpsEngine: engine.address.toRawString() }, release(engine.address.toRawString()));
  const rows = history.map(row);
  const result = validate(rows, null, 32);
  assert.deepEqual(result, { first: rows[0].transaction_id, throughGenesis: true });
  assert.deepEqual(validate(rows.slice(0, 2), rows[0].transaction_id, 2).throughGenesis, false);
  assert.throws(() => validate(rows.slice(0, 2), null, 32), /short page/);
  assert.throws(() => validate([rows[0], rows[2]], null, 2));
  assert.throws(() => validate(rows.slice(1), rows[0].transaction_id, 32));
  const foreign = (await chain.getTransactions(payer.address)).map(row);
  assert.throws(() => validate(foreign, null, 32));
  assert.throws(() => validate([{ ...rows[0], transaction_id: { ...rows[0].transaction_id, lt: '1' } }], null, 1));
});

test('binds to either site release and refuses another network, manifest or engine', () => {
  const engine = site.perpsEngine, candidate = site.release.perpsEngine;
  configure(site, release(engine));
  configure(site, release(candidate, site.release.manifestHash));
  for (const changed of [{ ...release(engine), globalId: -239 }, { ...release(engine), manifestHash: '0'.repeat(64) },
    { ...release(engine), services: { indexer: 'https://other.example/api/indexer' } }, release('0:' + '9'.repeat(64)),
    release(candidate), release(engine, site.release.manifestHash)]) {
    assert.throws(() => configure(site, changed));
  }
});

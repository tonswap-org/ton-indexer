import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../config';
import { loadOpcodes } from '../utils/opcodes';
import { classifyTransaction } from '../utils/txClassifier';
import { MemoryStore } from './memoryStore';

test('restoring invalid atomic history amounts leaves the prior snapshot available', () => {
  const owner = '0:' + '1'.repeat(64);
  const store = new MemoryStore(loadConfig());
  const tx = classifyTransaction(owner, {
    hash: Buffer.alloc(32, 1).toString('base64'), lt: '1', utime: 1, success: true,
    inMessage: { destination: owner, value: '900719925474099312345' }, outMessages: [],
  }, loadOpcodes());
  store.addTransactions(owner, [tx]);
  const saved = store.exportSnapshot();
  store.importSnapshot(saved);
  for (const value of [1.25, '-1', '01']) {
    const malformed = structuredClone(saved);
    Object.assign(malformed.entries[0].txs[0].inMessage!, { value });
    assert.throws(() => store.importSnapshot(malformed), 'a malformed retained coin value must fail the import');
    assert.equal(store.get(owner)!.txs[0].inMessage!.value, '900719925474099312345');
  }
});

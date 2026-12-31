import assert from 'node:assert/strict';
import { Address, TonClient4 } from 'ton';

// Exercise the SDK's actual Axios adapter and Zod response schemas without contacting a node.
async function main() {
  const block = { seqno: 42, workchain: -1, shard: '0', rootHash: 'root', fileHash: 'file' };
  const latest = { last: block, init: block, stateRootHash: 'state', now: 123 };
  const address = new Address(0, Buffer.alloc(32));
  const account = address.toString();
  const tx = {
    address: account, lt: '2', hash: 'hash', prevTransaction: { lt: '1', hash: 'prev' },
    time: 123, outMessagesCount: 0, oldStatus: 'active', newStatus: 'active', fees: '0',
    update: { oldHash: 'old', newHash: 'new' }, inMessage: null, outMessages: [],
    parsed: {
      seqno: 1, body: null, status: 'success', dest: null, kind: 'in',
      amount: '2', resolvedAddress: account, bounced: false, mentioned: [],
    },
    operation: { address: account, items: [], op: { type: 'deposit', options: { memo: 'receipt' } } },
  };
  let data: unknown = latest;
  const client = new TonClient4({
    endpoint: 'https://fixture.invalid',
    httpAdapter: async config => ({ data, status: 200, statusText: 'OK', headers: {}, config }),
  });
  assert.equal((await client.getLastBlock()).last.seqno, 42);
  data = { ...latest, now: 'invalid' };
  await assert.rejects(client.getLastBlock(), /response/i);

  const history = () => client.getAccountTransactionsParsed(address, 2n, Buffer.alloc(32), 1);
  data = { blocks: [block], transactions: [tx] };
  assert.deepEqual((await history()).transactions, [tx]);
  data = { blocks: [block], transactions: [{ ...tx, fees: 3 }] };
  await assert.rejects(history(), /response/i);
  data = { blocks: [block], transactions: [{ ...tx, operation: {
    ...tx.operation, op: { type: 'deposit', options: { memo: 123 } },
  } }] };
  await assert.rejects(history(), /response/i);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerRoutes } from '../api/routes';
import type { IndexerService } from '../indexerService';

test('numbered and cursor history pages expose exact atomic amounts with one spelling', async () => {
  const exact = '900719925474099312345';
  const txs = [
    { kind: 'swap', inValue: '0', inMessage: { value: '0' }, outMessages: [{ value: exact }],
      detail: { kind: 'swap', payAmount: exact, minimumReceiveAmount: '3', twapSlice: 2, twapTotal: 9 },
      actions: [{ kind: 'swap', amountIn: exact, minOut: '3', twapSlice: 2, twapTotal: 9 }] },
    { kind: 'lp_deposit', detail: { kind: 'lp', amountA: exact, amountB: '2' },
      actions: [{ kind: 'lp_deposit', amountA: exact, amountB: '2', lpMinted: '3', minLpOut: '1' }] },
    { kind: 'lp_withdraw', detail: { kind: 'lp' }, actions: [{ kind: 'lp_withdraw', lpBurned: '7' }] },
    { kind: 'swap', detail: { kind: 'swap', receiveAmount: exact }, actions: [{ kind: 'swap', amountOut: exact }] },
    { kind: 'transfer', detail: { kind: 'mint', inputAmount: '4', outputAmount: '9' }, actions: [] },
    { kind: 'transfer', detail: { kind: 'transfer', amount: '0' }, actions: [{ kind: 'transfer', amount: '0' }] },
  ];
  const page = { page: 1, txs };
  const app = Fastify();
  registerRoutes(app, { network: 'localnet' }, {
    getTransactions: async () => page, getTransactionsByCursor: async () => page,
  } as unknown as IndexerService);
  try {
    const hash = encodeURIComponent(Buffer.alloc(32, 1).toString('base64'));
    const path = '/api/indexer/v1/accounts/0:' + '1'.repeat(64) + '/txs';
    for (const query of ['?page=1', '?cursor_lt=1&cursor_hash=' + hash]) {
      const res = await app.inject(path + query);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { page: 1, txs: [
        { kind: 'swap', inValueRaw: '0', inMessage: { valueRaw: '0' }, outMessages: [{ valueRaw: exact }],
          detail: { kind: 'swap', payAmountRaw: exact, minimumReceiveAmountRaw: '3' },
          actions: [{ kind: 'swap', amountInRaw: exact, minOutRaw: '3' }] },
        { kind: 'lp_deposit', detail: { kind: 'lp', amountARaw: exact, amountBRaw: '2' },
          actions: [{ kind: 'lp_deposit', amountARaw: exact, amountBRaw: '2', lpMintedRaw: '3', minLpOutRaw: '1' }] },
        { kind: 'lp_withdraw', detail: { kind: 'lp' }, actions: [{ kind: 'lp_withdraw', lpBurnedRaw: '7' }] },
        { kind: 'swap', detail: { kind: 'swap', receiveAmountRaw: exact }, actions: [{ kind: 'swap', amountOutRaw: exact }] },
        { kind: 'transfer', detail: { kind: 'mint', inputAmountRaw: '4', outputAmountRaw: '9' }, actions: [] },
        { kind: 'transfer', detail: { kind: 'transfer', amountRaw: '0' }, actions: [{ kind: 'transfer', amountRaw: '0' }] },
      ] });
    }
    assert.equal(txs[0].inValue, '0', 'serializing a cached page preserves its source');
  } finally { await app.close(); }
});

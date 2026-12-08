import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Address, beginCell, type Cell } from '@ton/core';
import { loadConfig } from '../config';
import { decodeSwap, encodeSwap, nativeLiqAddBody } from '../ledger/currentDlmmState';
import type { IndexedTx, MessageSummary, TxAction } from '../models';
import { loadOpcodes, OPCODES } from '../utils/opcodes';
import { classifyTransaction } from '../utils/txClassifier';
import { MemoryStore } from './memoryStore';

const owner = Address.parseRaw('0:' + '1'.repeat(64));
const recipient = Address.parseRaw('0:' + '2'.repeat(64));
const wallet = Address.parseRaw('0:' + '3'.repeat(64));
const root = Address.parseRaw('0:' + '4'.repeat(64));

function jettonRequest(payload: Cell, destination = recipient, amount = 17n): MessageSummary {
  const body = beginCell().storeUint(OPCODES.JETTON_TRANSFER, 32).storeUint(1, 64)
    .storeCoins(amount).storeAddress(destination).storeAddress(owner).storeMaybeRef(null)
    .storeCoins(1n).storeBit(true).storeRef(payload).endCell();
  return { source: owner.toString(), destination: wallet.toString(), op: OPCODES.JETTON_TRANSFER,
    value: '50000000', body: body.toBoc().toString('base64') };
}

function savedTransfer(outputs: MessageSummary[]): IndexedTx {
  // The retained decoder recognized TEP-74 transfers before it recognized the forward operation.
  const opcodes = loadOpcodes();
  opcodes.swap.clear();
  opcodes.lpDeposit.clear();
  const tx = classifyTransaction(owner.toRawString(), {
    lt: '1', hash: Buffer.alloc(32, 7).toString('base64'), utime: 1, success: true,
    inMessage: { op: 0x7369676e, destination: owner.toString() }, outMessages: outputs,
  }, opcodes);
  assert.equal(tx.kind, 'transfer');
  return tx;
}

function restore(tx: IndexedTx) {
  const store = new MemoryStore(loadConfig());
  store.importSnapshot({ version: 1, createdAt: 1, entries: [{ address: tx.address, txs: [tx],
    stats: { txCount: 1, totalPagesMin: 1, historyComplete: false, lastRequestAt: 1 } }] });
  return store.get(tx.address)!.txs[0];
}

test('a malformed forwarded swap payload preserves a known jetton transfer on restore', () => {
  const tagOnly = beginCell().storeUint(OPCODES.SWAP, 32).endCell();
  assert.equal(decodeSwap(tagOnly), null);
  const tx = savedTransfer([jettonRequest(tagOnly)]);
  const transfer = tx.actions[0];
  assert(transfer.kind === 'transfer');
  transfer.asset = { kind: 'jetton', master: root.toRawString(), wallet: wallet.toRawString(), decimals: 6 };
  const restored = restore(tx);
  assert.equal(restored.kind, 'transfer');
  assert.deepEqual(restored.actions, tx.actions);
});

test('recognizing a swap in a signed wallet batch preserves its separate native payment', () => {
  const swap = encodeSwap({ minOut: 1n, deadline: 200, recipient: owner, refundTo: owner,
    notifyOrigin: false, fwdGram: 0n, refundFwdGram: 0n, fwdPayload: null });
  const payment: MessageSummary = { source: owner.toString(), destination: root.toString(), op: 0, value: '23' };
  const tx = savedTransfer([jettonRequest(swap), payment]);
  const native = (action: TxAction) => action.kind === 'transfer' && action.asset.kind === 'ton';
  const expected = tx.actions.filter(native);
  assert.equal(expected.length, 1);
  const restored = restore(tx);
  assert.deepEqual(restored.actions.filter(native), expected);
  assert.equal(restored.kind, 'swap');
});

test('restoring independent liquidity requests never combines amounts across pools', () => {
  const otherPool = Address.parseRaw('0:' + '5'.repeat(64));
  const first = nativeLiqAddBody(owner.toRawString(), 3, 17n, 1n);
  const second = nativeLiqAddBody(owner.toRawString(), 8, 29n, 1n);
  const tx = savedTransfer([jettonRequest(first), jettonRequest(second, otherPool, 29n)]);
  assert.equal(tx.actions.length, 2);
  const restored = restore(tx);
  const destinations = restored.actions.map(action => {
    if (action.kind === 'lp_deposit' && action.pool) {
      assert.equal(action.amountB, undefined, 'another pool cannot supply the second side of this deposit');
      return [Address.parse(action.pool).toRawString(), action.amountA];
    }
    if (action.kind === 'transfer' && action.to) return [Address.parse(action.to).toRawString(), action.amount];
    assert.fail('each independently addressed request must retain its destination and amount');
  });
  assert.deepEqual(destinations, [[recipient.toRawString(), '17'], [otherPool.toRawString(), '29']]);
});

test('a pool withdrawal with query ID zero remains a withdrawal on classification and restore', () => {
  const row = beginCell().storeInt(3, 32).storeUint(7n, 256).storeMaybeRef(null).endCell();
  for (const queryId of [1n, 0n]) {
    const body = beginCell().storeUint(OPCODES.LIQ_REMOVE, 32).storeUint(queryId, 64)
      .storeAddress(owner).storeUint(0xffffffff, 32).storeCoins(0n).storeCoins(0n)
      .storeUint(1, 3).storeRef(row).endCell();
    const message = { source: owner.toString(), destination: recipient.toString(),
      op: OPCODES.LIQ_REMOVE, value: '1000000000', body: body.toBoc().toString('base64') };
    const fresh = classifyTransaction(owner.toRawString(), {
      lt: '1', hash: Buffer.alloc(32, 7).toString('base64'), utime: 1, success: true,
      inMessage: { op: 0x7369676e, destination: owner.toString() }, outMessages: [message],
    }, loadOpcodes());
    const stored: IndexedTx = structuredClone(fresh);
    stored.kind = 'lp_withdraw';
    stored.actions = [{ kind: 'lp_withdraw', pool: recipient.toString() }];
    stored.ui = { ...stored.ui, txType: 'LP Withdraw', kind: stored.kind, actions: stored.actions, detail: { kind: 'lp' } };
    assert.deepEqual([fresh.kind, restore(stored).kind], ['lp_withdraw', 'lp_withdraw'], 'query ID ' + queryId);
  }
});

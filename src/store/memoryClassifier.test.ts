import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Address, beginCell, type Cell } from '@ton/core';
import { loadConfig } from '../config';
import { encodeSwap, nativeLiqAddBody } from '../ledger/currentDlmmState';
import { loadOpcodes } from '../utils/opcodes';
import { classifyTransaction } from '../utils/txClassifier';
import { MemoryStore } from './memoryStore';

const owner = Address.parseRaw('0:' + '1'.repeat(64));
const pool = Address.parseRaw('0:' + '2'.repeat(64));
const swap = encodeSwap({ minOut: 4n, deadline: 200, recipient: owner, refundTo: owner,
  notifyOrigin: false, fwdGram: 0n, refundFwdGram: 0n, fwdPayload: null });

function notification(payload: Cell, query: bigint) {
  const body = beginCell().storeUint(0x7362d09c, 32).storeUint(query, 64)
    .storeCoins(7n).storeAddress(owner).storeBit(true).storeRef(payload).endCell();
  return classifyTransaction(pool.toRawString(), {
    lt: '1', hash: Buffer.alloc(32, 1).toString('base64'), utime: 1, success: true,
    outMessages: [], inMessage: { destination: pool.toString(), op: 0x7362d09c, body: body.toBoc().toString('base64') },
  }, loadOpcodes());
}

test('reserved query bits do not establish a TWAP slice or total', () => {
  const query = (0xd2n << 56n) | (2n << 54n) | (3n << 49n) | (7n << 44n);
  const tx = notification(swap, query);
  assert.equal(tx.kind, 'swap');
  for (const summary of [tx.ui.detail, tx.actions[0]]) {
    assert.equal('twapSlice' in summary, false);
    assert.equal('twapTotal' in summary, false);
  }
});

test('snapshot import classifies swap and liquidity notifications from their stored bodies', () => {
  for (const payload of [swap, nativeLiqAddBody(owner.toRawString(), -1, 7n, 4n)]) {
    const fresh = notification(payload, 9n);
    const stale = structuredClone(fresh);
    stale.kind = 'transfer';
    stale.actions = [{ kind: 'transfer', asset: { kind: 'jetton', master: 'unknown' }, amount: '7' }];
    stale.ui = { ...stale.ui, kind: 'transfer', actions: stale.actions, txType: 'Transfer',
      detail: { kind: 'transfer', asset: 'jetton', amount: '7' }, status: 'pending', reason: 'stored status' };
    const store = new MemoryStore(loadConfig());
    store.importSnapshot({ version: 1, createdAt: 1, entries: [{ address: stale.address, txs: [stale],
      stats: { txCount: 1, totalPagesMin: 1, historyComplete: false, lastRequestAt: 1 } }] });
    const restored = store.get(stale.address)!.txs[0];
    assert.equal(restored.kind, fresh.kind);
    assert.deepEqual(restored.actions, fresh.actions);
    assert.deepEqual(restored.ui, { ...fresh.ui, status: 'pending', reason: 'stored status' });
  }
});

test('snapshot import refuses incomplete summaries before they can reach a history page', () => {
  const stored = notification(swap, 1n);
  const store = new MemoryStore(loadConfig());
  const snapshot = (tx: typeof stored) => ({ version: 1 as const, createdAt: 1,
    entries: [{ address: tx.address, txs: [tx], stats: { txCount: 1, totalPagesMin: 1, historyComplete: false, lastRequestAt: 1 } }] });
  store.importSnapshot(snapshot(stored));
  for (const invalid of [
    { ...stored, ui: { ...stored.ui, detail: null } },
    { ...stored, actions: [null] },
    { ...stored, actions: [{ kind: 'transfer' }] },
    { ...stored, outMessages: [null] },
  ]) {
    assert.throws(() => store.importSnapshot(snapshot(invalid as unknown as typeof stored)), /Invalid transaction/);
    assert.deepEqual(store.get(stored.address)!.txs[0], stored);
  }
});

test('a newly recognized product operation supersedes an enriched transfer or a stale product kind', () => {
  const fresh = notification(swap, 3n);
  for (const kind of ['transfer', 'lp_deposit'] as const) {
    const stale = structuredClone(fresh);
    stale.kind = kind;
    stale.actions = kind === 'transfer'
      ? [{ kind, asset: { kind: 'jetton', master: owner.toRawString(), decimals: 6 }, amount: '7' }]
      : [{ kind, amountA: '7' }];
    stale.ui = { ...stale.ui, kind, actions: stale.actions,
      detail: kind === 'transfer' ? { kind, amount: '7' } : { kind: 'lp', amountA: '7' } };
    const store = new MemoryStore(loadConfig());
    store.importSnapshot({ version: 1, createdAt: 1, entries: [{ address: stale.address, txs: [stale],
      stats: { txCount: 1, totalPagesMin: 1, historyComplete: false, lastRequestAt: 1 } }] });
    assert.deepEqual(store.get(stale.address)!.txs[0], fresh);
  }
});

test('all persisted coin fields are checked before replacing any account', () => {
  const store = new MemoryStore(loadConfig());
  const stored = notification(swap, 1n);
  store.addTransactions(stored.address, [stored]);
  const original = store.exportSnapshot().entries;
  const invalid = [
    { totalFeesRaw: '01' },
    { inMessage: { forwardFeeRaw: -1 } },
    { outMessages: [{ value: '1e6' }] },
    { ui: { ...stored.ui, inValue: '-1' } },
    { ui: { ...stored.ui, detail: { kind: 'swap', payAmount: 1.25 } } },
    { ui: { ...stored.ui, detail: { kind: 'swap', payAmountRaw: '7' } } },
    { actions: [{ kind: 'lp_deposit', minLpOut: ' 0' }] },
    { ui: { ...stored.ui, actions: [{ kind: 'lp_withdraw', lpBurned: null }] } },
  ];
  for (const fields of invalid) {
    const next = structuredClone(original);
    next[0].txs.push({ ...stored, lt: '2', ...fields } as typeof stored);
    assert.throws(() => store.importSnapshot({ version: 1, createdAt: 1, entries: next }), /Invalid transaction/);
    assert.deepEqual(store.exportSnapshot().entries, original);
  }
});

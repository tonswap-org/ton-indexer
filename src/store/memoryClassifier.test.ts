import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Address, beginCell, Cell } from '@ton/core';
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

function request(wallet: Address, payload: Cell, amount: bigint, destination: Address) {
  return {
    source: owner.toString(), destination: wallet.toString(), op: 0x0f8a7ea5,
    body: beginCell().storeUint(0x0f8a7ea5, 32).storeUint(11n, 64).storeCoins(amount)
      .storeAddress(destination).storeAddress(owner).storeMaybeRef(null).storeCoins(1n)
      .storeBit(true).storeRef(payload).endCell().toBoc().toString('base64'),
  };
}

test('fresh and restored wallet batches preserve each product request and unrelated token metadata', () => {
  const target = Address.parseRaw('0:' + '3'.repeat(64));
  const wallet = Address.parseRaw('0:' + '4'.repeat(64));
  const token = Address.parseRaw('0:' + '5'.repeat(64));
  const raw = { lt: '1', hash: Buffer.alloc(32, 1).toString('base64'), utime: 1, success: true,
    inMessage: { op: 0x7369676e, destination: owner.toString() },
    outMessages: [request(wallet, swap, 5n, pool), request(wallet, Cell.EMPTY, 11n, target), request(wallet, swap, 7n, target)] };
  const fresh = classifyTransaction(owner.toRawString(), raw, loadOpcodes());
  assert.deepEqual(fresh.actions.map(a => a.kind), ['swap', 'transfer', 'swap']);
  const older = loadOpcodes();
  older.swap.clear();
  const stored = classifyTransaction(owner.toRawString(), raw, older);
  const transfer = stored.actions[1];
  assert(transfer.kind === 'transfer');
  transfer.asset = { kind: 'jetton', wallet: wallet.toRawString(), master: token.toRawString(), decimals: 6 };
  const store = new MemoryStore(loadConfig());
  store.addTransactions(stored.address, [stored]);
  store.importSnapshot(store.exportSnapshot());
  const restored = store.get(stored.address)!.txs[0];
  assert.deepEqual(restored.actions, [fresh.actions[0], transfer, fresh.actions[2]]);
  assert.deepEqual(restored.ui.actions, restored.actions);
});

test('restore checks a stored product summary against its original request even when the kind agrees', () => {
  const fresh = notification(swap, 9n);
  const stale = structuredClone(fresh);
  const action = stale.actions[0];
  assert(action.kind === 'swap' && stale.ui.detail.kind === 'swap');
  action.amountIn = '83';
  stale.ui.detail.payAmount = '83';
  const store = new MemoryStore(loadConfig());
  store.addTransactions(stale.address, [stale]);
  store.importSnapshot(store.exportSnapshot());
  assert.deepEqual(store.get(stale.address)!.txs[0], fresh);
});

test('restore rebuilds every signed payment when the retained transfer has asset metadata', () => {
  const wallet = Address.parseRaw('0:' + '4'.repeat(64));
  const payment = request(wallet, Cell.EMPTY, 11n, pool);
  const raw = { lt: '1', hash: Buffer.alloc(32, 1).toString('base64'), utime: 1, success: true,
    inMessage: { op: 0x7369676e, destination: owner.toString() }, outMessages: [payment] };
  const stored = classifyTransaction(owner.toRawString(), raw, loadOpcodes());
  const known = stored.actions[0];
  assert(known.kind === 'transfer');
  known.asset = { kind: 'jetton', master: pool.toRawString(), wallet: wallet.toRawString(), decimals: 6 };
  stored.outMessages.push({ op: 0, value: '23', source: owner.toString(), destination: pool.toString() },
    request(wallet, Cell.EMPTY, 12n, pool));
  const store = new MemoryStore(loadConfig());
  store.addTransactions(stored.address, [stored]);
  store.importSnapshot(store.exportSnapshot());
  const restored = store.get(stored.address)!.txs[0];
  assert.deepEqual(restored.actions.map(a => a.kind === 'transfer' && a.amount), ['11', '23', '12']);
  assert.deepEqual(restored.actions[0], known);
  assert.deepEqual(restored.ui.detail, { kind: 'transfer', asset: undefined, amount: undefined });
});

test('restore binds walletless token metadata only when the original wallet is unambiguous', () => {
  const first = Address.parseRaw('0:' + '4'.repeat(64));
  const second = Address.parseRaw('0:' + '5'.repeat(64));
  const payment = request(first, Cell.EMPTY, 11n, pool);
  for (const wallets of [[first], [first, second]]) {
    const stored = classifyTransaction(owner.toRawString(), { lt: '1', hash: Buffer.alloc(32, 1).toString('base64'),
      utime: 1, success: true, inMessage: { op: 0x7369676e, destination: owner.toString() },
      outMessages: [payment] }, loadOpcodes());
    const known = stored.actions[0];
    assert(known.kind === 'transfer');
    known.asset = { kind: 'jetton', master: pool.toRawString(), decimals: 6 };
    stored.outMessages = [...wallets.map(w => request(w, Cell.EMPTY, 11n, pool)), request(first, swap, 7n, pool)];
    const store = new MemoryStore(loadConfig());
    store.addTransactions(stored.address, [stored]);
    store.importSnapshot(store.exportSnapshot());
    const restored = store.get(stored.address)!.txs[0];
    assert.deepEqual(restored.actions.slice(0,-1).map(a => a.kind === 'transfer' && a.asset),
      wallets.map(() => wallets.length === 1 ? known.asset : { kind: 'jetton', master: 'unknown' }));
  }
});

test('liquidity instructions must account for the entire positive contribution', () => {
  const row = nativeLiqAddBody(owner.toRawString(), -1, 6n, 1n);
  const seed = beginCell().storeUint(0x4c515341, 32).storeAddress(owner).storeBit(false).storeRef(row).endCell();
  for (const payload of [row, seed]) {
    const tx = notification(payload, 9n);
    assert.equal(tx.kind, 'transfer');
    assert.deepEqual(tx.actions.map(a => a.kind === 'transfer' && a.amount), ['7']);
  }
});

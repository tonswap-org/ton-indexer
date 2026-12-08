
import assert from 'node:assert/strict';
import { Address, beginCell, Cell } from '@ton/core';
import {RawTransaction} from '../data/dataSource';
import { evaluateTransactionStatus } from '../data/transactionEvidence';
import { decodeNativeLiqRemove, encodeSwap, nativeLiqAddBody } from '../ledger/currentDlmmState';
import { loadOpcodes } from '../utils/opcodes';
import { classifyTransaction, refreshStoredTransfer } from '../utils/txClassifier';

const opcodes = loadOpcodes();
const account = Address.parseRaw(`0:${'1'.repeat(64)}`);
const counterparty = Address.parseRaw(`0:${'2'.repeat(64)}`);
const pool = Address.parseRaw(`0:${'3'.repeat(64)}`);
const decoy = Address.parseRaw(`0:${'6'.repeat(64)}`);

const makeRawTransaction = (overrides: Partial<RawTransaction>): RawTransaction => ({
  lt: '1',
  hash: Buffer.alloc(32, 1).toString('base64'),
  utime: 1,
  success: true,
  status: 'success',
  outMessages: [],
  ...overrides,
});

// TEP-74 transfer_notification: query_id, amount, sender, forward_payload (Either Cell ^Cell).
const notification = (sender: Address, amount: bigint, forward: Cell) => beginCell()
  .storeUint(0x7362d09c, 32).storeUint(9n, 64).storeCoins(amount).storeAddress(sender).storeBit(true).storeRef(forward)
  .endCell().toBoc({ idx: false }).toString('base64');
const poolNotified = (body: string) => classifyTransaction(pool.toRawString(), makeRawTransaction({
  inMessage: { source: counterparty.toString(), destination: pool.toString(), value: '1', op: 0x7362d09c, body },
}), opcodes);

const testDepositNotificationLayout = () => {
  const owner = Address.parseRaw(`0:${'4'.repeat(64)}`);
  const payer = Address.parseRaw(`0:${'5'.repeat(64)}`);
  const deposit = (indexed: ReturnType<typeof poolNotified>) => {
    assert.equal(indexed.kind, 'lp_deposit');
    const action = indexed.actions[0];
    assert.equal(action?.kind, 'lp_deposit');
    return action?.kind === 'lp_deposit' ? action : assert.fail('deposit action');
  };
  const add = nativeLiqAddBody(owner.toRawString(), -7, 555n, 123n);
  const direct = deposit(poolNotified(notification(owner, 555n, add)));
  assert.deepEqual([direct.amountA, direct.binId, direct.minLpOut], ['555', -7, '123']);
  assert.ok(direct.owner && Address.parse(direct.owner).equals(owner));
  assert.ok(direct.pool && Address.parse(direct.pool).equals(pool));

  // A seed deposit (LiqSeedAdd: payer, retain, ^LiqAdd) credits the wrapped LiqAdd's owner, not its payer.
  const seed = beginCell().storeUint(0x4c515341, 32).storeAddress(payer).storeBit(false).storeRef(add).endCell();
  const seeded = deposit(poolNotified(notification(payer, 555n, seed)));
  assert.deepEqual([seeded.binId, seeded.minLpOut], [-7, '123']);
  assert.ok(seeded.owner && Address.parse(seeded.owner).equals(owner));

  // The notification still names its sender and amount when the nested row count is invalid.
  const twoRows = beginCell().storeUint(0x4c514133, 32).storeAddress(owner).storeBit(true).storeUint(2, 3).storeRef(add.refs[0]).endCell();
  const refused = poolNotified(notification(payer, 556n, twoRows));
  assert.equal(refused.kind, 'transfer');
  assert.equal(refused.actions.length, 1);
  const payment = refused.actions[0];
  assert(payment.kind === 'transfer' && payment.asset.kind === 'jetton');
  assert.equal(payment.amount, '556');
  assert.ok(payment.from && Address.parse(payment.from).equals(payer));
};

const testCanonicalTransferDirection = () => {
  const indexed = classifyTransaction(
    account.toRawString(),
    makeRawTransaction({
      inMessage: {
        source: counterparty.toString(),
        destination: account.toString({ urlSafe: true, bounceable: true }),
        value: '10',
      },
    }),
    opcodes
  );
  const action = indexed.actions[0];
  assert.equal(action?.kind, 'transfer');
  if (action?.kind === 'transfer') assert.equal(action.source, 'in');
};

const testUnknownOpWithValueIsContractCall = () => {
  const indexed = classifyTransaction(
    account.toRawString(),
    makeRawTransaction({
      inMessage: {
        source: counterparty.toString(),
        destination: account.toString(),
        value: '10000000',
        op: 0x12345678,
      },
    }),
    opcodes
  );
  assert.equal(indexed.kind, 'contract_call');
  assert.equal(indexed.actions[0]?.kind, 'contract_call');
};

const testNativePaymentActions = () => {
  const owner = account.toString(), to = counterparty.toString();
  const output = { source: owner, destination: to, value: '1500000000', op: 0 };
  const send = (op?: number, outMessages: RawTransaction['outMessages'] = [output]) =>
    classifyTransaction(account.toRawString(), makeRawTransaction({ inMessage: { destination: owner, op }, outMessages }), opcodes);
  for (const op of [undefined, 0x7369676e]) {
    const payment = send(op);
    assert.equal(payment.kind, 'transfer');
    assert.deepEqual(payment.actions, [{ kind: 'transfer', asset: { kind: 'ton' }, amount: output.value,
      from: owner, to, source: 'out' }]);
    assert.deepEqual(payment.ui.detail, { kind: 'transfer', asset: 'ton', amount: output.value });
  }
  const batched = send(0x7369676e, [output, { ...output, destination: pool.toString(), value: '7' }]);
  assert.equal(batched.actions.length, 2);
  assert.deepEqual(batched.actions[1], { kind: 'transfer', asset: { kind: 'ton' }, amount: '7',
    from: owner, to: pool.toString(), source: 'out' });
  assert.equal(batched.ui.detail.kind === 'transfer' && batched.ui.detail.amount, undefined);
  assert.equal(send(0x7369676e, [{ ...output, op: 0x12345678 }]).kind, 'contract_call');
  assert.equal(send(0x7369676e, []).kind, 'contract_call');
};

const testUndecodedJettonAmount = () => {
  const indexed = classifyTransaction(account.toRawString(), makeRawTransaction({
    inMessage: { source: counterparty.toString(), destination: account.toString(), value: '70000000',
      op: 0x7362d09c, body: beginCell().storeUint(0x7362d09c, 32).endCell().toBoc().toString('base64') },
  }), opcodes);
  assert.equal(indexed.kind, 'transfer');
  assert.equal(indexed.ui.detail.kind === 'transfer' && indexed.ui.detail.amount, undefined);
  assert.deepEqual(indexed.actions, []);
};

const testBatchedJettonRequests = () => {
  const request = (recipient: Address, amount: bigint) => ({
    source: account.toString(), destination: pool.toString(), value: '70000000', op: 0x0f8a7ea5,
    body: beginCell().storeUint(0x0f8a7ea5, 32).storeUint(1n, 64).storeCoins(amount)
      .storeAddress(recipient).storeAddress(account).storeBit(0).storeCoins(0n).storeBit(0)
      .endCell().toBoc().toString('base64'),
  });
  const one = request(counterparty, 11n);
  const two = request(decoy, 22n);
  const send = (outMessages: RawTransaction['outMessages']) => classifyTransaction(account.toRawString(),
    makeRawTransaction({ inMessage: { op: 0x7369676e, destination: account.toString() }, outMessages }), opcodes);
  const batch = send([one, two]);
  assert.deepEqual(batch.actions.map(action => action.kind === 'transfer' && [action.amount, action.to, action.source]), [
    ['11', counterparty.toString(), 'out'], ['22', decoy.toString(), 'out'],
  ]);
  assert.equal(batch.ui.detail.kind === 'transfer' && batch.ui.detail.amount, undefined);
  const self = send([request(account, 33n)]).actions[0];
  assert.equal(self?.kind === 'transfer' && self.source, 'out');
  const partial = send([{ ...one, body: undefined }, two]);
  assert.deepEqual(partial.actions, batch.actions.slice(1));
  assert.equal(partial.ui.detail.kind === 'transfer' && partial.ui.detail.amount, undefined);

  const payment = { source: account.toString(), destination: counterparty.toString(), value: '1500000000', op: 0 };
  const mixed = send([one, payment, two]);
  assert.deepEqual(mixed.actions.map(action => action.kind === 'transfer' && [action.asset.kind, action.amount]),
    [['jetton', '11'], ['ton', payment.value], ['jetton', '22']]);
  assert.deepEqual(mixed.ui.detail, { kind: 'transfer', asset: undefined, amount: undefined });
  const old = send([one]);
  old.outMessages = [one, payment, two];
  refreshStoredTransfer(old, opcodes);
  assert.deepEqual(old.actions, mixed.actions);
  assert.deepEqual(old.ui.detail, mixed.ui.detail);
  const oldUnreadable = send([{ ...one, body: undefined }]);
  oldUnreadable.outMessages.push(two);
  refreshStoredTransfer(oldUnreadable, opcodes);
  assert.deepEqual(oldUnreadable.actions, partial.actions);

  const processed = classifyTransaction(account.toRawString(), makeRawTransaction({
    inMessage: { ...one, source: decoy.toString(), destination: account.toString() },
    outMessages: [payment],
  }), opcodes);
  assert.equal(processed.actions.length, 1, 'a contract response to a token request is not a separate wallet payment');
};

const testDirectActionsUseMatchedMessagePool = () => {
  const directTransaction = (op: number, body: string) =>
    makeRawTransaction({
      inMessage: {
        source: counterparty.toString(),
        destination: account.toString(),
        value: '1',
      },
      outMessages: [
        { source: account.toString(), destination: decoy.toString(), value: '1' },
        { source: account.toString(), destination: pool.toString(), value: '1', op, body },
      ],
    });
  const boc = (cell: Cell) => cell.toBoc({ idx: false }).toString('base64');

  const row = (binId: number, shares: bigint, next: Cell | null = null) =>
    beginCell().storeInt(binId, 32).storeUint(shares, 256).storeMaybeRef(next).endCell();
  const maxId = (1n << 64n) - 1n;
  const maxShares = (1n << 256n) - 1n;
  const remove = (count: number, first: Cell, recipient = account) => beginCell()
    .storeUint(0x4c515233, 32).storeUint(maxId, 64).storeAddress(recipient).storeUint(0xffffffff, 32)
    .storeUint(2, 4).storeUint(1, 16).storeCoins(0n).storeUint(count, 3).storeRef(first).endCell();
  const withdrawal = classifyTransaction(account.toRawString(),
    directTransaction(0x4c515233, boc(remove(1, row(-3, 44n)))), opcodes);
  const low = -(2 ** 31), high = 2 ** 31 - 1;
  const two = decodeNativeLiqRemove(remove(2, row(low, 0n, row(high, maxShares))));
  assert.deepEqual(two, { owner: account.toRawString(), queryId: maxId, deadline: 0xffffffff, minT3: 1n, minX: 0n,
    rows: [{ binId: low, shares: 0n }, { binId: high, shares: maxShares }] });
  const first = row(1, 5n);
  const body = remove(1, first);
  for (const invalid of [
    remove(0, first), remove(3, first), remove(2, first), remove(1, row(1, 5n, first)),
    remove(2, row(1, 5n, first)), remove(2, row(2, 5n, first)),
    remove(1, beginCell().storeInt(1, 32).storeUint(0n, 255).endCell()),
    remove(1, beginCell().storeSlice(first.beginParse()).storeBit(false).endCell()),
    remove(1, beginCell().storeSlice(first.beginParse()).storeRef(Cell.EMPTY).endCell()),
    beginCell().storeSlice(body.beginParse()).storeBit(false).endCell(),
    beginCell().storeSlice(body.beginParse()).storeRef(Cell.EMPTY).endCell(),
    remove(1, first, new Address(-1, account.hash)),
  ]) assert.throws(() => decodeNativeLiqRemove(invalid));
  assert.equal(withdrawal.kind, 'lp_withdraw');
  assert.deepEqual(withdrawal.actions, [{ kind: 'lp_withdraw', pool: pool.toString({ urlSafe: true, bounceable: true }), lpBurned: '44', binId: -3 }]);

  // A pool takes swaps and deposits only as a jetton notification's forward payload: as a plain message
  // the same request is an ordinary contract call.
  const swap = encodeSwap({ minOut: 90n, deadline: 1_800_000_000, recipient: account, refundTo: account, notifyOrigin: false,
    fwdGram: 0n, refundFwdGram: 0n, fwdPayload: null });
  for (const [op, body] of [[0x53575033, swap], [0x4c514133, nativeLiqAddBody(account.toRawString(), -2, 11n, 1n)]] as const) {
    const plain = classifyTransaction(account.toRawString(), directTransaction(op, boc(body)), opcodes);
    assert.equal(plain.kind, 'contract_call');
    assert.deepEqual(plain.actions, [{ kind: 'contract_call', contract: pool.toString(), op }]);
  }
};

const testFinalizedStorageStatus = () => {
  assert.deepEqual(evaluateTransactionStatus({ description: { type: 'storage' } }), {
    status: 'success',
    success: true,
  });
  assert.deepEqual(evaluateTransactionStatus({ description: { type: 'split-install', installed: false } }), {
    status: 'failed',
    reason: 'Split installation failed.',
    success: false,
  });
};

const run = async () => {
  testDepositNotificationLayout();
  testCanonicalTransferDirection();
  testNativePaymentActions();
  testUndecodedJettonAmount();
  testBatchedJettonRequests();
  testUnknownOpWithValueIsContractCall();
  testDirectActionsUseMatchedMessagePool();
  testFinalizedStorageStatus();
};

run()
  .then(() => console.log('dataflow regressions ok'))
  .catch((error) => {
    console.error('dataflow regression test failed', error);
    process.exit(1);
  });

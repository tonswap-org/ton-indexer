
import assert from 'node:assert/strict';
import { Address, beginCell } from '@ton/core';
import {RawTransaction} from '../data/dataSource';
import { evaluateTransactionStatus } from '../data/transactionEvidence';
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

const testDlmmForwardLayout = () => {
  const owner = Address.parseRaw(`0:${'4'.repeat(64)}`);
  const senderWallet = Address.parseRaw(`0:${'5'.repeat(64)}`);
  const forwardPayload = beginCell()
    .storeUint(0x444c4144, 32)
    .storeUint(42n, 64)
    .storeAddress(owner)
    .storeInt(-7, 32)
    .storeUint(123n, 256)
    .endCell();
  const notificationBody = beginCell()
    .storeUint(0x7362d09c, 32)
    .storeUint(9n, 64)
    .storeCoins(555n)
    .storeAddress(owner)
    .storeAddress(senderWallet)
    .storeCoins(0n)
    .storeRef(forwardPayload)
    .endCell()
    .toBoc({ idx: false })
    .toString('base64');

  const indexed = classifyTransaction(
    pool.toRawString(),
    makeRawTransaction({
      inMessage: {
        source: senderWallet.toString(),
        destination: pool.toString(),
        value: '1',
        op: 0x7362d09c,
        body: notificationBody,
      },
    }),
    opcodes
  );

  assert.equal(indexed.kind, 'lp_deposit');
  const action = indexed.actions[0];
  assert.equal(action?.kind, 'lp_deposit');
  if (action?.kind === 'lp_deposit') {
    assert.equal(action.amountA, '555');
    assert.equal(action.binId, -7);
    assert.equal(action.minLpOut, '123');
    assert.ok(action.owner && Address.parse(action.owner).equals(owner));
  }

  const fallbackForwardPayload = beginCell()
    .storeUint(0x444c4144, 32)
    .storeUint(43n, 64)
    .storeAddress(null)
    .storeInt(-8, 32)
    .storeUint(124n, 256)
    .endCell();
  const fallbackNotificationBody = beginCell()
    .storeUint(0x7362d09c, 32)
    .storeUint(10n, 64)
    .storeCoins(556n)
    .storeAddress(owner)
    .storeAddress(senderWallet)
    .storeCoins(0n)
    .storeRef(fallbackForwardPayload)
    .endCell()
    .toBoc({ idx: false })
    .toString('base64');
  const fallbackIndexed = classifyTransaction(
    pool.toRawString(),
    makeRawTransaction({
      inMessage: {
        source: senderWallet.toString(),
        destination: pool.toString(),
        value: '1',
        op: 0x7362d09c,
        body: fallbackNotificationBody,
      },
    }),
    opcodes
  );
  const fallbackAction = fallbackIndexed.actions[0];
  assert.equal(fallbackAction?.kind, 'lp_deposit');
  if (fallbackAction?.kind === 'lp_deposit') {
    assert.ok(fallbackAction.owner && Address.parse(fallbackAction.owner).equals(owner));
  }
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
  const assertPool = (transaction: RawTransaction, expectedKind: string) => {
    const indexed = classifyTransaction(account.toRawString(), transaction, opcodes);
    assert.equal(indexed.kind, expectedKind);
    const action = indexed.actions[0];
    assert.ok(
      action && 'pool' in action && action.pool && Address.parse(action.pool).equals(pool),
      `${expectedKind} should use the matched message destination as its pool`
    );
  };

  const swapBody = beginCell()
    .storeUint(0x53574150, 32)
    .storeUint(7n, 64)
    .storeUint(1, 8)
    .storeCoins(100n)
    .storeCoins(90n)
    .endCell()
    .toBoc({ idx: false })
    .toString('base64');
  assertPool(directTransaction(0x53574150, swapBody), 'swap');

  const depositBody = beginCell()
    .storeUint(0x44414444, 32)
    .storeInt(-2, 32)
    .storeUint(11n, 128)
    .storeUint(22n, 128)
    .endCell()
    .toBoc({ idx: false })
    .toString('base64');
  assertPool(directTransaction(0x44414444, depositBody), 'lp_deposit');

  const withdrawBody = beginCell()
    .storeUint(0x44524d56, 32)
    .storeUint(7n,64)
    .storeInt(-3, 32)
    .storeUint(44n, 256)
    .storeAddress(account)
    .endCell()
    .toBoc({ idx: false })
    .toString('base64');
  assertPool(directTransaction(0x44524d56, withdrawBody), 'lp_withdraw');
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
  testDlmmForwardLayout();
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

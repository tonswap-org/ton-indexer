// Resume exact account and transaction envelopes from a committed Launchpad capture.
// Only the replay head is synthetic. The continued contracts execute in the local TVM.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { gunzipSync } = require('node:zlib');
const { Address, Cell, loadShardAccount, loadTransaction, toNano } = require('@ton/core');
const { Blockchain, Executor, TreasuryContract, internal } = require('@ton/sandbox');
const { verifyLaunchpadTransaction } = require('../../ledger/currentLaunchpadProof');
function read(file) {
  const path = join(__dirname, '../fixtures/current-launchpad-native', file + '.json.gz');
  return JSON.parse(gunzipSync(readFileSync(path)));
}
const loadShard = boc => loadShardAccount(Cell.fromBase64(boc).beginParse());
async function walletOf(chain, address) {
  const state = (await chain.getContract(address)).accountState;
  assert.equal(state.type, 'active');
  const treasury = TreasuryContract.create(0, state.state.data.beginParse().loadUintBig(256));
  assert(treasury.address.equals(address));
  return treasury;
}
async function resume(c, throughLt, time) {
  const rows = throughLt === undefined ? [...c.completeTransactions]
    : c.completeTransactions.filter(row => verifyLaunchpadTransaction(row).tx.lt < throughLt);
  const vm = await Executor.create();
  const chain = await Blockchain.create({ executor: {
    runGetMethod: vm.runGetMethod.bind(vm), runTickTock: vm.runTickTock.bind(vm),
    async runTransaction(args) {
      const result = await vm.runTransaction(args);
      if (result.result.success) {
        const transactionBoc = result.result.transaction;
        const tx = loadTransaction(Cell.fromBase64(transactionBoc).beginParse());
        rows.push({ account: '0:' + tx.address.toString(16).padStart(64, '0'), transactionBoc,
          beforeShardAccountBoc: args.shardAccount, afterShardAccountBoc: result.result.shardAccount });
      }
      return result;
    },
  } });
  const latest = throughLt === undefined
    ? new Map(c.originalCurrentAccounts.map(a => [a.address, a.shardAccountBoc]))
    : new Map(rows.map(row => [row.account, row.afterShardAccountBoc]));
  let lastLt = 0n;
  for (const [account, boc] of latest) {
    const shard = loadShard(boc);
    await chain.setShardAccount(Address.parse(account), shard);
    if (shard.lastTransactionLt > lastLt) lastLt = shard.lastTransactionLt;
  }
  await chain.loadFrom({ ...chain.snapshot(), time: time ?? c.head.utime + 1, lt: lastLt + 1000000n });
  return { rows, chain, latest };
}
// Mirrors the retained layout fixture's rent injection. This creates a genuine
// wallet refusal, with an explicit synthetic account-history boundary at injection.
async function freezeWallet(chain, address, payer) {
  const held = await chain.getContract(address);
  const s = held.account;
  held.account = { ...s, account: { ...s.account, storageStats: { ...s.account.storageStats, duePayment: toNano('.11') },
    storage: { ...s.account.storage, balance: { coins: 0n } } } };
  const queue = await chain.sendMessageIter(internal({ from: payer, to: address, value: 0n, bounce: false, body: Cell.EMPTY }), { allowParallel: true });
  for await (const _ of queue) { /* apply rent */ }
  assert.equal(held.accountState.type, 'frozen');
}
module.exports = { read, resume, walletOf, freezeWallet };

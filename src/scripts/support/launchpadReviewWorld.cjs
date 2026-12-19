// Accounts of a committed Launchpad capture, for continuing its world in the native sandbox.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { gunzipSync } = require('node:zlib');
const { Cell, toNano } = require('@ton/core');
const { TreasuryContract, internal } = require('@ton/sandbox');
function read(file) {
  const path = join(__dirname, '../fixtures/current-launchpad-native', file + '.json.gz');
  return JSON.parse(gunzipSync(readFileSync(path)));
}
async function walletOf(chain, address) {
  const state = (await chain.getContract(address)).accountState;
  assert.equal(state.type, 'active');
  const treasury = TreasuryContract.create(0, state.state.data.beginParse().loadUintBig(256));
  assert(treasury.address.equals(address));
  return treasury;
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
module.exports = { read, walletOf, freezeWallet };

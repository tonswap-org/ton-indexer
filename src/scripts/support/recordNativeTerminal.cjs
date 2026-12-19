// The native terminal fixture (fixtures/native-terminal-failed-bounce.json) from a recapture run: the launchpad
// create-recovery producer's sale capture holds a creator wallet sending FactoryNewSale with native value to the
// SaleFactory, which rejects it and bounces the value, and the wallet's receipt of that bounce. The three original
// transactions are copied in order with each one's state boundaries. Exactly one such chain must exist.
// Usage: node src/scripts/support/recordNativeTerminal.cjs RUN_ROOT CONTRACTS_DIR CAPTURE_BUILD_MANIFEST OUTPUT
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { Cell, loadTransaction } = require('@ton/core');

const [root, contracts, manifestPath, out] = process.argv.slice(2).map(p => resolve(p));
const capture = 'captures/sale-default/0-default-complete.json', file = join(root, 'runs', 'create-recovery', capture);
const bytes = readFileSync(file), source = JSON.parse(bytes.toString('utf8'));
const buildHash = JSON.parse(readFileSync(manifestPath, 'utf8')).buildHash;
assert.equal(source.release.source.build, buildHash, 'the create-recovery capture was recorded on the current capture build');
const commit = execFileSync('git', ['-C', contracts, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const op = readFileSync(join(contracts, 'contracts/generated/op/launchpad.tolk'), 'utf8').match(/const OP_FACTORY_NEW_SALE: int = (0x[0-9a-f]{8});/);
assert(op, 'the contracts name OP_FACTORY_NEW_SALE');
const NEW_SALE = Number(op[1]);

const rows = source.completeTransactions.map(row => ({ row, tx: loadTransaction(Cell.fromBase64(row.transactionBoc).beginParse()) }));
const raw = address => address.toRawString();
const opOf = message => message.body.bits.length >= 32 ? message.body.beginParse().preloadUint(32) : null;
const rejected = rows.filter(({ tx }) => {
  const d = tx.description, input = tx.inMessage, outs = [...tx.outMessages.values()];
  return d.type === 'generic' && d.computePhase.type === 'vm' && !d.computePhase.success && input?.info.type === 'internal'
    && opOf(input) === NEW_SALE && outs.length === 1 && outs[0].info.type === 'internal' && outs[0].info.bounced;
});
assert.equal(rejected.length, 1, 'exactly one rejected FactoryNewSale bounces its native input in the sale capture');
const failed = rejected[0], input = failed.tx.inMessage.info, bounce = [...failed.tx.outMessages.values()][0].info;
const sender = raw(input.src), contract = failed.row.account;
const send = rows.filter(({ row, tx }) => row.account === sender && tx.inMessage?.info.type === 'external-in'
  && [...tx.outMessages.values()].length === 1 && [...tx.outMessages.values()].every(m => m.info.type === 'internal'
    && raw(m.info.dest) === contract && m.info.createdLt === input.createdLt));
const receipt = rows.filter(({ row, tx }) => row.account === sender && tx.inMessage?.info.type === 'internal' && tx.inMessage.info.bounced
  && tx.inMessage.info.createdLt === bounce.createdLt && tx.outMessages.size === 0);
assert.equal(send.length, 1, 'one external-in wallet transaction sends the FactoryNewSale and nothing else');
assert.equal(receipt.length, 1, 'one wallet transaction receives the bounce and sends nothing');
const chain = [send[0], failed, receipt[0]];
writeFileSync(out, JSON.stringify({
  schema: 'native-terminal-failed-bounce-v1',
  description: 'A creator wallet sends FactoryNewSale with native value to the SaleFactory, which rejects it and bounces the value; the wallet receives the bounce. The three original Sandbox transactions in order, with each one\'s state boundaries, as the launchpad create-recovery producer records them on the contracts build below.',
  network: 'localnet',
  contracts: { commit, buildHash },
  source: { producer: 'create-recovery', capture, sha256: createHash('sha256').update(bytes).digest('hex') },
  accounts: { sender, contract },
  transactions: chain.map(({ row }) => ({ account: row.account, transactionBoc: row.transactionBoc })),
  boundaries: chain.map(({ row, tx }) => ({ account: row.account, transactionLt: tx.lt.toString(),
    before: { shardAccountBoc: row.beforeShardAccountBoc }, after: { shardAccountBoc: row.afterShardAccountBoc } })),
}, null, 2) + '\n');
console.log(`native terminal: ${contract} rejected FactoryNewSale lt ${failed.tx.lt} (exit ${failed.tx.description.computePhase.exitCode}), bounced to ${sender}`);

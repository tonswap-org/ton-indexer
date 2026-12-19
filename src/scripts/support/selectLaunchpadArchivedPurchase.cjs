// Select unchanged transaction and boundary BOCs from the original overflow
// producer, including the tender that originated the archived claim.
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { gzipSync } = require('node:zlib');
const { Cell, beginCell, storeMessage, loadTransaction } = require('@ton/core');
const { sha256 } = require('../recapture/pool');
const { readRun } = require('../recapture/packRun');
const { tokenTransfer, verifyLaunchpadTransaction: checked } = require('../../ledger/currentLaunchpadProof');
const { receipt, receiptBytes, log } = readRun(process.argv[2]);
const tx = r => loadTransaction(Cell.fromBase64(r.transactionBoc).beginParse());
const key = m => beginCell().store(storeMessage(m)).endCell().hash().toString('hex');
function select(profile) {
  const stage = 'captures/' + profile + '/appended/';
  const read = name => {
    const entry = receipt.outputs.find(r => r.path === stage + name);
    const bytes = readFileSync(join(process.argv[2], entry.path)); assert.equal(sha256(bytes), entry.sha256);
    return { value: JSON.parse(bytes), hash: entry.sha256, path: entry.path };
  };
  const meta = read('archive.json'), original = read('0-' + profile + '-complete.json');
  const { owner, sale } = meta.value.request;
  const c = original.value;
  const [archived] = meta.value.archive.records;
  assert.equal(meta.value.archive.records.length, 1);
  assert.equal(archived.owner, owner);
  // A source-world path or business query alone cannot pick a physical delivery.
  const origins = c.completeTransactions.filter(r => r.account === owner).filter(r => tx(r).outMessages.values().some(m =>
    m.info.type === 'internal' && m.body.bits.length >= 32 && m.body.beginParse().preloadUint(32) === 0x0f8a7ea5 && tokenTransfer(m.body).owner === sale));
  assert.equal(origins.length, 1);
  const origin = origins[0], start = checked(origin);
  const messages = new Set(start.tx.outMessages.values().map(key));
  const selected = [origin], anchors = new Map();
  const roots = [c.bindings.factory, c.bindings.projectRoot, c.bindings.t3Root];
  for (const row of c.completeTransactions) {
    const t = tx(row);
    if (t.lt < start.tx.lt && roots.includes(row.account) && (!anchors.has(row.account) || anchors.get(row.account).lt < t.lt))
      anchors.set(row.account, { lt: t.lt, row });
    if (t.lt <= start.tx.lt || !t.inMessage || !messages.has(key(t.inMessage))) continue;
    selected.push(row);
    for (const m of t.outMessages.values()) messages.add(key(m));
  }
  assert.equal(anchors.size, roots.length);
  const rows = [...anchors.values()].map(v => v.row).concat(selected);
  rows.forEach(checked);
  console.log(profile, rows.length, 'original boundaries');
  return { profile, owner, sale, amount: archived.amountRaw, archiveRoot: meta.value.archive.root,
    originHash: start.hash, source: original.path, sourceSha256: original.hash, metadataSha256: meta.hash, release: c.release, rows };
}
const cases = ['default', 'x6'].map(select);
writeFileSync(process.argv[3], gzipSync(JSON.stringify({ completionSha256: sha256(receiptBytes), sourceLockSha256: receipt.sourceLockSha256,
  logSha256: sha256(log), cases }), { level: 9 }), { flag: 'wx' });

const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { producer, readPacked, unpool } = require('./support/launchpadPackReview.cjs');

test('pack only original Launchpad answers for the recorded holder dispatch and archive head', async t => {
  const { output, holders, holderExport, selected, byProfile, pack, write, exportPath } = producer(t);
  const initial = pack();
  assert.equal(initial.holderRecovery.cases, 2);
  assert.equal(initial.holderEmpty.cases, 1);
  assert.equal(initial.archive.captures, 6);
  function repacked(file) {
    const path = join(output, file);
    try { pack(); } catch {
      if (!existsSync(path)) return null;
    }
    const packed = readPacked(path);
    assert(packed && typeof packed === 'object');
    return packed;
  }
  function repackedHolder() {
    const packed = repacked('holder-recovery-collector.json.gz');
    return packed && unpool(packed.cases[0], packed.strings);
  }
  await t.test('a complete-world digest alone cannot replace the holder original request and collector response', () => {
    const { completePath, completeSha256 } = selected[0];
    write(exportPath('holder-collector'), { ...holders, cases: [{ completePath, completeSha256 }] });
    const c = repackedHolder();
    if (c === null) return;
    assert.equal(c.originalSha256, selected[0].originalSha256);
    assert.deepEqual(c.request, selected[0].request);
    assert.deepEqual(c.response, selected[0].response);
  });
  await t.test('different fee worlds share a holder response identity but have different owner dispatches', () => {
    write(exportPath('holder-collector'), holderExport);
    pack();
    const [a, b] = selected;
    assert.deepEqual(a.response.request, b.response.request);
    assert.deepEqual(a.response.asOf, b.response.asOf);
    assert.notEqual(a.request.dispatch.hash, b.request.dispatch.hash);
    assert.notEqual(a.response.candidates[0].sourceHash, b.response.candidates[0].sourceHash);
    write(exportPath('holder-collector'), { ...holders, cases: [{ ...a, response: b.response }, b] });
    const c = repackedHolder();
    if (c !== null) assert.equal(c.response.candidates[0].sourceHash, a.response.candidates[0].sourceHash);
  });
  await t.test('an appended-stage answer must match the original head and archive root', () => {
    write(exportPath('holder-collector'), holderExport);
    pack();
    const cases = byProfile.default;
    const a = cases.find(c => c.stage === 'appended'), b = cases.find(c => c.stage === 'consumed');
    assert.deepEqual(a.request, b.request);
    assert.notEqual(a.response.asOf.masterchainSeqno, b.response.asOf.masterchainSeqno);
    assert.notEqual(a.response.archive.root, b.response.archive.root);
    write(exportPath('launchpad-archive-default'), { cases: cases.map(c => c === a ? { ...a, response: b.response } : c) });
    const packed = repacked('archive-native.json.gz');
    if (packed === null) return;
    const retained = packed.captures.find(c => c.config === 'default' && c.name === 'appended');
    assert.deepEqual(retained.response.asOf, a.response.asOf);
    assert.equal(retained.response.archive.root, a.response.archive.root);
  });
});

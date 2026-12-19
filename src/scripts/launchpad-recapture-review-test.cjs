const assert = require('node:assert/strict');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { producer, readPacked, unpool } = require('./support/launchpadPackReview.cjs');
const { resolveRecorded } = require('./support/recordedPath.ts');

// Accept a rejected rerun or a packer that relies entirely on the verified original.
function tryRepack(pack) {
  try { pack(); } catch { /* The previous outputs are inspected by the caller. */ }
}

test('a retained holder world still matches the recorded producer digest', t => {
  const p = producer(t);
  p.pack();
  const originals = [p.selected[0], p.emptyCase].map(row => JSON.parse(readFileSync(resolveRecorded(row.completePath), 'utf8')));
  p.write(resolveRecorded(p.selected[0].completePath), { seqno: 8 });
  p.write(resolveRecorded(p.emptyCase.completePath), { seqno: 8 });
  tryRepack(p.pack);
  for (const [i, name] of ['holder-recovery-collector', 'holder-empty-collector'].entries()) {
    const result = readPacked(join(p.output, name + '.json.gz'));
    assert.equal(result.cases[0].completeSha256, [p.selected[0], p.emptyCase][i].completeSha256);
    assert.deepEqual(unpool(result.worlds[0], result.strings), originals[i]);
  }
});

test('an archived answer identifies the request the collector answered', t => {
  const p = producer(t);
  p.pack();
  const request = p.byProfile.default[0].request;
  p.write(join(p.root, 'launchpad-archive/captures/default/appended/archive.json'), { request: { ...request, creator: 'creator-2' } });
  tryRepack(p.pack);
  const result = readPacked(join(p.output, 'archive-native.json.gz'));
  const caseUnderReview = result.captures.find(c => c.config === 'default' && c.name === 'appended');
  assert.deepEqual(caseUnderReview.request, request);
  const { network, releaseId, manifestHash, ...identity } = request;
  assert.deepEqual(caseUnderReview.response.request, identity);
});

test('the last successful create-retry output survives extractor failure', t => {
  const p = producer(t);
  p.pack();
  const file = join(p.output, 'create-retry-native.json.gz');
  const previous = readFileSync(file);
  writeFileSync(p.extractor, 'process.exit(1);');
  assert.throws(p.pack);
  assert.ok(existsSync(file), 'previously validated output is missing');
  assert.deepEqual(readFileSync(file), previous);
});

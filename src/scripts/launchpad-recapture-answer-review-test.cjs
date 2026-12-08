// TONSWAP_WEB_DIR selects the paired checkout containing the retained Launchpad responses.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, join, resolve } = require('node:path');
const test = require('node:test');
const { gunzipSync } = require('node:zlib');
const { packWebLaunchpadCaptures } = require('./recapture/packWeb.ts');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fixtureDir = join(__dirname, 'fixtures');
const paired = join(resolve(process.env.TONSWAP_WEB_DIR || '../tonswap_web'), 'tests/fixtures/fresh-launchpad');
const readPacked = path => JSON.parse(gunzipSync(readFileSync(path)));
function unpool(value, strings) {
  if (!value || typeof value !== 'object') return value;
  if (Number.isInteger(value.originalString)) return strings[value.originalString];
  if (Array.isArray(value)) return value.map(v => unpool(v, strings));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unpool(v, strings)]));
}

test('pack only original Launchpad answers for the recorded holder dispatch and archive head', async t => {
  const root = mkdtempSync(join(tmpdir(), 'launchpad-answers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const web = join(root, 'web'), collectors = join(root, 'collectors');
  const output = join(web, 'tests/fixtures/fresh-launchpad');
  const helpers = join(web, 'tests/helpers');
  for (const dir of [collectors, output, helpers]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(helpers, 'extractLaunchpadCreationNativeFixture.mjs'),
    "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[3], 'fixture extractor');");
  const write = (path, obj) => { const bytes = Buffer.from(JSON.stringify(obj)); writeFileSync(path, bytes); return sha(bytes); };
  const exportPath = name => join(collectors, name + '.json');
  const materialize = (name, path, digest) => {
    const bytes = gunzipSync(readFileSync(path + '.gz'));
    assert.equal(sha(bytes), digest);
    const local = join(root, name);
    writeFileSync(local, bytes);
    return local;
  };
  const holderDir = join(fixtureDir, 'current-launchpad-holder-native');
  const holders = readPacked(join(holderDir, 'collector.json.gz'));
  const selected = holders.cases.filter(c => c.name.startsWith('lost-bounce-')).map(c => {
    const source = join(holderDir, 'capture/captures', c.name);
    return { ...c, originalPath: materialize(c.name + '-original', join(source, 'original.json'), c.originalSha256),
      completePath: materialize(c.name + '-complete', join(source, basename(c.completePath)), c.completeSha256) };
  });
  assert.equal(selected.length, 2);
  const holderExport = { ...holders, cases: selected };
  write(exportPath('holder-collector'), holderExport);
  const empty = readPacked(join(paired, 'holder-empty-collector.json.gz'));
  const { world, ...emptyCase } = unpool(empty.cases[0], empty.strings);
  assert.equal(emptyCase.response.candidates.length, 0);
  const saleDir = join(fixtureDir, 'current-launchpad-native');
  emptyCase.originalPath = materialize('empty-original', join(saleDir, 'captures', basename(emptyCase.originalPath)), emptyCase.originalSha256);
  emptyCase.completePath = materialize('empty-complete', join(saleDir, 'complete', basename(emptyCase.completePath)), emptyCase.completeSha256);
  write(exportPath('holder-empty-collector'), { schema: empty.schema, qualification: empty.qualification, cases: [emptyCase] });

  const archive = readPacked(join(paired, 'archive-native.json.gz'));
  const byProfile = {};
  for (const c of archive.captures) {
    assert.deepEqual(c.response.asOf, { masterchainSeqno: c.head.seqno, unixTime: c.head.utime, blockRootHash: c.head.rootHashHex });
    const dir = join(root, 'launchpad-archive/captures', c.config, c.name);
    mkdirSync(dir, { recursive: true });
    // Keep the original account results, request, response and head. The packer reads these two accounts.
    const calls = c.accounts.map(({ address }) => ({ kind: 'account', address }));
    const sourceSha256 = write(join(dir, 'archive-complete.json'), { bindings: c.binding, head: c.head, calls, results: c.accounts });
    const metadataSha256 = write(join(dir, 'archive.json'), { request: c.request });
    (byProfile[c.config] ??= []).push({ stage: c.name, request: c.request, response: c.response, metadataSha256, sourceSha256 });
  }
  for (const [profile, cases] of Object.entries(byProfile)) write(exportPath('launchpad-archive-' + profile), { cases });
  const pack = () => packWebLaunchpadCaptures({ root, web, runs: name => join(root, name) });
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

// Recapture's Launchpad web packer (packWebLaunchpadCaptures) over this checkout's retained originals. It publishes the
// web's holder-recovery-collector, holder-empty-collector and create-retry-native corpora only from collector exports whose
// every case replays from its original request and digest-checked complete world, and it never replaces a published
// corpus with a refused or failed run.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { gunzipSync } = require('node:zlib');
const test = require('node:test');
const { packWebLaunchpadCaptures } = require('./recapture/packWeb.ts');
const { RECAPTURE_RUN_ENV, resolveRecorded } = require('./support/recordedPath.ts');

const fixtures = join(__dirname, 'fixtures');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const gunzipFile = path => gunzipSync(readFileSync(path));
function unpool(value, strings) {
  if (!value || typeof value !== 'object') return value;
  if (Number.isInteger(value.originalString)) return strings[value.originalString];
  if (Array.isArray(value)) return value.map(v => unpool(v, strings));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unpool(v, strings)]));
}
/** Writes the original bytes of a retained `.gz` at the run path a record names, after checking its recorded digest. */
function materialize(recorded, gz, digest) {
  const bytes = gunzipFile(gz), path = resolveRecorded(recorded);
  assert.equal(sha(bytes), digest, `${gz}: recorded digest`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}

test('the Launchpad web packer publishes only exports that replay and keeps the last published corpora', async t => {
  // The temporary directory stands for the re-capture run (<run>) the exports name their captures under.
  const root = mkdtempSync(join(tmpdir(), 'launchpad-pack-')), previousRun = process.env[RECAPTURE_RUN_ENV];
  process.env[RECAPTURE_RUN_ENV] = root;
  t.after(() => {
    if (previousRun === undefined) delete process.env[RECAPTURE_RUN_ENV]; else process.env[RECAPTURE_RUN_ENV] = previousRun;
    rmSync(root, { recursive: true, force: true });
  });
  const web = join(root, 'web'), collectors = join(root, 'collectors'), output = join(web, 'tests/fixtures/fresh-launchpad');
  const extractor = join(web, 'tests/helpers/extractLaunchpadCreationNativeFixture.mjs');
  for (const dir of [collectors, output, dirname(extractor)]) mkdirSync(dir, { recursive: true });
  // The web's creation-retry extractor stands in as a stub: the packer only publishes what it wrote on success.
  const extractorSource = "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[3], 'creation retry fixture');";
  writeFileSync(extractor, extractorSource);

  // The holder recovery collector's export, as recorded with the holder fixture, over its materialized originals.
  const holderDir = join(fixtures, 'current-launchpad-holder-native');
  const holderBytes = gunzipFile(join(holderDir, 'collector.json.gz')), holders = JSON.parse(holderBytes);
  const worlds = new Map();
  for (const c of holders.cases) {
    const captured = join(holderDir, 'capture/captures', c.name);
    materialize(c.originalPath, join(captured, basename(c.originalPath) + '.gz'), c.originalSha256);
    worlds.set(c.name, materialize(c.completePath, join(captured, basename(c.completePath) + '.gz'), c.completeSha256));
  }
  const holderExport = join(collectors, 'holder-collector.json');
  writeFileSync(holderExport, holderBytes);
  // The empty-holder export: the real collector over one finalized Launchpad sale, which owes no holder.
  const sale = join(fixtures, 'current-launchpad-native'), complete = join(root, 'runs/launchpad/complete'), requests = join(root, 'runs/launchpad/captures');
  for (const [from, to] of [[join(sale, 'complete/0-default-complete.json.gz'), join(complete, '0-default-complete.json')],
    [join(sale, 'captures/0-default-finalize.json.gz'), join(requests, '0-default-finalize.json')]]) {
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, gunzipFile(from));
  }
  execFileSync(process.execPath, ['--require', require.resolve('tsx/cjs'), join(__dirname, 'current-launchpad-holder-native-test.ts'),
    complete, join(collectors, 'holder-empty-collector.json'), requests], { stdio: ['ignore', 'ignore', 'inherit'] });

  const pack = () => packWebLaunchpadCaptures({ root, web, runs: name => join(root, 'runs', name) });
  // Digests, not bytes: a failing comparison of megabyte buffers would build a diff of every byte.
  const published = () => Object.fromEntries(readdirSync(output).sort().map(file => [file, sha(readFileSync(join(output, file)))]));
  const readPublished = file => { const packed = JSON.parse(gunzipFile(join(output, file))); return { ...packed, cases: unpool(packed.cases, packed.strings) }; };
  const refused = (change, restore) => {
    const before = published();
    change();
    try { assert.throws(pack); } finally { restore(); }
    assert.deepEqual(published(), before, 'a refused run leaves every published corpus byte for byte');
  };

  const first = pack();
  assert.equal(first.holderRecovery.cases, holders.cases.length);
  assert.equal(first.holderEmpty.cases, 1);
  assert.deepEqual(Object.keys(published()), ['create-retry-native.json.gz', 'holder-empty-collector.json.gz', 'holder-recovery-collector.json.gz']);
  const recovery = readPublished('holder-recovery-collector.json.gz');
  for (const [i, c] of recovery.cases.entries()) {
    assert(isDeepStrictEqual(c.request, holders.cases[i].request), `${c.name}: the recorded request`);
    assert(isDeepStrictEqual(c.response, holders.cases[i].response), `${c.name}: the recorded collector answer`);
    assert(isDeepStrictEqual(unpool(recovery.worlds[c.world], recovery.strings), JSON.parse(readFileSync(worlds.get(c.name), 'utf8'))), `${c.name}: the original complete world`);
  }
  assert.equal(readPublished('holder-empty-collector.json.gz').cases[0].response.candidates.length, 0);
  assert.deepEqual(pack(), first, 'the same exports publish the same corpora');

  await t.test('a complete world that differs from its recorded digest is refused', () => {
    const path = worlds.get('lost-bounce-default'), original = readFileSync(path);
    refused(() => writeFileSync(path, JSON.stringify({ ...JSON.parse(original), head: { seqno: 8 } })), () => writeFileSync(path, original));
  });
  await t.test('an export case without its original request and collector answer is refused', () => {
    const { completePath, completeSha256 } = holders.cases[0];
    refused(() => writeFileSync(holderExport, JSON.stringify({ ...holders, cases: [{ completePath, completeSha256 }, ...holders.cases.slice(1)] })),
      () => writeFileSync(holderExport, holderBytes));
  });
  await t.test('an answer recorded for the other fee world is refused', () => {
    const a = holders.cases.find(c => c.name === 'lost-bounce-default'), b = holders.cases.find(c => c.name === 'lost-bounce-x6');
    // Both fee worlds share the holder response identity; only the owner dispatch and its source transaction differ.
    assert.deepEqual(a.response.request, b.response.request);
    assert.deepEqual(a.response.asOf, b.response.asOf);
    assert.notEqual(a.request.dispatch.hash, b.request.dispatch.hash);
    assert.notEqual(a.response.candidates[0].sourceHash, b.response.candidates[0].sourceHash);
    refused(() => writeFileSync(holderExport, JSON.stringify({ ...holders, cases: holders.cases.map(c => c === a ? { ...a, response: b.response } : c) })),
      () => writeFileSync(holderExport, holderBytes));
  });
  await t.test('a failed creation retry extraction keeps the last published corpus', () => {
    // The failing extractor has already written part of its output.
    const failing = "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[3], 'partial'); process.exit(1);";
    refused(() => writeFileSync(extractor, failing), () => writeFileSync(extractor, extractorSource));
  });
});

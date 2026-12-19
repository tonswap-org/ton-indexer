// TONSWAP_WEB_DIR selects the paired checkout containing the retained Launchpad responses.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, join, resolve } = require('node:path');
const { gunzipSync } = require('node:zlib');
const { packWebLaunchpadCaptures } = require('../recapture/packWeb.ts');
const { RECAPTURE_RUN_ENV, recordedPath } = require('./recordedPath.ts');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fixtureDir = join(__dirname, '../fixtures');
const paired = join(resolve(process.env.TONSWAP_WEB_DIR || '../tonswap_web'), 'tests/fixtures/fresh-launchpad');
const readPacked = path => JSON.parse(gunzipSync(readFileSync(path)));
function unpool(value, strings) {
  if (!value || typeof value !== 'object') return value;
  if (Number.isInteger(value.originalString)) return strings[value.originalString];
  if (Array.isArray(value)) return value.map(v => unpool(v, strings));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unpool(v, strings)]));
}

function producer(t) {
  const root = mkdtempSync(join(tmpdir(), 'launchpad-answers-'));
  // The temporary directory stands for the re-capture run the exports name their captures under (<run>).
  const run = process.env[RECAPTURE_RUN_ENV];
  process.env[RECAPTURE_RUN_ENV] = root;
  t.after(() => {
    if (run === undefined) delete process.env[RECAPTURE_RUN_ENV]; else process.env[RECAPTURE_RUN_ENV] = run;
    rmSync(root, { recursive: true, force: true });
  });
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
    return recordedPath(local);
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
    const sourceSha256 = write(join(dir, 'archive-complete.json'), { bindings: c.binding, head: c.head, calls, results: c.accounts, completeTransactions: c.response.archive.records.map(r => r.appendTransaction) });
    const { root: archiveRoot, count, total, records } = c.response.archive;
    const metadataSha256 = write(join(dir, 'archive.json'), { request: c.request, archive: { count, total,
      root: BigInt('0x' + archiveRoot).toString(), records: records.map(({ appendTransaction, ...r }) => r) } });
    (byProfile[c.config] ??= []).push({ stage: c.name, request: c.request, response: c.response, metadataSha256, sourceSha256 });
  }
  for (const [profile, cases] of Object.entries(byProfile)) write(exportPath('launchpad-archive-' + profile), { cases });
  const pack = () => packWebLaunchpadCaptures({ root, web, runs: name => join(root, name) });
  return { root, output, holders, holderExport, selected, emptyCase, byProfile, pack, write, exportPath,
    extractor: join(helpers, 'extractLaunchpadCreationNativeFixture.mjs') };
}
module.exports = { producer, readPacked, unpool };

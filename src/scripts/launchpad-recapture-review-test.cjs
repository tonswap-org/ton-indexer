const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { gunzipSync } = require('node:zlib');
const { packWebLaunchpadCaptures } = require('./recapture/packWeb.ts');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path, data) => writeFileSync(path, JSON.stringify(data));
const readPacked = path => JSON.parse(gunzipSync(readFileSync(path)).toString());

function producer(t) {
  const root = mkdtempSync(join(tmpdir(), 'launchpad-recapture-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const web = join(root, 'web');
  const output = join(web, 'tests/fixtures/fresh-launchpad');
  const helpers = join(web, 'tests/helpers');
  const collectors = join(root, 'collectors');
  for (const dir of [helpers, output, collectors]) mkdirSync(dir, { recursive: true });
  const runs = name => join(root, name);
  const extractor = join(helpers, 'extractLaunchpadCreationNativeFixture.mjs');
  writeFileSync(extractor, "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[3], 'last qualified output');");

  const world = join(root, 'world.json');
  writeJson(world, { seqno: 7 });
  const completeSha256 = sha256(readFileSync(world));
  for (const name of ['holder-collector', 'holder-empty-collector']) {
    writeJson(join(collectors, name + '.json'), {
      schema: 'tonswap-native-launchpad-holder-qualification-v1',
      qualification: 'fixture',
      cases: [{ completePath: world, completeSha256 }],
    });
  }
  const metadata = (config, stage) => join(runs('launchpad-archive'), 'captures', config, stage, 'archive.json');
  const request = { sale: 'sale', creator: 'creator-1' };
  for (const config of ['default', 'x6']) {
    const cases = [];
    for (const stage of ['appended', 'consumed', 'appended-again']) {
      const dir = join(runs('launchpad-archive'), 'captures', config, stage);
      mkdirSync(dir, { recursive: true });
      const source = join(dir, 'archive-complete.json');
      const accounts = ['factory', 'sale'].map(address => ({ kind: 'account', address }));
      writeJson(source, { bindings: { factory: 'factory' }, calls: accounts, results: accounts, head: { seqno: 7 } });
      writeJson(metadata(config, stage), { request });
      cases.push({
        stage, sourceSha256: sha256(readFileSync(source)),
        metadataSha256: sha256(readFileSync(metadata(config, stage))),
        request, response: { request },
      });
    }
    writeJson(join(collectors, 'launchpad-archive-' + config + '.json'), { cases });
  }
  const pack = () => packWebLaunchpadCaptures({ root, web, runs });
  const first = pack();
  assert.equal(first.holderRecovery.cases, 1);
  assert.equal(first.archive.captures, 6);
  return { world, completeSha256, extractor, output, metadata, request, pack };
}

// Accept a rejected rerun or a packer that relies entirely on the verified original.
function tryRepack(pack) {
  try { pack(); } catch { /* The previous outputs are inspected by the caller. */ }
}

test('a retained holder world still matches the recorded producer digest', t => {
  const p = producer(t);
  writeJson(p.world, { seqno: 8 });
  tryRepack(p.pack);
  for (const name of ['holder-recovery-collector', 'holder-empty-collector']) {
    const result = readPacked(join(p.output, name + '.json.gz'));
    assert.equal(result.cases[0].completeSha256, p.completeSha256);
    assert.equal(sha256(Buffer.from(JSON.stringify(result.worlds[0]))), p.completeSha256);
  }
});

test('an archived answer identifies the request the collector answered', t => {
  const p = producer(t);
  writeJson(p.metadata('default', 'appended'), { request: { ...p.request, creator: 'creator-2' } });
  tryRepack(p.pack);
  const result = readPacked(join(p.output, 'archive-native.json.gz'));
  const caseUnderReview = result.captures.find(c => c.config === 'default' && c.name === 'appended');
  assert.deepEqual(caseUnderReview.request, p.request);
  assert.deepEqual(caseUnderReview.response.request, p.request);
});

test('the last successful create-retry output survives extractor failure', t => {
  const p = producer(t);
  const file = join(p.output, 'create-retry-native.json.gz');
  const previous = readFileSync(file);
  writeFileSync(p.extractor, 'process.exit(1);');
  assert.throws(p.pack);
  assert.ok(existsSync(file), 'previously validated output is missing');
  assert.deepEqual(readFileSync(file), previous);
});

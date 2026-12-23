/**
 * Records name files relative to a named root, never by the recording machine's absolute path: the indexer's
 * recordedPath/resolveRecorded and the producer runner's naming (src/scripts/recapture/producer-runner.py) agree, the
 * deepest root wins, and a path under no root, or a recorded path that climbs out of its root, is refused. The runner
 * records the build's own files and nothing another tool left beside them.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RECAPTURE_RUN_ENV, recordedPath, resolveRecorded } from './support/recordedPath';

const INDEXER = realpathSync(resolve(__dirname, '../..'));
const previous = process.env[RECAPTURE_RUN_ENV];
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'recorded-path-')));
try {
  delete process.env[RECAPTURE_RUN_ENV];
  assert.equal(recordedPath(join(INDEXER, 'src/scripts/fixtures/x.json')), '<indexer>/src/scripts/fixtures/x.json');
  assert.equal(recordedPath(INDEXER), '<indexer>');
  assert.equal(recordedPath(join(INDEXER, '../tonswap_web/tests/fixtures/y.json')), '<web>/tests/fixtures/y.json');
  assert.equal(recordedPath(join(INDEXER, '../tonswap_tolk/build/manifest.json')), '<contracts>/build/manifest.json');
  assert.throws(() => recordedPath(join(scratch, 'outside.json')), /under no named root/);
  assert.throws(() => resolveRecorded('<run>/runs/a.json'), /set TONSWAP_RECAPTURE_RUN/);
  assert.throws(() => recordedPath('relative/file.json'), /absolute path/);

  // A run inside the indexer checkout (the default .local/recapture/<stamp>) is named as the run.
  const inside = join(INDEXER, '.local/recapture/recorded-path-test');
  process.env[RECAPTURE_RUN_ENV] = inside;
  assert.equal(recordedPath(join(inside, 'runs/order/captures/order-1.json')), '<run>/runs/order/captures/order-1.json');
  assert.equal(resolveRecorded('<run>/runs/order/captures/order-1.json'), join(inside, 'runs/order/captures/order-1.json'));

  process.env[RECAPTURE_RUN_ENV] = scratch;
  const capture = join(scratch, 'runs/faucet/captures/claim.json');
  mkdirSync(join(scratch, 'runs/faucet/captures'), { recursive: true });
  assert.equal(recordedPath(capture), '<run>/runs/faucet/captures/claim.json');
  assert.equal(resolveRecorded(recordedPath(capture)), capture);
  assert.equal(resolveRecorded('<indexer>/package.json'), join(INDEXER, 'package.json'));
  for (const bad of ['/abs/path.json', '<run>/../escape.json', '<other>/x', '<run>//x', 'runs/x.json'])
    assert.throws(() => resolveRecorded(bad), /not a recorded path/, bad);

  // The runner names its lock, receipt and log the same way (a patched variant's private checkouts lie in the run).
  const runner = join(__dirname, 'recapture/producer-runner.py');
  const named = JSON.parse(execFileSync('python3', ['-c', `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('runner', sys.argv[1]); runner = importlib.util.module_from_spec(spec); spec.loader.exec_module(runner)
run = Path(sys.argv[2]); web = run / 'runs/market/isolated/tonswap_web'
roots = runner.named_roots(run, {'web': web, 'contracts': run / 'runs/market/isolated/tonswap_tolk', 'indexer': Path(sys.argv[3])})
out = {'web': runner.named(web / 'tests/wire/a.test.ts', roots), 'webRoot': runner.named(web, roots),
       'run': runner.named(run / 'runs/market/captures/x.json', roots), 'indexer': runner.named(Path(sys.argv[3]) / 'package.json', roots),
       'log': runner.named_text(f' RUN  v5.0.5 {web}\\n', roots, Path('/nonexistent-home')),
       'home': runner.named_text('/opt/home-like/x ' + str(Path.home()) + '/.nvm/node', roots, Path.home())}
try:
    runner.named(Path('/elsewhere/file'), roots); out['outside'] = 'named'
except AssertionError:
    out['outside'] = 'refused'
print(json.dumps(out))`, runner, scratch, INDEXER]).toString());
  assert.deepEqual(named, { web: '<web>/tests/wire/a.test.ts', webRoot: '<web>', run: '<run>/runs/market/captures/x.json',
    indexer: '<indexer>/package.json', log: ' RUN  v5.0.5 <web>\n', home: '/opt/home-like/x ~/.nvm/node', outside: 'refused' });

  // Of the contracts build directory the runner records the manifest and each target's artifact, and refuses a build that lacks one.
  const build = join(scratch, 'build'); mkdirSync(build);
  for (const [file, text] of [['manifest.json', '{"targets":{"A":{},"B":{}}}'], ['A.boc', 'a'], ['B.boc', 'b'], ['coverage-reads.json', '[]'], ['Old.boc', 'c']])
    writeFileSync(join(build, file), text);
  const buildFiles = () => JSON.parse(execFileSync('python3', ['-c', `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('runner', sys.argv[1]); runner = importlib.util.module_from_spec(spec); spec.loader.exec_module(runner)
try:
    print(json.dumps([p.name for p in runner.build_files(Path(sys.argv[2]))]))
except AssertionError as error:
    print(json.dumps(str(error)))`, runner, build]).toString());
  assert.deepEqual(buildFiles(), ['manifest.json', 'A.boc', 'B.boc']);
  rmSync(join(build, 'B.boc'));
  assert.equal(buildFiles(), "the contracts build lacks ['B.boc']");

  // The re-capture runs the committed-path guards of both repositories over the files it rewrote, so a packer that
  // records a machine directory fails the run instead of reaching a commit.
  const recapture = readFileSync(join(__dirname, 'recapture/recapture.ts'), 'utf8');
  assert.match(/const CONSUMERS = \[([\s\S]*?)\n\];/.exec(recapture)?.[1] ?? '', /'committed-paths-test\.ts'/, 'the re-capture runs committed-paths-test');
  assert.match(/const WEB = \[([\s\S]*?)\]\.map/.exec(recapture)?.[1] ?? '', /'committedPaths'/, 'the re-capture runs the web committedPaths test');
} finally {
  if (previous === undefined) delete process.env[RECAPTURE_RUN_ENV]; else process.env[RECAPTURE_RUN_ENV] = previous;
  rmSync(scratch, { recursive: true, force: true });
}
console.log('recorded paths: records name files under <run>, <indexer>, <web> and <contracts>; the runner names them alike');

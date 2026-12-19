/**
 * The contracts commit CI validates the indexer against (TONSWAP_TOLK_REV in .github/workflows/ci.yml) must build the
 * contracts the indexer's recorded corpora were taken from. Every native corpus binds to the retained capture build
 * (fixtures/current-capture-build: the build manifest by digest, the compiled code and the source closure), recorded
 * from the contracts commit its inventory names. The pin may name a later commit, since test-only and tooling changes
 * do not matter to the corpora, but the pinned checkout must compile to the same code from the same sources: its
 * build/manifest.json is the retained manifest byte for byte, every retained source file is the checkout's own, and
 * the verifier every corpus uses accepts the checkout's build. A pin whose contracts differ fails here, naming the
 * targets whose code differs, so the corpora are re-recorded (npm run recapture) before the pin moves.
 *
 * Runs in the contracts-validator job (npm run test:contracts) on the pinned checkout, built with every target
 * (`npm run build -- --all`, test harnesses included, as the capture build was): TONSWAP_TOLK_DIR, default
 * ../tonswap_tolk.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertCurrentCaptureTargets, currentCaptureSha256 as sha, readCurrentCaptureManifest, type CurrentCaptureManifest } from './current-capture-build';

const ROOT = resolve(__dirname, '../..');
const RETAINED = join(__dirname, 'fixtures/current-capture-build');

function main() {
  const pin = /^ {6}TONSWAP_TOLK_REV: ([0-9a-f]{40})$/m.exec(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8'))?.[1];
  assert(pin, 'ci.yml pins TONSWAP_TOLK_REV to a full contracts commit id');
  const tolk = resolve(process.env.TONSWAP_TOLK_DIR ?? join(ROOT, '../tonswap_tolk'));
  assert(existsSync(join(tolk, '.git')), `A contracts checkout at ${tolk} (TONSWAP_TOLK_DIR)`);
  const git = (...args: string[]) => execFileSync('git', ['-C', tolk, ...args], { encoding: 'utf8' }).trim();
  const head = git('rev-parse', 'HEAD');
  assert.equal(head, pin, `The contracts checkout ${tolk} is at ${head}, but ci.yml pins TONSWAP_TOLK_REV ${pin}`);
  assert.equal(git('status', '--porcelain', '--', 'contracts', 'config', 'scripts/build', 'wrappers', 'package.json', 'package-lock.json'), '',
    `The contracts checkout has uncommitted changes, so it is not ${pin}`);

  const inventory = JSON.parse(readFileSync(join(RETAINED, 'inventory.json'), 'utf8')) as
    { schema: string; contractsCommit: string; manifestSha256: string; files: Record<string, string> };
  assert.equal(inventory.schema, 'tonswap-retained-capture-build-v1');
  const recorded = `the corpora's capture build (contracts ${inventory.contractsCommit})`;
  const manifestPath = join(tolk, 'build/manifest.json');
  assert(existsSync(manifestPath), `Build the pinned contracts with every target first: npm run build -- --all in ${tolk}`);

  // The compiled code first, so a contract change is reported by target.
  const built = JSON.parse(readFileSync(manifestPath, 'utf8')) as CurrentCaptureManifest;
  const retained = JSON.parse(readFileSync(join(RETAINED, 'manifest.json'), 'utf8')) as CurrentCaptureManifest;
  assert.deepEqual({ tolkVersion: built.tolkVersion, tolkSource: built.tolkSource }, { tolkVersion: retained.tolkVersion, tolkSource: retained.tolkSource },
    `The pinned contracts ${pin} compile with another Tolk than ${recorded}`);
  const roles = [...new Set([...Object.keys(built.targets), ...Object.keys(retained.targets)])].sort();
  const differs = roles.filter(role => built.targets[role]?.codeHash !== retained.targets[role]?.codeHash)
    .map(role => `${role}: ${retained.targets[role]?.codeHash.slice(0, 12) ?? 'absent'} -> ${built.targets[role]?.codeHash.slice(0, 12) ?? 'absent'}`);
  assert.deepEqual(differs, [], `The pinned contracts ${pin} compile to other code than ${recorded}. Re-record the corpora `
    + '(npm run recapture) against the new contracts before moving the pin, or pin a commit with the recorded contracts');
  assert.deepEqual(built.vendor, retained.vendor, `The pinned contracts ${pin} vendor other cells than ${recorded}`);
  assert.equal(sha(readFileSync(manifestPath)), inventory.manifestSha256, `The pinned build manifest differs from ${recorded}`);

  // The retained source closure is the pinned checkout's own.
  const sources = Object.keys(inventory.files).filter(file => file.startsWith('source/')).map(file => file.slice('source/'.length));
  assert(sources.length > 100, `${recorded} retains its source closure`);
  const changed = sources.filter(file => !existsSync(join(tolk, file)) || sha(readFileSync(join(tolk, file))) !== inventory.files[`source/${file}`]);
  assert.deepEqual(changed, [], `The pinned contracts ${pin} differ from ${recorded} in these sources`);

  // The verifier the corpora use, on the pinned checkout's own sources and build.
  const snapshot = readCurrentCaptureManifest({ nativeRoot: tolk, manifestPath, artifactRoot: join(tolk, 'build'),
    expectedManifestSha256: inventory.manifestSha256 });
  assertCurrentCaptureTargets(snapshot, Object.keys(snapshot.manifest.targets));
  console.log(`contracts pin ok: ${pin} builds ${recorded}: ${roles.length} targets, build ${built.buildHash.slice(0, 12)}, `
    + `${sources.length} source files`);
}

main();

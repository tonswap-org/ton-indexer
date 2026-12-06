import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { assertCurrentCaptureTargets, currentCaptureSha256 as sha, readCurrentCaptureManifest } from './current-capture-build';

/*
 * Produces a retained capture build (the layout of fixtures/current-capture-build) from a contracts checkout:
 *
 *   npx tsx src/scripts/current-capture-build-producer.ts <tonswap_tolk checkout> <new output directory>
 *
 * 1. Builds every contract target, test harnesses included (`npm run build -- --all`), in the checkout.
 * 2. Copies build/manifest.json unchanged, each target's compiled BOC, and the source closure the
 *    verifier reads: every non-generated compiler input, contracts/targets.ts, config/opcodes*.json,
 *    scripts/build/compiler.json and the vendored jetton sources and cells.
 * 3. Writes inventory.json (sha256 of every retained file) and authenticates the result with the same
 *    verifier the corpora use (readCurrentCaptureManifest + assertCurrentCaptureTargets on every target).
 *
 * The output is a new capture build. Corpora are bound to the manifest digest they were produced
 * against, so a new build only becomes the fixture together with corpora re-produced against it.
 */
const [contractsArg, outputArg] = process.argv.slice(2);
assert(contractsArg && outputArg, 'usage: current-capture-build-producer.ts <tonswap_tolk checkout> <new output directory>');
const contracts = realpathSync(resolve(contractsArg)), output = resolve(outputArg);
assert(isAbsolute(output) && !existsSync(output), `${output} already exists; a capture build is never overwritten`);
const git = (...args: string[]) => execFileSync('git', ['-C', contracts, ...args], { encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
const dirty = git('status', '--porcelain', '--', 'contracts', 'config', 'scripts/build', 'package.json', 'package-lock.json');
assert.equal(dirty, '', `The contracts checkout has uncommitted changes, so its build is not ${commit}`);

execFileSync('npm', ['run', 'build', '--', '--all'], { cwd: contracts, stdio: 'inherit' });

const manifestBytes = readFileSync(join(contracts, 'build/manifest.json'));
const manifest = JSON.parse(manifestBytes.toString('utf8'));
const physicalFile = (file: string) => {
  const path = join(contracts, file);
  assert(lstatSync(path).isFile() && realpathSync(path) === path, `${file} must be a physical file in the checkout`);
  return path;
};
const vendorFiles = (folder: string): string[] => readdirSync(join(contracts, folder), { withFileTypes: true }).flatMap(entry =>
  entry.name.startsWith('.') ? [] : entry.isDirectory() ? vendorFiles(join(folder, entry.name)) : [join(folder, entry.name)]);
const sources = new Set<string>(['contracts/targets.ts', 'config/opcodes.json', 'scripts/build/compiler.json', ...vendorFiles('contracts/vendor')]);
if (existsSync(join(contracts, 'config/opcodes.retired.json'))) sources.add('config/opcodes.retired.json');
for (const target of Object.values<any>(manifest.targets))
  for (const file of Object.keys(target.inputs)) if (!file.startsWith('contracts/generated/')) sources.add(file);

const files: Record<string, string> = {};
const retain = (from: string, to: string) => {
  mkdirSync(dirname(join(output, to)), { recursive: true });
  copyFileSync(from, join(output, to));
  files[to] = sha(readFileSync(join(output, to)));
};
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'manifest.json'), manifestBytes, { flag: 'wx' });
files['manifest.json'] = sha(manifestBytes);
for (const role of Object.keys(manifest.targets)) retain(physicalFile(`build/${role}.boc`), `artifacts/${role}.boc`);
for (const file of [...sources].sort()) retain(physicalFile(file), `source/${file}`);
const inventory = { schema: 'tonswap-retained-capture-build-v1', originalRoot: contracts, contractsCommit: commit, manifestSha256: sha(manifestBytes),
  files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) };
writeFileSync(join(output, 'inventory.json'), `${JSON.stringify(inventory, null, 2)}\n`, { flag: 'wx' });

const snapshot = readCurrentCaptureManifest({ nativeRoot: join(output, 'source'), artifactRoot: join(output, 'artifacts'),
  manifestPath: join(output, 'manifest.json'), expectedManifestSha256: sha(manifestBytes) });
const roles = Object.keys(snapshot.manifest.targets);
assertCurrentCaptureTargets(snapshot, roles);
console.log(JSON.stringify({ contractsCommit: commit, manifestSha256: snapshot.sha256, buildHash: snapshot.manifest.buildHash,
  targets: roles.length, sourceFiles: Object.keys(files).filter(f => f.startsWith('source/')).length, output }, null, 2));

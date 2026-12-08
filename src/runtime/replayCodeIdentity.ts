import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { runningLedgerBuild } from '../ledger/buildIdentity';

/** Compiled modules that decide what a stored replay holds: the replay engine
 * and store, every replay class, and every caller that binds one (its `make`,
 * binding or archive reader). Their local requires are followed transitively. */
export const REPLAY_CODE_ROOTS = Object.freeze([
  'dist/runtime/accountReplayIndex.js', 'dist/runtime/pgReplayStore.js', 'dist/ledger/currentT3Receipts.js',
  'dist/runtime/launchpadHolderRecoveryEvidence.js', 'dist/runtime/launchpadOwedArchiveEvidence.js', 'dist/runtime/orderChain.js',
  'dist/runtime/t3OperationEvidence.js', 'dist/runtime/currentWalletClaimSelection.js', 'dist/runtime/optionsWalletClaimEvidence.js',
  'dist/runtime/poolWalletClaimEvidence.js', 'dist/runtime/perpsWalletClaimEvidence.js', 'dist/runtime/launchpadWalletClaimEvidence.js',
  'dist/runtime/owedWalletClaimEvidence.js', 'dist/runtime/owedEvidence.js',
]);
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

/** Follow the installed runtime graph from each importer. Nested versions, optional
 * and peer packages can differ between installations with identical direct versions. */
function installedPackages(root: string) {
  const packages = new Map<string, string>();
  const resolutions = new Map<string, string | null>();
  const key = (file: string) => relative(root, file).split(sep).join('/');
  function visit(importer: string, name: string, optional = false) {
    const edge = JSON.stringify([key(importer), name]);
    if (resolutions.has(edge)) return;
    const search = createRequire(importer).resolve.paths(name) ?? [];
    const installed = search.map(dir => join(dir, name, 'package.json')).find(path => existsSync(path));
    if (!installed) {
      if (!optional) throw Error('Replay dependency is not installed: ' + name);
      resolutions.set(edge, null);
      return;
    }
    const file = realpathSync(installed), id = key(dirname(file));
    resolutions.set(edge, id);
    if (packages.has(id)) return;
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') throw Error('Malformed replay dependency: ' + name);
    packages.set(id, pkg.name + '@' + pkg.version);
    const dependencies = { ...pkg.peerDependencies, ...pkg.dependencies, ...pkg.optionalDependencies };
    for (const dependency of Object.keys(dependencies)) {
      const optionalPeer = !Object.hasOwn(pkg.dependencies ?? {}, dependency) && pkg.peerDependenciesMeta?.[dependency]?.optional === true;
      visit(file, dependency, optionalPeer || Object.hasOwn(pkg.optionalDependencies ?? {}, dependency));
    }
  }
  return { visit, packages, resolutions };
}

/** Identity of the compiled code a stored replay depends on: the authenticated
 * hash of every module reachable from the roots, and
 * the installed runtime dependency graph they resolve. A deploy that changes none of them keeps the
 * stored derived state; any change to them starts an empty generation. */
export function replayCodeIdentity(root: string, files: Readonly<Record<string, string>>, roots: readonly string[] = REPLAY_CODE_ROOTS) {
  const code = new Map<string, string>(), queue = [...roots];
  const { visit, packages, resolutions } = installedPackages(root);
  while (queue.length) {
    const file = queue.pop()!;
    if (code.has(file)) continue;
    const expected = files[file];
    if (!expected) throw Error('Replay code is not part of the authenticated build: ' + file);
    const bytes = readFileSync(join(root, file));
    if (sha(bytes) !== expected) throw Error('Replay code differs from the authenticated build: ' + file);
    code.set(file, expected);
    for (const [, spec] of bytes.toString('utf8').matchAll(/\brequire\("([^"]+)"\)/g)) {
      if (spec.startsWith('.')) {
        const base = posix.normalize(posix.join(posix.dirname(file), spec));
        const target = [base + '.js', base + '/index.js', base].find(candidate => files[candidate]);
        if (!target) throw Error('Replay code requires a module outside the authenticated build: ' + spec);
        queue.push(target);
      } else if (!spec.startsWith('node:') && !builtinModules.includes(spec)) {
        const name = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
        visit(join(root, file), name);
      }
    }
  }
  const sorted = <V>(map: Map<string, V>) => [...map].sort(([a], [b]) => a < b ? -1 : 1);
  return { sha256: sha(JSON.stringify({ code: sorted(code), packages: sorted(packages), resolutions: sorted(resolutions) })), modules: [...code.keys()].sort(), packages: Object.fromEntries(sorted(packages)) };
}

let running: string | undefined;
/** The compiled worker's replay code identity, computed once; undefined when
 * not running from an authenticated compiled build (tsx tests). */
export function runningReplayCode() {
  if (!runningLedgerBuild) return undefined;
  return running ??= replayCodeIdentity(resolve(__dirname, '../..'), runningLedgerBuild.identity.files).sha256;
}

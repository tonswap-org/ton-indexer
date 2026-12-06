import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, posix, resolve } from 'node:path';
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

function installedVersion(root: string, name: string) {
  for (let directory = root; ; directory = dirname(directory)) {
    const file = join(directory, 'node_modules', name, 'package.json');
    if (existsSync(file)) {
      const manifest = JSON.parse(readFileSync(file, 'utf8'));
      if (manifest.name !== name || typeof manifest.version !== 'string') throw Error('Replay dependency manifest is malformed: ' + name);
      return manifest.version as string;
    }
    if (dirname(directory) === directory) throw Error('Replay dependency is not installed: ' + name);
  }
}

/** Identity of the compiled code a stored replay depends on: the authenticated
 * hash of every module reachable from the roots, and the installed version of
 * every package they require. A deploy that changes none of them keeps the
 * stored derived state; any change to them starts an empty generation. */
export function replayCodeIdentity(root: string, files: Readonly<Record<string, string>>, roots: readonly string[] = REPLAY_CODE_ROOTS) {
  const code = new Map<string, string>(), packages = new Map<string, string>(), queue = [...roots];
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
        if (!packages.has(name)) packages.set(name, installedVersion(root, name));
      }
    }
  }
  const sorted = <V>(map: Map<string, V>) => [...map].sort(([a], [b]) => a < b ? -1 : 1);
  return { sha256: sha(JSON.stringify({ code: sorted(code), packages: sorted(packages) })), modules: [...code.keys()].sort(), packages: Object.fromEntries(sorted(packages)) };
}

let running: string | undefined;
/** The compiled worker's replay code identity, computed once; undefined when
 * not running from an authenticated compiled build (tsx tests). */
export function runningReplayCode() {
  if (!runningLedgerBuild) return undefined;
  return running ??= replayCodeIdentity(resolve(__dirname, '../..'), runningLedgerBuild.identity.files).sha256;
}

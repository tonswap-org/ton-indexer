/**
 * Moves the recorded contracts commit to a later commit of the contracts release line that changes only proofs and
 * documents (no bytecode, no producer), and refuses anything else. One command per repository, run from the indexer:
 *
 *   npx tsx src/scripts/recapture/repinContracts.ts indexer <contracts checkout>
 *   npx tsx src/scripts/recapture/repinContracts.ts web <contracts checkout> <web checkout>
 *
 * The contracts checkout must be clean, at the new commit, and built there (npm run build -- --all). Refused when: the
 * new commit does not descend from the recorded one; any path between them changes outside formal/, scripts/formal/,
 * docs/ or a Markdown document outside contracts/ (every other path is bytecode, a build input or something a producer
 * runs: contracts/, wrappers/, tests/, scripts/, deploy/, config/, package files, ...); the checkout's build manifest
 * has another build hash than the recorded capture build, was built from other bytes, or compiles other code.
 *
 * indexer: current-capture-build/inventory.json (the commit the capture build and every contracts capture came from),
 *   current-t3/source-closure/inventory.json and its digest pin in support/currentT3Fixture.ts, current-launchpad-lp-v2/
 *   build.json, and the two fixtures whose --verify compares the checkout's HEAD: contract-layouts-native.json.gz and
 *   classifier-candidate.json.gz, each refreshed from the new checkout and refused unless only the commit changed.
 * web: tests/fixtures/transaction-driven-wire-code.json (its pins must equal the new build's code), tests/fixtures/
 *   owed-archive-appends.json, and every tonswap_tolk `ref:` in .github/workflows/ci.yml.
 * Commits recorded inside original captures and producer source snapshots (manifest source.contracts, receipts) stay:
 * they say what ran, and loaders pin their digests.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Cell } from '@ton/core';
import { sha256 } from './pool';

const INDEXER = resolve(__dirname, '../../..'), FIXTURES = join(INDEXER, 'src/scripts/fixtures');
const TSX = join(INDEXER, 'node_modules/.bin/tsx');
/** The only paths a later commit may change. */
export const PROOF_OR_DOCUMENT = (path: string) => /^(?:formal|scripts\/formal|docs)\//.test(path) || (path.endsWith('.md') && !path.startsWith('contracts/'));

function checkTarget(contracts: string, recorded: string, buildHash: string, codeHashes: Record<string, string>) {
  const git = (...args: string[]) => execFileSync('git', ['-C', contracts, ...args], { encoding: 'utf8' }).trim();
  assert.match(recorded, /^[0-9a-f]{40}$/, 'recorded contracts commit');
  const next = git('rev-parse', 'HEAD');
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'the contracts checkout is clean');
  try { git('merge-base', '--is-ancestor', recorded, next); } catch { throw Error(`${next} does not descend from the recorded ${recorded}`); }
  const changed = git('diff', '--name-only', recorded, next).split('\n').filter(Boolean), refused = changed.filter(path => !PROOF_OR_DOCUMENT(path));
  assert.deepEqual(refused, [], `${recorded.slice(0, 8)}..${next.slice(0, 8)} changes more than proofs and documents`);
  const manifest = JSON.parse(readFileSync(join(contracts, 'build/manifest.json'), 'utf8'));
  assert.equal(manifest.buildHash, buildHash, 'the checkout build has the recorded build hash');
  for (const [name, target] of Object.entries<any>(manifest.targets)) {
    for (const [input, digest] of Object.entries<string>(target.inputs)) {
      const file = join(contracts, input);
      if (existsSync(file)) assert.equal(sha256(readFileSync(file)), digest, `${name}: built from other bytes of ${input}`);
    }
    assert.equal(Cell.fromBoc(readFileSync(join(contracts, 'build', `${name}.boc`)))[0].hash().toString('hex'), target.codeHash, `${name}: build artifact`);
  }
  for (const [name, hash] of Object.entries(codeHashes)) assert.equal(manifest.targets[name]?.codeHash, hash, `${name}: recorded code`);
  return { next, changed };
}

/** Replaces the one occurrence of `from` in a text file. */
function replaceOnce(file: string, from: string, to: string) {
  const text = readFileSync(file, 'utf8');
  assert.equal(text.split(from).length - 1, 1, `${file}: exactly one ${from}`);
  writeFileSync(file, text.replace(from, to));
}
const gzJson = (file: string) => JSON.parse(gunzipSync(readFileSync(file)).toString('utf8'));
/** Re-runs a fixture's --refresh against the new checkout; refused unless nothing but contractsCommit moved. */
function refreshOnlyCommit(script: string, fixture: string, contracts: string, recorded: string, next: string) {
  const before = gzJson(fixture);
  assert.equal(before.contractsCommit, recorded, `${fixture}: recorded commit`);
  execFileSync(TSX, [join(INDEXER, 'src/scripts', script), '--refresh'], { cwd: INDEXER, stdio: 'inherit', env: { ...process.env, TONSWAP_TOLK_DIR: contracts } });
  const after = gzJson(fixture);
  assert.equal(after.contractsCommit, next);
  assert.deepEqual({ ...after, contractsCommit: recorded }, before, `${script}: the new checkout produces other cells`);
}
/** Runs `work` and puts every file back as it was if it throws. */
function allOrNothing(files: string[], work: () => void) {
  const saved = files.map(file => [file, readFileSync(file)] as const);
  try { work(); } catch (error) { for (const [file, bytes] of saved) writeFileSync(file, bytes); throw error; }
}

function indexer(contracts: string) {
  const inventoryFile = join(FIXTURES, 'current-capture-build/inventory.json'), inventory = JSON.parse(readFileSync(inventoryFile, 'utf8'));
  const captured = JSON.parse(readFileSync(join(FIXTURES, 'current-capture-build/manifest.json'), 'utf8'));
  const recorded: string = inventory.contractsCommit;
  const { next, changed } = checkTarget(contracts, recorded, captured.buildHash,
    Object.fromEntries(Object.entries<any>(captured.targets).map(([name, target]) => [name, target.codeHash])));
  const t3Inventory = join(FIXTURES, 'current-t3/source-closure/inventory.json'), lp = join(FIXTURES, 'current-launchpad-lp-v2/build.json');
  const layouts = join(FIXTURES, 'contract-layouts-native.json.gz'), classifier = join(FIXTURES, 'classifier-candidate.json.gz');
  const loader = join(INDEXER, 'src/scripts/support/currentT3Fixture.ts');
  allOrNothing([inventoryFile, t3Inventory, lp, layouts, classifier, loader], () => {
    // The two fixtures whose --verify compares the checkout HEAD: refused when the new checkout's cells differ.
    refreshOnlyCommit('contract-layouts-native-test.ts', layouts, contracts, recorded, next);
    refreshOnlyCommit('classifier-test.ts', classifier, contracts, recorded, next);
    replaceOnce(inventoryFile, `"contractsCommit": "${recorded}"`, `"contractsCommit": "${next}"`);
    const oldT3 = sha256(readFileSync(t3Inventory));
    replaceOnce(t3Inventory, `"contractsCommit": "${recorded}"`, `"contractsCommit": "${next}"`);
    replaceOnce(loader, `assert.equal(sha(inventoryBytes), '${oldT3}');`, `assert.equal(sha(inventoryBytes), '${sha256(readFileSync(t3Inventory))}');`);
    replaceOnce(lp, `"source": "${recorded}"`, `"source": "${next}"`);
    execFileSync(TSX, [join(INDEXER, 'src/scripts/contract-layouts-native-test.ts'), '--verify'], { cwd: INDEXER, stdio: 'inherit', env: { ...process.env, TONSWAP_TOLK_DIR: contracts } });
    execFileSync(TSX, [join(INDEXER, 'src/scripts/classifier-test.ts'), '--verify'], { cwd: INDEXER, stdio: 'inherit', env: { ...process.env, TONSWAP_TOLK_DIR: contracts } });
  });
  console.log(`indexer: contracts ${recorded} -> ${next} (${changed.length} proof/document paths between them); run npm test`);
}

function web(contracts: string, webRoot: string) {
  const captured = JSON.parse(readFileSync(join(FIXTURES, 'current-capture-build/manifest.json'), 'utf8'));
  const wireFile = join(webRoot, 'tests/fixtures/transaction-driven-wire-code.json'), wire = JSON.parse(readFileSync(wireFile, 'utf8'));
  const recorded: string = wire.contractsCommit;
  const { next, changed } = checkTarget(contracts, recorded, captured.buildHash, wire.pins);
  const owed = join(webRoot, 'tests/fixtures/owed-archive-appends.json'), owedText = readFileSync(owed, 'utf8');
  assert(owedText.includes(`"contractsCommit": "${recorded}"`), `${owed}: names ${recorded}`);
  const ciFile = join(webRoot, '.github/workflows/ci.yml'), ci = readFileSync(ciFile, 'utf8'), pinned = /(repository: tonswap-org\/tonswap_tolk\n\s+ref: )([0-9a-f]{40})/g;
  const refs = [...ci.matchAll(pinned)].map(m => m[2]);
  assert(refs.length > 0, 'CI pins tonswap_tolk by commit');
  writeFileSync(wireFile, `${JSON.stringify({ contractsCommit: next, pins: wire.pins }, null, 2)}\n`);
  writeFileSync(owed, owedText.split(recorded).join(next));
  writeFileSync(ciFile, ci.replace(pinned, `$1${next}`));
  console.log(`web: contracts ${recorded} -> ${next} (${changed.length} proof/document paths between them); CI refs ${[...new Set(refs)].join(', ')} -> ${next}`);
}

const [mode, contracts, webRoot] = process.argv.slice(2);
assert(contracts, 'usage: repinContracts.ts indexer <contracts> | web <contracts> <web>');
if (mode === 'indexer') indexer(resolve(contracts));
else if (mode === 'web') { assert(webRoot, 'the web checkout'); web(resolve(contracts), resolve(webRoot)); }
else throw Error(`Unknown mode ${mode}`);

import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Every committed record (fixture, receipt, lock, collector export) names a file relative to a named root, never by the
 * absolute path of the machine that recorded it:
 *   <run>/...        the re-capture run directory (TONSWAP_RECAPTURE_RUN, which src/scripts/recapture/recapture.ts sets
 *                    for every step it runs),
 *   <indexer>/...    this checkout,
 *   <web>/...        the sibling tonswap_web checkout,
 *   <contracts>/...  the sibling tonswap_tolk checkout.
 * recordedPath writes that form; resolveRecorded reads it back on the machine at hand. A path under none of the roots is
 * refused: a record that would need it names a file the readers could not find anyway.
 */
export const RECAPTURE_RUN_ENV = 'TONSWAP_RECAPTURE_RUN';
const INDEXER = resolve(__dirname, '../../..');
const ROOT_NAMES = ['run', 'indexer', 'web', 'contracts'] as const;
type RootName = typeof ROOT_NAMES[number];

const physical = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path);
function rootDirectory(name: RootName): string | undefined {
  if (name === 'run') {
    const run = process.env[RECAPTURE_RUN_ENV];
    if (run === undefined) return undefined;
    assert(isAbsolute(run), `${RECAPTURE_RUN_ENV} must be an absolute directory`);
    return physical(run);
  }
  return physical({ indexer: INDEXER, web: join(INDEXER, '../tonswap_web'), contracts: join(INDEXER, '../tonswap_tolk') }[name]);
}

/** `<root>/relative/path` for an absolute path under a named root (the deepest root wins: a run may lie inside a checkout). */
export function recordedPath(path: string): string {
  assert(isAbsolute(path), `recordedPath takes an absolute path, not ${path}`);
  const file = physical(path);
  const roots = ROOT_NAMES.flatMap(name => { const dir = rootDirectory(name); return dir ? [{ name, dir }] : []; })
    .sort((a, b) => b.dir.length - a.dir.length);
  for (const { name, dir } of roots) {
    if (file === dir) return `<${name}>`;
    if (file.startsWith(dir + sep)) return `<${name}>/${relative(dir, file).split(sep).join('/')}`;
  }
  throw Error(`${path} lies under no named root (<run> is ${RECAPTURE_RUN_ENV}${process.env[RECAPTURE_RUN_ENV] ? '' : ', unset'}; <indexer>, <web>, <contracts> are the sibling checkouts)`);
}

/** The absolute path a recorded `<root>/...` path names here. */
export function resolveRecorded(recorded: string): string {
  const match = /^<(run|indexer|web|contracts)>((?:\/[^/]+)*)$/.exec(recorded);
  assert(match && !match[2].split('/').includes('..'), `not a recorded path: ${recorded}`);
  const dir = rootDirectory(match[1] as RootName);
  assert(dir, `${recorded} names the re-capture run; set ${RECAPTURE_RUN_ENV} to its directory`);
  return match[2] ? join(dir, ...match[2].slice(1).split('/')) : dir;
}

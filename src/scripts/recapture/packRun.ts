import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import { sha256 } from './pool';

/** The generic producer runner every recaptured corpus retains (its digest is pinned by the loaders that keep it). */
export const RUNNER = join(__dirname, 'producer-runner.py');

/** A finished producer run: its receipt, lock and log, checked the way every loader checks them. */
export function readRun(run: string) {
  const receiptBytes = readFileSync(join(run, 'completion.json')), lockBytes = readFileSync(join(run, 'source-lock.json'));
  const receipt = JSON.parse(receiptBytes.toString('utf8')), lock = JSON.parse(lockBytes.toString('utf8'));
  const logName = ['native.log', 'producer.log'].find(name => existsSync(join(run, name)));
  assert(logName, `${run}: producer log`);
  const log = readFileSync(join(run, logName));
  assert.equal(receipt.exitCode, 0, `${run}: producer exit code`);
  assert.deepEqual(receipt.changedSources, [], `${run}: sources changed during the run`);
  assert.equal(receipt.sourceLockSha256, sha256(lockBytes)); assert.equal(receipt.logSha256, sha256(log));
  for (const output of receipt.outputs) {
    const bytes = readFileSync(join(run, output.path));
    assert.equal(bytes.length, output.bytes); assert.equal(sha256(bytes), output.sha256, `${run}: output changed: ${output.path}`);
  }
  return { run, receipt, receiptBytes, lock, lockBytes, log, logName };
}

/** Every retained file of the run's source closure: `source/...` copies and `virtual/...` compiler inputs. */
export function closureFiles(run: string): string[] {
  const walk = (folder: string): string[] => readdirSync(join(run, folder), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(join(folder, entry.name)) : entry.isFile() ? [join(folder, entry.name)] : []);
  return ['source', 'virtual'].filter(folder => existsSync(join(run, folder))).flatMap(walk).sort();
}

/** `{schema, files: {path: base64}}`: the closure plus named run files, as the owed/route/basket/order loaders read it. */
export function writeSourceArchive(run: string, schema: string, extra: Record<string, string>, output: string) {
  const files: Record<string, string> = {};
  for (const file of closureFiles(run)) files[file] = readFileSync(join(run, file)).toString('base64');
  for (const [name, path] of Object.entries(extra)) files[name] = readFileSync(path).toString('base64');
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
  const bytes = gzipSync(Buffer.from(JSON.stringify({ schema, files: sorted })), { level: 9 });
  writeFileSync(output, bytes);
  return { sha256: sha256(bytes), files: Object.keys(sorted).length };
}

/** A reproducible tar.gz of the run's closure (sorted names, fixed owner and time). */
export function writeSourceTar(run: string, output: string) {
  const files = closureFiles(run), list = join(dirname(output), '.tar-list');
  writeFileSync(list, files.join('\n') + '\n');
  try {
    execFileSync('tar', ['--uid', '0', '--gid', '0', '--uname', '', '--gname', '', '--numeric-owner', '-c', '-f', output + '.tar', '-C', run, '-T', list],
      { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  } finally { rmSync(list); }
  const tarBytes = readFileSync(output + '.tar'); rmSync(output + '.tar');
  const bytes = gzipSync(tarBytes, { level: 9 }); writeFileSync(output, bytes);
  return { sha256: sha256(bytes), files: files.length, originalBytes: files.reduce((n, f) => n + statSync(join(run, f)).size, 0) };
}

/** Replaces a fixture directory's generated files (never the README) with a fresh set. */
export function resetFixture(folder: string, keep: string[] = ['README.md']) {
  mkdirSync(folder, { recursive: true });
  for (const entry of readdirSync(folder)) if (!keep.includes(entry)) rmSync(join(folder, entry), { recursive: true, force: true });
}

export function copyInto(from: string, to: string) { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); return sha256(readFileSync(to)); }

export const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
export const rel = (root: string, path: string) => relative(root, path).split('\\').join('/');

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The indexer checkout's src/scripts directory (the loaders and the fixtures live under it). */
export const SCRIPTS = join(__dirname, '..');

/**
 * Rewrites one pinned value in a loader. The pattern must match exactly once, so a loader that changed shape
 * fails the re-capture instead of silently keeping a stale pin. Returns whether the file changed.
 */
export function repin(file: string, pattern: RegExp, replacement: string | ((...match: string[]) => string)) {
  const path = join(SCRIPTS, file), before = readFileSync(path, 'utf8');
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
  assert.equal([...before.matchAll(global)].length, 1, `${file}: ${pattern} must match exactly once`);
  const after = before.replace(pattern, replacement as any);
  if (after !== before) writeFileSync(path, after);
  return after !== before;
}

/** Replaces every occurrence of one pinned literal (for example the capture-build manifest digest) in the given files. */
export function repinLiteral(files: string[], from: string, to: string) {
  const changed: string[] = [];
  for (const file of files) {
    const path = join(SCRIPTS, file), before = readFileSync(path, 'utf8');
    if (!before.includes(from)) continue;
    writeFileSync(path, before.split(from).join(to)); changed.push(file);
  }
  return changed;
}

/** The archive-style loaders (current-owed, -route, -t3-basket, -order-delayed-init) pin their two archive digests and the suite's test count. */
export function repinArchiveLoader(loader: string, pins: { sourceSha256: string; originalsSha256: string; tests: string | number; cases: number; outputs?: number }) {
  repin(loader, /const sourceHash = '[0-9a-f]{64}';/, `const sourceHash = '${pins.sourceSha256}';`);
  repin(loader, /const originalsHash = '[0-9a-f]{64}';/, `const originalsHash = '${pins.originalsSha256}';`);
  repin(loader, /includes\('Tests {2}\d+ passed \(\d+\)'\)/, `includes('Tests  ${pins.tests} passed (${pins.tests})')`);
  repin(loader, /assert\.equal\(pooled\.cases\.length, \d+\);/, `assert.equal(pooled.cases.length, ${pins.cases});`);
  if (pins.outputs !== undefined) repin(loader, /assert\.equal\(receipt\.outputs\.length, \d+\);/, `assert.equal(receipt.outputs.length, ${pins.outputs});`);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `<label><optional space><number>`, for example `receipt.tests,19` or `files.length, 345`: exactly one occurrence. */
export function repinCount(file: string, label: string, value: number) {
  return repin(file, new RegExp(`${escape(label)}(\\s?)\\d+\\b`), (_: string, space: string) => `${label}${space}${value}`);
}

/** The Vitest summary a loader matches, written in source as `Tests\s+N passed \(N\)`. */
export function repinTests(file: string, value: number) {
  return repin(file, /Tests\\s\+\d+ passed \\\(\d+\\\)/, `Tests\\s+${value} passed \\(${value}\\)`);
}

/** A file digest a loader pins as a literal: the old fixture's digest must appear in every listed loader. */
export function repinDigest(files: string[], before: string, after: string) {
  for (const file of files) assert(readFileSync(join(SCRIPTS, file), 'utf8').includes(before), `${file} pins ${before}`);
  return repinLiteral(files, before, after);
}

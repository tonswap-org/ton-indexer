/**
 * Every committed corpus that names the native transaction worker it ran on names the one the contracts pin: the binary
 * of tests/fixtures/native/transaction-worker-build.json in the contracts checkout (TONSWAP_TOLK_DIR, default
 * ../tonswap_tolk), whose file there must be that binary. A corpus naming another worker was recorded on a binary its
 * capture cannot run again; `npm run recapture` records every corpus again on the pinned one.
 *
 * Every file git tracks is searched, and so is every file inside it: gzip and brotli data, tar members and base64
 * strings (gzip ones included), to any depth. A text names a worker by
 * - an object whose `path` ends in the file name ton-transaction-worker (source locks and inventories, a retained
 *   worker build record's `binary`): its `sha256`;
 * - a key ending in that file name (source maps): its value, or the value's `sha256`;
 * - a `workerSha256` field (a corpus, or the loader that pins it).
 * Runs in the contracts-validator job (npm run test:contracts), the job with the pinned contracts checkout.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';

const ROOT = resolve(__dirname, '../..');
const WORKER = 'ton-transaction-worker';
const NEEDLES = [WORKER, 'workerSha256'].map(name => Buffer.from(name));
const BASE64 = /[A-Za-z0-9+/=]/;
const HEX = /^[0-9a-f]{64}$/;

/** The base64 text that encodes `pattern` at each of the three byte alignments (the characters no neighbour changes). */
const encodings = (pattern: Buffer) => [0, 1, 2].map(k =>
  Buffer.from(Buffer.concat([Buffer.alloc(k), pattern]).toString('base64').slice(Math.ceil(8 * k / 6), Math.floor(8 * (k + pattern.length) / 6))));
const ENCODED = NEEDLES.flatMap(encodings);
const GZIP_BASE64 = Buffer.from('H4sI');

const isGzip = (bytes: Buffer) => bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
const isTar = (bytes: Buffer) => bytes.length >= 512 && bytes.toString('latin1', 257, 262) === 'ustar';

function* positions(bytes: Buffer, needle: Buffer) {
  for (let at = bytes.indexOf(needle); at >= 0; at = bytes.indexOf(needle, at + 1)) yield at;
}

/** The base64 run around `at`, decoded. */
function base64Around(bytes: Buffer, at: number): Buffer {
  let start = at, end = at;
  while (start > 0 && BASE64.test(String.fromCharCode(bytes[start - 1]))) start--;
  while (end < bytes.length && BASE64.test(String.fromCharCode(bytes[end]))) end++;
  return Buffer.from(bytes.toString('latin1', start, end), 'base64');
}

function* tarMembers(tar: Buffer): Generator<{ name: string; data: Buffer }> {
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every(byte => byte === 0)) return;
    const field = (offset: number, length: number) => header.toString('latin1', offset, offset + length).replace(/\0[\s\S]*$/, '');
    const size = parseInt(field(124, 12).trim() || '0', 8), prefix = field(345, 155);
    yield { name: (prefix ? `${prefix}/` : '') + field(0, 100), data: tar.subarray(at + 512, at + 512 + size) };
    at += 512 + Math.ceil(size / 512) * 512;
  }
}

/** The gzip data in `bytes`, or nothing when they only begin like gzip (a base64 run can, by chance). */
function gunzipped(bytes: Buffer, embedded: boolean): Buffer | undefined {
  if (!embedded) return gunzipSync(bytes);
  try { return gunzipSync(bytes); } catch { return undefined; }
}

export type WorkerName = { where: string; sha256: unknown };
const isWorker = (path: string) => path.split('/').pop() === WORKER;

/** The workers a parsed JSON value names; a string holding JSON text is read as JSON too. */
function walk(value: unknown, where: string, found: WorkerName[]): void {
  if (typeof value === 'string') {
    if (NEEDLES.some(needle => value.includes(needle.toString()))) named(value, `${where} (string)`, found);
    return;
  }
  if (Array.isArray(value)) { for (const item of value) walk(item, where, found); return; }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (typeof record.path === 'string' && isWorker(record.path)) found.push({ where, sha256: record.sha256 });
  for (const [key, item] of Object.entries(record)) {
    if (key === 'workerSha256') found.push({ where, sha256: item });
    else if (isWorker(key)) found.push({ where, sha256: item !== null && typeof item === 'object' ? (item as Record<string, unknown>).sha256 : item });
    walk(item, where, found);
  }
}

/** The workers a text names: as JSON when it is JSON, otherwise (a loader's source, a log) by the same three forms. */
function named(text: string, where: string, found: WorkerName[]) {
  if (/^\s*[[{]/.test(text)) {
    let parsed: unknown, json = true;
    try { parsed = JSON.parse(text); } catch { json = false; }
    if (json) return walk(parsed, where, found);
  }
  for (const m of text.matchAll(/workerSha256\b[^\n]*?['"`]([0-9a-f]{64})['"`]/g)) found.push({ where, sha256: m[1] });
  for (const m of text.matchAll(/ton-transaction-worker['"`]\s*:\s*['"`]([0-9a-f]{64})['"`]/g)) found.push({ where, sha256: m[1] });
  for (const m of text.matchAll(/\{[^{}]*ton-transaction-worker['"`][^{}]*\}/g)) {
    const sha256 = /\bsha256['"`]?\s*:\s*['"`]([0-9a-f]{64})['"`]/.exec(m[0])?.[1];
    if (/\bpath['"`]?\s*:\s*['"`][^'"`]*ton-transaction-worker['"`]/.test(m[0])) found.push({ where, sha256 });
  }
}

/**
 * Every transaction worker `bytes` and what they contain name. `embedded` bytes were decoded from base64 inside a file;
 * a committed file that is not the gzip data it begins as fails the scan.
 */
export function workerNames(bytes: Buffer, where: string, found: WorkerName[] = [], embedded = false): WorkerName[] {
  const inflated = isGzip(bytes) ? gunzipped(bytes, embedded) : undefined;
  if (inflated) return workerNames(inflated, `${where} (gunzip)`, found);
  if (where.endsWith('.br')) return workerNames(brotliDecompressSync(bytes), `${where} (brotli)`, found);
  if (isTar(bytes)) {
    for (const member of tarMembers(bytes)) workerNames(member.data, `${where} > ${member.name}`, found);
    return found;
  }
  if (NEEDLES.some(needle => bytes.includes(needle))) named(bytes.toString('utf8'), where, found);
  const decoded = new Set<number>();
  for (const needle of [...ENCODED, GZIP_BASE64]) for (const at of positions(bytes, needle)) {
    if (needle === GZIP_BASE64 && at > 0 && BASE64.test(String.fromCharCode(bytes[at - 1]))) continue;
    let start = at;
    while (start > 0 && BASE64.test(String.fromCharCode(bytes[start - 1]))) start--;
    if (decoded.has(start)) continue;
    decoded.add(start);
    const inner = base64Around(bytes, at);
    if (needle !== GZIP_BASE64 || isGzip(inner)) workerNames(inner, `${where} (base64)`, found, true);
  }
  return found;
}

function selfTest() {
  const a = 'a1'.repeat(32), b = 'b2'.repeat(32), text = (s: string) => Buffer.from(s);
  const shas = (bytes: Buffer, where = 'x') => workerNames(bytes, where).map(name => name.sha256);
  const tar = (name: string, data: Buffer) => {
    const header = Buffer.alloc(512);
    header.write(name, 0, 'latin1'); header.write(data.length.toString(8).padStart(11, '0'), 124, 'latin1'); header.write('ustar', 257, 'latin1');
    return Buffer.concat([header, data, Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length), Buffer.alloc(1024)]);
  };
  const path = `<contracts>/tests/fixtures/native/${WORKER}`;
  const lock = JSON.stringify({ files: [{ path, bytes: 7, sha256: a }, { path: `${path.replace(WORKER, 'transaction-worker-build.json')}`, sha256: b }] }, null, 2);
  const record = JSON.stringify({ binary: { path: WORKER, sha256: a }, argv: ['-o', WORKER, `CMakeFiles/${WORKER}.dir/x.o`] });
  assert.deepEqual(shas(text(lock)), [a], 'a source lock row');
  assert.deepEqual(shas(text(JSON.stringify({ sources: { [path]: a, [`${path}.cpp`]: b } }))), [a], 'a source map key');
  assert.deepEqual(shas(text(JSON.stringify({ workerSha256: a }))), [a], 'a corpus field');
  assert.deepEqual(shas(text(`assert.equal(corpus.workerSha256, '${a}');`)), [a], 'a loader pin');
  assert.deepEqual(shas(text(record)), [a], 'a worker build record; argv names no worker');
  assert.deepEqual(shas(text(JSON.stringify({ path }))), [undefined], 'a worker named without its digest is reported');
  assert.deepEqual(shas(gzipSync(tar('source/contracts/tests/fixtures/native/transaction-worker-build.json', text(record)))), [a], 'a tar member');
  assert.deepEqual(shas(text(JSON.stringify({ closure: gzipSync(text(lock)).toString('base64') }))), [a], 'gzip in base64');
  for (const pad of ['', 'a', 'ab']) assert.deepEqual(shas(text(JSON.stringify({ file: Buffer.from(pad + record).toString('base64') }))), [a], `base64 at offset ${pad.length}`);
  assert.deepEqual(shas(text(JSON.stringify({ log: record }))), [a], 'JSON text in a string');
  assert.deepEqual(shas(brotliCompressSync(text(lock)), 'x.br'), [a], 'brotli');
  assert.deepEqual(shas(text(`{ path: '${path}', sha256: '${b}' }`)), [b], 'an object literal in source');
  assert.deepEqual(shas(text(`const WORKER = '${path}';`)), [], 'a source naming the file only');
}

function main() {
  // The re-capture runs this guard and the web one over the corpora it rewrote, so it never ends on another worker.
  const recapture = readFileSync(join(__dirname, 'recapture/recapture.ts'), 'utf8');
  assert.match(/const CONSUMERS = \[([\s\S]*?)\n\];/.exec(recapture)?.[1] ?? '', /'corpus-worker-test\.ts'/, 'the re-capture runs corpus-worker-test');
  assert.match(/const WEB = \[([\s\S]*?)\]\.map/.exec(recapture)?.[1] ?? '', /'committedWorker'/, 'the re-capture runs the web committedWorker test');
  selfTest();
  const tolk = resolve(process.env.TONSWAP_TOLK_DIR ?? join(ROOT, '../tonswap_tolk'));
  const recordPath = join(tolk, 'tests/fixtures/native/transaction-worker-build.json');
  assert(existsSync(recordPath), `A contracts checkout with its worker build record at ${recordPath} (TONSWAP_TOLK_DIR)`);
  const binary = JSON.parse(readFileSync(recordPath, 'utf8')).binary as { path: string; sha256: string; bytes: number };
  assert.match(binary.sha256, HEX);
  const executable = readFileSync(join(tolk, 'tests/fixtures/native', binary.path));
  assert.equal(createHash('sha256').update(executable).digest('hex'), binary.sha256, `${binary.path} in ${tolk} is not the binary its build record names`);

  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT }).toString('utf8').split('\0').filter(Boolean);
  let names = 0, naming = 0;
  const wrong: string[] = [];
  for (const file of files) {
    const path = join(ROOT, file);
    let stat;
    try { stat = lstatSync(path); } catch { continue; }
    if (!stat.isFile()) continue;
    const found = workerNames(readFileSync(path), file);
    names += found.length; naming += found.length > 0 ? 1 : 0;
    const other = new Set(found.filter(name => name.sha256 !== binary.sha256)
      .map(name => typeof name.sha256 === 'string' && HEX.test(name.sha256) ? name.sha256.slice(0, 12) : `no digest (${String(name.sha256)})`));
    if (other.size) wrong.push(`${file}: ${[...other].join(', ')}`);
  }
  assert(names > 0, 'No committed file names a transaction worker: the corpora name theirs in a form this test does not read');
  assert.deepEqual(wrong, [], `${wrong.length} of the ${naming} committed files that name a transaction worker name another than the pinned `
    + `${binary.sha256.slice(0, 12)} (${recordPath.slice(tolk.length + 1)}); record those corpora again with npm run recapture`);
  console.log(`corpus worker: ${names} worker names in ${naming} committed files, all the pinned worker ${binary.sha256.slice(0, 12)} (${binary.bytes} bytes)`);
}

main();

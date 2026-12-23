/**
 * GitHub refuses a push that holds a file over 100 MiB, so no tracked file reaches that size.
 *
 * No committed file names a directory of the machine that recorded, built or tested it. Every file git tracks is
 * searched, and so is every file inside it: gzip and brotli data, tar members, and base64 strings (gzip ones included),
 * to any depth. A path under a home root (the macOS and Linux ones) fails the test; a URL with a host is not a path.
 * Records name such files relative to a named root instead (src/scripts/support/recordedPath.ts). Only the deployment
 * directory, which describes its own host, may name that host's paths.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';

const ROOT = join(__dirname, '../..');
const ALLOWED = ['services/platform/deploy/'];
// Spelled from parts so that this file names no home directory itself.
const HOMES = ['Users', 'home'].map(name => Buffer.from(`/${name}/`));
const PUNCTUATION = new Set([...' "\'`()[]{}<>,;=|'].map(c => c.charCodeAt(0)));
const delimiter = (byte: number) => byte < 0x21 || byte > 0x7e || PUNCTUATION.has(byte);
const BASE64 = /[A-Za-z0-9+/=]/;

/** The base64 text that encodes `pattern` at each of the three byte alignments (the characters no neighbour changes). */
const encodings = (pattern: Buffer) => [0, 1, 2].map(k =>
  Buffer.from(Buffer.concat([Buffer.alloc(k), pattern]).toString('base64').slice(Math.ceil(8 * k / 6), Math.floor(8 * (k + pattern.length) / 6))));
const ENCODED = HOMES.flatMap(encodings);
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

/**
 * Every home-directory path in `bytes` and in what it contains, as `<where>: <path, account masked>`. `embedded` bytes
 * were decoded from base64 inside a file; a committed file that is not the gzip data it begins as fails the scan.
 */
export function homePaths(bytes: Buffer, where: string, found: string[] = [], embedded = false): string[] {
  const inflated = isGzip(bytes) ? gunzipped(bytes, embedded) : undefined;
  if (inflated) return homePaths(inflated, `${where} (gunzip)`, found);
  if (where.endsWith('.br')) return homePaths(brotliDecompressSync(bytes), `${where} (brotli)`, found);
  for (const home of HOMES) for (const at of positions(bytes, home)) {
    let start = at, end = at + home.length;
    while (start > 0 && !delimiter(bytes[start - 1])) start--;
    while (end < bytes.length && !delimiter(bytes[end])) end++;
    if (/[a-z][a-z0-9+.-]*:\/\/[^/]/i.test(bytes.toString('latin1', start, at))) continue;
    found.push(`${where}: ${bytes.toString('latin1', start, end).replace(/\/(Users|home)\/[^/]+/, '/$1/<account>')}`);
  }
  if (isTar(bytes)) for (const member of tarMembers(bytes))
    if (isGzip(member.data) || member.name.endsWith('.br')) homePaths(member.data, `${where} > ${member.name}`, found);
  const decoded = new Set<number>();
  for (const needle of [...ENCODED, GZIP_BASE64]) for (const at of positions(bytes, needle)) {
    if (needle === GZIP_BASE64 && at > 0 && BASE64.test(String.fromCharCode(bytes[at - 1]))) continue;
    let start = at;
    while (start > 0 && BASE64.test(String.fromCharCode(bytes[start - 1]))) start--;
    if (decoded.has(start)) continue;
    decoded.add(start);
    const inner = base64Around(bytes, at);
    if (needle !== GZIP_BASE64 || isGzip(inner)) homePaths(inner, `${where} (base64)`, found, true);
  }
  return found;
}

function selfTest() {
  const home = (name: string) => `/${name}/someone/work/run/case.json`;
  const text = (s: string) => Buffer.from(s);
  const tar = (name: string, data: Buffer) => {
    const header = Buffer.alloc(512);
    header.write(name, 0, 'latin1'); header.write(data.length.toString(8).padStart(11, '0'), 124, 'latin1'); header.write('ustar', 257, 'latin1');
    return Buffer.concat([header, data, Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length), Buffer.alloc(1024)]);
  };
  const hits = (bytes: Buffer, where = 'x') => homePaths(bytes, where).length;
  assert.equal(hits(text(`{"cwd":"${home('Users')}"}`)), 1);
  assert.equal(hits(text(`argv CMakeFiles/worker.dir${home('Users')}.o`)), 1, 'a path inside another path');
  assert.equal(hits(text(`RUN v5 ${home('home')}`)), 1);
  assert.equal(hits(text(`file://${home('Users')}`)), 1, 'a file URL names a local path');
  assert.equal(hits(text(`see https://example.org${home('home')} and https://example.org/docs${home('Users')}`)), 0, 'URLs are not paths');
  assert.equal(hits(gzipSync(text(home('Users')))), 1);
  assert.equal(hits(brotliCompressSync(text(home('Users'))), 'x.br'), 1);
  for (const pad of ['', 'a', 'ab']) assert.equal(hits(text(`{"file":"${Buffer.from(pad + home('Users')).toString('base64')}"}`)), 1, `base64 at offset ${pad.length}`);
  assert.equal(hits(text(`{"a":"${gzipSync(text(home('home'))).toString('base64')}"}`)), 1, 'gzip in base64');
  assert.equal(hits(text(`const marker = '${gzipSync(text(home('Users'))).toString('base64').slice(0, 8)}';`)), 0, 'base64 that only begins like gzip');
  assert.equal(hits(gzipSync(tar('source/a.json', text(`{"p":"${home('Users')}"}`)))), 1, 'a tar member');
  assert.equal(hits(tar('b.json.gz', gzipSync(text(home('Users'))))), 1, 'a gzip tar member');
  assert.equal(hits(text('{"path":"<run>/runs/order/captures/order-1.json","cwd":"<web>"}')), 0);
}

selfTest();
const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT }).toString('utf8').split('\0').filter(Boolean);
const found: string[] = [], tooLarge: string[] = [], GITHUB_FILE_LIMIT = 100 * 1024 * 1024;
let scanned = 0;
for (const file of files) {
  const path = join(ROOT, file);
  let stat;
  try { stat = lstatSync(path); } catch { continue; }
  if (!stat.isFile()) continue;
  if (stat.size > GITHUB_FILE_LIMIT) tooLarge.push(`${file} (${stat.size} bytes)`);
  if (ALLOWED.some(prefix => file.startsWith(prefix))) continue;
  homePaths(readFileSync(path), file, found); scanned++;
}
assert.deepEqual(tooLarge, [], 'files GitHub refuses; keep them compressed');
assert.equal(found.length, 0, `${found.length} home-directory paths in committed files:\n${found.slice(0, 40).join('\n')}${found.length > 40 ? '\n...' : ''}`);
console.log(`committed paths: ${scanned} tracked files (and every archive, compressed and base64 file inside them) name no home directory`);

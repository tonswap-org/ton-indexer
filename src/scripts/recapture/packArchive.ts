import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { poolStrings, sha256, writeGzipJson } from './pool';
import { RUNNER, readRun, resetFixture, writeSourceArchive } from './packRun';

/**
 * The archive-style corpora (current-owed, current-order-delayed-init, current-route, current-t3-basket):
 *   source-closure.json.gz  {schema: tonswap-current-<name>-source-archive-v1, files: {path: base64}} with the receipt
 *                           (completion.json), source-lock.json, native.log, the runner, the locked closure
 *                           (source/..., virtual/...) and any non-capture outputs (deployment-records/...);
 *   originals.json.gz       {schema: tonswap-current-<name>-originals-pooled-v1, strings, cases: [{file, sha256, original}]}
 *                           where `original` is the capture JSON with long strings pooled.
 */
export function packArchiveCorpus(run: string, fixture: string, name: string, receiptSchema: string) {
  const r = readRun(run);
  assert.equal(r.receipt.schema, receiptSchema); assert.equal(r.logName, 'native.log');
  const captures = r.receipt.outputs.filter((o: any) => /^captures\/[^/]+\.json$/.test(o.path));
  const records = r.receipt.outputs.filter((o: any) => /^captures\/deployment-[^/]+\//.test(o.path));
  assert.equal(captures.length + records.length, r.receipt.outputs.length, 'every output is a capture or a deployment record');
  resetFixture(fixture);
  const extra: Record<string, string> = { 'completion.json': join(run, 'completion.json'), 'source-lock.json': join(run, 'source-lock.json'),
    'native.log': join(run, 'native.log'), 'producer-runner.py': RUNNER };
  for (const row of records) extra[row.path.replace(/^captures\//, 'deployment-records/')] = join(run, row.path);
  const archive = writeSourceArchive(run, `tonswap-current-${name}-source-archive-v1`, extra, join(fixture, 'source-closure.json.gz'));
  const rows = captures.map((o: any) => ({ file: o.path.slice('captures/'.length), bytes: readFileSync(join(run, o.path)) }));
  for (const row of rows) assert.equal(Buffer.from(JSON.stringify(JSON.parse(row.bytes.toString('utf8')), null, 2) + '\n').equals(row.bytes), true,
    `${row.file}: capture bytes are the canonical two-space JSON the loader re-serializes`);
  const { strings, pooled } = poolStrings(rows.map((row: any) => JSON.parse(row.bytes.toString('utf8'))));
  const originals = writeGzipJson(join(fixture, 'originals.json.gz'), { schema: `tonswap-current-${name}-originals-pooled-v1`, strings,
    cases: rows.map((row: any, i: number) => ({ file: row.file, sha256: sha256(row.bytes), original: pooled[i] })) });
  return { sourceSha256: archive.sha256, archiveFiles: archive.files, originalsSha256: originals, cases: rows.length, lockFiles: r.lock.files.length,
    compilerInputs: Object.keys(r.lock.compilerInputs).length, tests: /^\s+Tests\s+(\d+) passed/m.exec(r.log.toString())?.[1] };
}

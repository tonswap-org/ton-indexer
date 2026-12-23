import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';
import { sha256 } from './pool';
import { json, readRun, resetFixture } from './packRun';
import { repin } from './pins';
import { recordedPath } from '../support/recordedPath';

const LOADER = 'support/currentPoolFactoryFixture.ts';
const KEPT = ['public-outside-add-1-default.json', 'public-outside-add-1-x6.json'];

/**
 * current-pool-factory/v3 (`tonswap-current-pool-factory-fixtures-v3`): web tests/wire/parity.liquidity.test.ts
 * `-t outside` (the canonical public pool of an outside-manifest token). The provenance
 * (`tonswap-native-pool-producer-provenance-v1`) is derived from the runner's receipt and lock: the selected and
 * skipped test counts, every source and build BOC digest, every capture digest and the log digest.
 */
export function packPoolFactory(run: string, fixture: string, manifestSha256: string) {
  const r = readRun(run), log = r.log.toString('utf8');
  const counts = /^\s+Tests\s+(\d+) passed \| (\d+) skipped \((\d+)\)$/m.exec(log);
  assert(counts && Number(counts[1]) + Number(counts[2]) === Number(counts[3]), 'a filtered run reports passed and skipped tests');
  const build = r.lock.files.find((f: any) => f.path.endsWith('/build/manifest.json'));
  assert(build && build.sha256 === manifestSha256, 'the run used the capture build');
  const buildDir = posix.dirname(build.path);
  const captures = Object.fromEntries(r.receipt.outputs.map((o: any) => [o.path.replace(/^captures\//, ''), o.sha256]));
  for (const file of KEPT) assert(captures[file], file);
  const provenance = { schema: 'tonswap-native-pool-producer-provenance-v1',
    scope: 'Fresh native outside-manifest public pool execution. Exact runtime account BOCs are retained alongside getters at each synthetic sandbox head. No live consensus attestation. Sources copied before execution and verified unchanged afterwards.',
    workingDirectory: r.receipt.cwd,
    command: [`TONSWAP_POOL_EVIDENCE_OUTPUT=${recordedPath(join(run, 'captures'))}`, `TONSWAP_CONTRACT_BUILD_DIR=${buildDir}`, 'TONSWAP_REQUIRE_WIRE_CONFORMANCE=1', ...r.receipt.command].join(' '),
    result: { selectedTestsPassed: Number(counts[1]), unselectedTests: Number(counts[2]), log: recordedPath(join(run, r.logName)), logSha256: sha256(r.log) },
    sources: Object.fromEntries(r.lock.files.filter((f: any) => posix.dirname(f.path) !== buildDir).map((f: any) => [f.path, f.sha256])),
    buildBocs: Object.fromEntries(r.lock.files.filter((f: any) => posix.dirname(f.path) === buildDir && f.path.endsWith('.boc')).map((f: any) => [f.path, f.sha256])),
    captures, sourceCopiesRoot: recordedPath(join(run, 'source')),
    runnerReceiptSha256: sha256(r.receiptBytes), sourceLockSha256: r.receipt.sourceLockSha256 };
  resetFixture(fixture);
  const receiptBytes = Buffer.from(json(provenance));
  writeFileSync(join(fixture, 'producer-provenance.json'), receiptBytes); writeFileSync(join(fixture, 'producer-log.txt'), r.log);
  const files = KEPT.map(originalFile => {
    const original = readFileSync(join(run, 'captures', originalFile)), file = `${originalFile}.br`;
    const compressed = brotliCompressSync(original, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: original.length } });
    writeFileSync(join(fixture, file), compressed);
    return { file, sha256: sha256(compressed), originalFile, originalSha256: sha256(original), originalBytes: original.length };
  });
  const indexBytes = Buffer.from(json({ schema: 'tonswap-current-pool-factory-fixtures-v3', producerReceiptSha256: sha256(receiptBytes), logSha256: sha256(r.log), manifestSha256, files }));
  writeFileSync(join(fixture, 'index.json'), indexBytes);
  repin(LOADER, /if\(indexBytes\)assert\.equal\(sha\(indexBytes\),'[0-9a-f]{64}'\);/, `if(indexBytes)assert.equal(sha(indexBytes),'${sha256(indexBytes)}');`);
  repin(LOADER, /assert\.equal\(receipt\.result\.selectedTestsPassed,\d+\);/, `assert.equal(receipt.result.selectedTestsPassed,${counts[1]});`);
  repin(LOADER, /\/Tests\\s\+\d+ passed \\\| \d+ skipped \\\(\d+\\\)\//, `/Tests\\s+${counts[1]} passed \\| ${counts[2]} skipped \\(${counts[3]}\\)/`);
  return { indexSha256: sha256(indexBytes), selected: Number(counts[1]), skipped: Number(counts[2]) };
}

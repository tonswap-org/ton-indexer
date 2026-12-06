import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { poolStrings, sha256, writeGzipJson } from './pool';
import { json, readRun, resetFixture } from './packRun';
import { repin } from './pins';

/**
 * current-order-expired-native: web tests/wire/currentOrderExpiredRecovery.native.test.ts captures, pooled as
 * `{file, sha256, original}` so that JSON.stringify(original, null, 2) + newline reproduces each file; provenance.json
 * names the producer commit and the run's receipt and lock digests.
 */
export function packOrderExpired(run: string, fixture: string, producerCommit: string) {
  const r = readRun(run);
  const rows = r.receipt.outputs.map((o: any) => {
    assert.match(o.path, /^captures\/[^/]+\.json$/);
    const bytes = readFileSync(join(run, o.path)), original = JSON.parse(bytes.toString('utf8'));
    assert(Buffer.from(json(original)).equals(bytes), `${o.path}: capture bytes are JSON.stringify(value, null, 2) + newline`);
    return { file: o.path.slice('captures/'.length), sha256: sha256(bytes), original };
  });
  resetFixture(fixture);
  const { strings, pooled } = poolStrings(rows.map((row: any) => row.original));
  const originalsSha256 = writeGzipJson(join(fixture, 'originals.json.gz'), { schema: 'tonswap-current-order-expired-recovery-originals-pooled-v1', strings,
    cases: rows.map((row: any, i: number) => ({ file: row.file, sha256: row.sha256, original: pooled[i] })) });
  writeFileSync(join(fixture, 'provenance.json'), json({ schema: 'tonswap-order-expired-recovery-fixture-provenance-v1', producerCommit, originalsSha256,
    runnerReceiptSha256: sha256(r.receiptBytes), sourceLockSha256: r.receipt.sourceLockSha256,
    scope: 'Original native sandbox transactions, states and getter answers; synthetic localnet manifest and consensus labels. Both reachable initialization races, sides, default/x6 gas. Full original funding refund with zero execution and no second funding. The producer run (receipt, source lock, log) is retained by the re-capture run directory; no public-network claim.' }));
  for (const test of ['current-order-expired-evidence-test.ts', 'current-order-list-test.ts'])
    repin(test, /digest\('hex'\), '[0-9a-f]{64}'\);/, `digest('hex'), '${originalsSha256}');`);
  return { originalsSha256, cases: rows.length };
}

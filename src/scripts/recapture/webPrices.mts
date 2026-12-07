/**
 * tonswap_web tests/fixtures/fresh-prices/current-twap.json.gz: the platform's DexPrices answer over each native pool
 * snapshot the platform's own native DEX test prices (services/platform/test/nativeDexFixtures.ts: the perps producer's
 * open-default / open-x6 captures in the indexer corpus, with the release the platform test derives from the localnet
 * manifest). Run from services/platform with its tsx, after the indexer corpora are packed:
 *   tsx <indexer>/src/scripts/recapture/webPrices.mts <output.json.gz>
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const output = process.argv[2];
assert(output && isAbsolute(output), 'Supply the absolute output path');
const platform = join(import.meta.dirname, '../../../services/platform');
const load = (file: string) => import(pathToFileURL(join(platform, file)).href);
const [{ DexPrices }, { config }, { nativeDexFixtures }] = await Promise.all([load('src/dexPrices.ts'), load('test/helpers.ts'), load('test/nativeDexFixtures.ts')]);
const rows: unknown[] = [];
for (const fixture of nativeDexFixtures()) {
  const fetcher = async () => new Response(JSON.stringify(fixture.response));
  const dex = new DexPrices(config({ dexRelease: fixture.release, indexerUrls: { testnet: fixture.release.indexerUrl } }), fetcher, () => new Date(fixture.now));
  const result = await dex.prices('testnet', [fixture.assetId]);
  assert(Number.isSafeInteger(fixture.now), `${fixture.file}: request time in milliseconds`);
  assert.equal(result.quotes.length, 1, fixture.file);
  assert.equal(result.quotes[0].status, 'available', `${fixture.file}: ${JSON.stringify(result.quotes[0].issues)}`);
  rows.push({ nativeCase: fixture.file,
    scope: 'Platform DexPrices output over original native pool getter and root account cells (indexer current-perps corpus); synthetic public-network manifest and HTTP envelope; not live consensus qualification.',
    requestNow: fixture.now, assetId: fixture.assetId, manifest: fixture.manifest, result });
}
assert.deepEqual(rows.map((row: any) => row.nativeCase), ['open-default.json', 'open-x6.json']);
writeFileSync(output, gzipSync(Buffer.from(JSON.stringify(rows)), { level: 9 }));
console.log(`current-twap: ${rows.length} platform quotes -> ${output}`);

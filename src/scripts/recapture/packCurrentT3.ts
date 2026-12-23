import assert from 'node:assert/strict';
import { cpSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants as zlib } from 'node:zlib';
import { assertCurrentCaptureProducer, readCurrentCaptureManifest } from '../current-capture-build';
import { sha256 } from './pool';
import { copyInto, json, resetFixture } from './packRun';
import { readCapture, writeSourceClosure } from './packProtocol';
import { repin, repinCount } from './pins';

const LOADER = 'support/currentT3Fixture.ts';
/** The contracts producers of current-t3, by fixture directory. */
const PRODUCERS = { hub: 'hub', recovery: 't3Recovery', 'self-send': 't3SelfSend' } as const;

/** GitHub refuses a file over 100 MB, and a hub case is larger; its receipt keeps pinning the original bytes. */
function packCase(file: string) {
  const bytes = readFileSync(file);
  writeFileSync(`${file}.br`, brotliCompressSync(bytes, { params: { [zlib.BROTLI_PARAM_QUALITY]: 9,
    [zlib.BROTLI_PARAM_LGWIN]: zlib.BROTLI_MAX_WINDOW_BITS, [zlib.BROTLI_PARAM_SIZE_HINT]: bytes.length } }));
  rmSync(file);
}

/**
 * current-t3: the contracts' T3Hub producer (`hub`, tests/system/ReleaseUserSmoke.spec.ts, op-filtered hub boundaries),
 * its T3 recovery producer (`t3Recovery`, tests/system/T3RecoveryCapture.spec.ts, every transaction of each test) and its
 * T3 self-send producer (`t3SelfSend`, tests/system/T3SelfSendCapture.spec.ts, every transaction of each test), each
 * kept unchanged with its log as producer.log, the hub's cases packed as case-NN.json.br; one source closure of all (inventory.json lists every retained byte);
 * stablecoin/ is the vendored stablecoin code the reserves of both run. The loader's digests and the recovery corpus's
 * transaction count in ledger-current-t3-test are re-pinned.
 */
export function packCurrentT3(runs: string, fixture: string, build: string, manifestSha256: string) {
  resetFixture(fixture);
  const meta: Record<string, { producer: string; suite: string; tests: number; receiptSha256: string; bindingSha256: string }> = {};
  const roles = new Set<string>();
  for (const [directory, producer] of Object.entries(PRODUCERS)) {
    const c = readCapture(runs, producer);
    cpSync(c.directory, join(fixture, directory), { recursive: true }); writeFileSync(join(fixture, directory, 'producer.log'), c.log);
    if (directory === 'hub') for (const file of readdirSync(join(fixture, directory))) if (/^case-\d+\.json$/.test(file)) packCase(join(fixture, directory, file));
    meta[directory] = { producer, suite: c.receipt.suite, tests: c.receipt.tests, receiptSha256: c.receiptSha256, bindingSha256: c.bindingSha256 };
    c.targets.forEach(t => roles.add(t));
  }
  const closure = join(fixture, 'source-closure'), manifest = JSON.parse(readFileSync(join(build, 'manifest.json'), 'utf8'));
  const targets = writeSourceClosure(build, closure, [...roles]);
  const buildInventory = JSON.parse(readFileSync(join(build, 'inventory.json'), 'utf8'));
  const files: { file: string; sha256: string; bytes: number; originalPath: string }[] = [];
  const walk = (folder: string): string[] => readdirSync(join(closure, folder), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => entry.isDirectory() ? walk(join(folder, entry.name)) : [join(folder, entry.name)]);
  for (const file of walk('')) {
    const bytes = readFileSync(join(closure, file));
    const original = file === 'manifest.json' ? 'build/manifest.json' : file.startsWith('artifacts/') ? `build/${file.slice('artifacts/'.length)}` : file.slice('source/'.length);
    files.push({ file, sha256: sha256(bytes), bytes: bytes.length, originalPath: `<contracts>/${original}` });
  }
  const virtual = [...new Set(targets.flatMap(role => Object.keys(manifest.targets[role].inputs)))].filter(input => input.startsWith('contracts/generated/')).sort();
  const inventory = Buffer.from(json({ schema: 'tonswap-current-t3-source-closure-v1', originalManifestSha256: manifestSha256, originalBuildHash: manifest.buildHash,
    contractsCommit: buildInventory.contractsCommit, targets, files, virtualInputsWithoutPhysicalFile: virtual,
    limitations: ['The receipts contain no TypeScript producer-source lock or compiler-binary lock; neither is inferred.',
      'The verifier derives the virtual opcode, wallet-geometry and vendored-code compiler inputs from the retained registry and artifact bytes and checks their exact manifest input hashes.',
      'Sandbox account-map/block anchors and intentional account injections do not qualify public consensus or continuous physical history across injected boundaries.'] }));
  writeFileSync(join(closure, 'inventory.json'), inventory);
  const stablecoin = join(build, 'source/contracts/vendor/stablecoin');
  for (const file of ['JettonMinter.code.boc', 'JettonWallet.code.boc', 'PROVENANCE.json']) copyInto(join(stablecoin, file), join(fixture, 'stablecoin', file));

  const snapshot = readCurrentCaptureManifest({ nativeRoot: join(closure, 'source'), artifactRoot: join(closure, 'artifacts'),
    manifestPath: join(closure, 'manifest.json'), expectedManifestSha256: manifestSha256 });
  for (const [directory, m] of Object.entries(meta))
    assertCurrentCaptureProducer(snapshot, { ...m, directory: join(fixture, directory), log: readFileSync(join(fixture, directory, 'producer.log')) });
  const recovery = readdirSync(join(fixture, 'recovery')).filter(file => /^case-\d+\.json$/.test(file)).sort();
  assert.equal(recovery.length, meta.recovery.tests, 'one recovery case per test');
  const transactions = recovery.reduce((n, file) => n + JSON.parse(readFileSync(join(fixture, 'recovery', file), 'utf8')).transactions.length, 0);

  repin(LOADER, /assert\.equal\(sha\(inventoryBytes\), '[0-9a-f]{64}'\);/, `assert.equal(sha(inventoryBytes), '${sha256(inventory)}');`);
  repin(LOADER, /expectedManifestSha256: '[0-9a-f]{64}'/, `expectedManifestSha256: '${manifestSha256}'`);
  for (const [directory, m] of Object.entries(meta))
    repin(LOADER, new RegExp(`('?${directory}'?: \\{ producer: '${m.producer}', suite: ')[^']+(', tests: )\\d+(,\\s+receiptSha256: ')[0-9a-f]{64}(',\\s+bindingSha256: ')[0-9a-f]{64}(' \\})`),
      (_: string, a: string, b: string, c: string, d: string, e: string) => `${a}${m.suite}${b}${m.tests}${c}${m.receiptSha256}${d}${m.bindingSha256}${e}`);
  repinCount('ledger-current-t3-test.ts', 'assert.equal(nativeTransactions,', transactions);
  const size = (folder: string): number => readdirSync(folder).reduce((n, e) => { const p = join(folder, e); return n + (statSync(p).isDirectory() ? size(p) : statSync(p).size); }, 0);
  return { targets, producers: meta, recoveryCases: recovery.length, recoveryTransactions: transactions, inventorySha256: sha256(inventory), bytes: size(fixture) };
}

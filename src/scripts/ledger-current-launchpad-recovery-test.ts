import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { activeOrderAccount } from '../orders/evidence';
import { verifyLaunchpadTransaction } from '../ledger/currentLaunchpadProof';
import { decodeLaunchChild } from '../ledger/currentLaunchpadState';
import { verifyLaunchpadHolderClaim } from '../ledger/currentLaunchpadRecovery';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';

const bytes = readFileSync(join(__dirname, 'fixtures/current-launchpad-native/recovery-accounting-originals.json.gz'));
assert.equal(createHash('sha256').update(bytes).digest('hex'), 'b68c0ca8ae402723b0ec4980c5dc74ca9121ec93d43cb9283bd37275533f93de');
const fixture = JSON.parse(gunzipSync(bytes).toString());
assert.equal(fixture.schema, 'tonswap-launchpad-recovery-accounting-originals-v1');
const manifest = runtimeManifestFixture();
let native = 0, negative = 0;
for (const sample of fixture.cases) {
  assert.equal(sample.kind, 'holder');
  const tx = verifyLaunchpadTransaction(sample.evidence); assert(tx.succeeded);
  const before = decodeLaunchChild(activeOrderAccount(tx.before, manifest.templates.SaleFixed).data);
  const after = decodeLaunchChild(activeOrderAccount(tx.after, manifest.templates.SaleFixed).data);
  const result = verifyLaunchpadHolderClaim(tx, before, after);
  assert(BigInt(result.amountRaw) > 0n); assert.equal(result.slot, 0);
  assert.throws(() => verifyLaunchpadHolderClaim({ ...tx, succeeded: false }, before, after)); negative++;
  assert.throws(() => verifyLaunchpadHolderClaim(tx, before, before)); negative++;
  assert.throws(() => verifyLaunchpadHolderClaim(tx, before, { ...after, debtJournal: before.debtJournal, owed: before.owed })); negative++;
  native++; console.log(sample.kind, sample.file.split('/').slice(-2).join('/'), 'original accounting verified');
}
assert.equal(native, 4);
console.log(`Current Launchpad recovery: ${native} original JRCM accounting boundaries and ${negative} negative claims passed; cash remains separate.`);

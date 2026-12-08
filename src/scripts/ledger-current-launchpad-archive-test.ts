import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { currentCaptureSha256 as sha } from './current-capture-build';
import { activeOrderAccount, type OrderTransactionEvidence } from '../orders/evidence';
import { saleArchiveReader } from '../runtime/launchpadOwedArchiveEvidence';
import { readLaunchChild } from '../runtime/launchpadEvidenceState';
import { emptyOwedArchive } from '../runtime/currentOwedState';
import { runtimeManifestFixture } from './fixtures/runtimeManifest';
import { decodeCurrentLaunchpadOperations } from '../ledger/currentLaunchpad';
import { currentLaunchpadBindingFromManifest, verifyLaunchpadTransaction } from '../ledger/currentLaunchpadProof';
const bytes = readFileSync(join(__dirname, 'fixtures/current-launchpad-native/archive-business-originals.json.gz'));
assert.equal(sha(bytes), 'caf8273c990b66829027f9f07fa640248f70c907c66dbbcbd27368509ac829d0');
const corpus = JSON.parse(gunzipSync(bytes).toString()); assert.equal(corpus.schema, 'tonswap-launchpad-archive-business-originals-v1');
const purchaseBytes = readFileSync(join(__dirname, 'fixtures/current-launchpad-review/archived-purchases.json.gz'));
assert.equal(sha(purchaseBytes), 'c82cd38e6bf696d34836319ccda3dd49c020bcc9015562bd263fca110b98c4f0');
type ArchivePurchase = { profile: string; owner: string; sale: string; amount: string; originHash: string;
  archiveRoot: string; release: unknown; rows: OrderTransactionEvidence[] };
const purchases: { completionSha256: string; sourceLockSha256: string; logSha256: string; cases: ArchivePurchase[] } =
  JSON.parse(gunzipSync(purchaseBytes).toString());
for (const key of ['completionSha256', 'sourceLockSha256', 'logSha256'] as const)
  assert.equal(purchases[key], corpus.producers.archive[key]);
assert.deepEqual(purchases.cases.map(p => p.profile), ['default', 'x6']);
let checks = 0;
for (const c of corpus.cases) {
  const pins = runtimeManifestFixture();
  assert.equal(c.fixtureAuthorityHash, pins.contracts.T3Hub!.codeHash);
  for (const role of ['T3Hub', 'SaleFactory'] as const) assert.equal(c.release.contracts[role].codeHash, pins.contracts[role]!.codeHash);
  for (const role of ['T3Wallet', 'T3RecoveryProof', 'SaleFixed', 'JettonV21Minter', 'JettonV21Wallet'] as const) assert.equal(c.release.templates[role], pins.templates[role]);
  const binding = currentLaunchpadBindingFromManifest(c.release), select = (rows = c.transactions) => decodeCurrentLaunchpadOperations(c.owner, binding, rows).filter(o => o.economics.kind === 'archive-claim');
  const found = select(); assert.equal(found.length, 1); const e = found[0].economics;
  assert.equal(e.outcome, 'delivered', e.issues.join(',')); assert.equal(e.owedRetiredRaw, '1000000000');
  assert.equal(e.cash.length, 1); const cash = e.cash[0];
  assert.equal(cash.amountRaw, e.owedRetiredRaw); assert.equal(cash.to, e.recoveryBeneficiary);
  assert.equal(cash.root, c.release.contracts.T3Hub.address); assert.equal(cash.from, e.child);
  assert.notEqual(e.owner, e.recoveryBeneficiary, 'Permissionless claim initiator is distinct from economic beneficiary');
  assert.deepEqual(e.paidIn, {}); assert.deepEqual(e.paidOut, {}); checks++;
  // Recover the original buyer's credit independently of the later permissionless claim.
  const profile = c.file.split('/').at(-3);
  const purchase = purchases.cases.find(p => p.profile === profile);
  assert(purchase);
  assert.deepEqual(purchase.release, c.release);
  assert.equal(purchase.owner, e.recoveryBeneficiary);
  assert.equal(purchase.sale, e.child);
  const purchaseAt = (rows: OrderTransactionEvidence[]) => {
    const matches = decodeCurrentLaunchpadOperations(purchase.owner, binding, rows)
      .map(o => o.economics).filter(o => o.dispatch.hash === purchase.originHash && o.kind === 'contribute');
    assert.equal(matches.length, 1);
    return matches[0];
  };
  const booked = purchaseAt(purchase.rows);
  assert.equal(booked.outcome, 'owed', booked.issues.join(','));
  assert.equal(booked.contributionRaw, '0');
  assert.deepEqual(booked.paidIn, { [cash.root]: purchase.amount });
  assert.deepEqual(booked.paidOut, {});
  assert.equal(booked.owedCreditedRaw, purchase.amount);
  const [credit] = booked.owedCredits;
  assert(credit);
  assert.deepEqual(booked.owedCredits, [{ holder: e.child, root: cash.root, beneficiary: cash.to,
    amountRaw: e.owedRetiredRaw, creditTransaction: credit.creditTransaction }]);
  assert(booked.evidenceHashes.includes(credit.creditTransaction));
  const rows = purchase.rows.map(verifyLaunchpadTransaction);
  const booking = rows.find(t => t.hash === credit.creditTransaction);
  assert(booking && booking.account === purchase.sale);
  const codeHash = c.release.templates.SaleFixed;
  const identity = readLaunchChild(activeOrderAccount(booking.before, codeHash).data).id;
  const readArchive = saleArchiveReader({ codeHash, identity, slot: 0 });
  const archiveAt = (shard: ReturnType<typeof verifyLaunchpadTransaction>['before']) => readArchive(shard, emptyOwedArchive(), false);
  const prior = archiveAt(booking.before), appended = archiveAt(booking.after);
  assert.equal(appended.count, prior.count + 1n);
  assert.equal(appended.root.toString(), purchase.archiveRoot);
  assert.equal(appended.total - prior.total, BigInt(credit.amountRaw));
  const claim = (c.transactions as OrderTransactionEvidence[]).map(verifyLaunchpadTransaction)
    .find(t => t.account === purchase.sale && t.tx.inMessage && t.tx.inMessage.body.bits.length >= 32 && t.tx.inMessage.body.beginParse().preloadUint(32) === 0x434c4d41);
  assert(claim && e.evidenceHashes.includes(claim.hash));
  assert.deepEqual(archiveAt(claim.before), appended);
  assert.equal(archiveAt(claim.after).total, prior.total);
  const missingBooking = purchaseAt(purchase.rows.filter(r => verifyLaunchpadTransaction(r).hash !== booking.hash));
  assert.deepEqual(missingBooking.owedCredits, []);
  assert.equal(missingBooking.owedCreditedRaw, '0');
  assert.notEqual(missingBooking.outcome, 'owed');
  checks += 2;
  for (const missingHash of [cash.debitTransaction, cash.creditTransaction]) {
    const missing = select(c.transactions.filter((r: any) => verifyLaunchpadTransaction(r).hash !== missingHash));
    assert.equal(missing.length, 1); assert.notEqual(missing[0].economics.outcome, 'delivered');
    assert.deepEqual(missing[0].economics.cash, []); checks++;
  }
  assert.equal(select(c.transactions.filter((r: any) => verifyLaunchpadTransaction(r).hash !== e.dispatch.hash)).length, 0); checks++;
  console.log(c.file.split('/').slice(-3).join('/'), 'original refused payment, archive booking, liability retirement and exact beneficiary payout');
}
console.log(`Current Launchpad archive ${checks} original owner/physical payout checks passed; complete account history is a separate archive qualification.`);

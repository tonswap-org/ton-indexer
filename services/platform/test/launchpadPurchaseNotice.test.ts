import { afterEach, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { ledgerEventSchema } from '../src/ledger.js';
import { currentLedgerNotification } from '../src/currentLedgerNotifications.js';
import { projectOwnerLedger } from '../../../src/ledger/project';
import { currentLaunchpadProjectionFixture } from '../../../src/scripts/support/currentLaunchpadFixture';
import { currentLaunchpadBindingFromManifest, verifyLaunchpadTransaction } from '../../../src/ledger/currentLaunchpadProof';
import type { OrderTransactionEvidence } from '../../../src/orders/evidence';
import { workTimeout } from '../vitest.config.js';

const fixtures = resolve(__dirname, '../../../src/scripts/fixtures');
const read = (file: string) => JSON.parse(gunzipSync(readFileSync(resolve(fixtures, file))).toString());
const { cases } = read('current-launchpad-review/launchpad-review-originals.json.gz');

afterEach(() => vi.restoreAllMocks());

it.each(['default', 'x6'])('names the claim and confirms only physical refunds (%s)', async profile => {
  const purchases = cases.filter((c: { profile: string; mode: string }) => c.profile === profile && ['bounced-change', 'refused-purchase'].includes(c.mode));
  expect(purchases).toHaveLength(2);
  const clock = vi.spyOn(Date, 'now');
  for (const c of purchases) {
    const base = read('current-launchpad-native/' + c.base + '.json.gz');
    const original = base.completeTransactions.filter((row: OrderTransactionEvidence) => verifyLaunchpadTransaction(row).tx.lt < BigInt(c.beforeLt));
    const [purchase] = c.commands;
    const { events } = await projectOwnerLedger(currentLaunchpadProjectionFixture({ binding: currentLaunchpadBindingFromManifest(base.release),
      completeTransactions: [...original, ...c.rows], request: purchase }));
    const event = ledgerEventSchema.parse(events.find(e => e.settlement?.currentLaunchpad?.dispatch.hash === purchase.dispatchHash));
    const common = { href: '/', occurredAt: new Date(event.utime * 1000).toISOString(), evidence: {} };
    clock.mockReturnValue((base.head.utime + 1) * 1000);
    const notice = currentLedgerNotification(event, common);
    // A refused purchase is a refund owed; a purchase whose change bounced is accepted with the change kept as a claim.
    expect(notice?.title).toBe(c.mode === 'refused-purchase' ? 'Launchpad refund owed' : 'Launchpad claim recorded');
    expect(notice?.body).toContain(`The contract recorded a claim for ${c.owed} atomic units of T3 in your name.`);
    expect(notice?.body).not.toMatch(/credited to your wallet|wallet refused/i);
    event.settlement!.currentLaunchpad!.outcome = 'refunded';
    expect(currentLedgerNotification(event, common)).toBeNull();
  }
  // Each profile projects and proves two recorded worlds: about 5.3 s of CPU.
}, workTimeout(6_000));

import { expect, it } from 'vitest';
import { ledgerDiscoverySchema } from '../src/ledger.js';
import { decodeCurrentLaunchpadOperations } from '../../../src/ledger/currentLaunchpad';
import { automaticSeedFixture } from '../../../src/scripts/support/currentLaunchpadAutomaticFixture';

it('accepts a discovery page carrying both sides of an automatic LP seed', () => {
  const { a, b, ev, txs } = automaticSeedFixture();
  const owner = a.beneficiary;
  const operations = decodeCurrentLaunchpadOperations(owner, b, ev)
    .map(o => o.economics).filter(e => e.kind === 'lp-seed-automatic');
  expect(operations.map(e => e.lpSeed?.side).sort()).toEqual([0, 1]);
  const time = new Date(txs.at(-1)!.tx.now * 1000).toISOString();
  const generation = 'e4bc9aaf-1502-437c-8b84-145d48ccdf63';
  const page = ledgerDiscoverySchema.parse({
    network: 'localnet', account: owner, since: time, throughRevision: '2', nextCursor: null,
    coverage: { syncing: false, historyComplete: false, decodingComplete: false, issues: [],
      generation, snapshotComplete: true, publishedAt: time, headObservedAt: time, checkedAt: time },
    revisions: operations.map((e, index) => {
      const refs = [...new Set(e.evidenceHashes)].map(hash => {
        const t = txs.find(t => t.hash === hash)!;
        return { account: t.account, hash: Buffer.from(hash, 'hex').toString('base64'), lt: String(t.tx.lt), utime: t.tx.now };
      });
      const anchor = refs.find(r => r.lt === e.dispatch.lt && r.account === e.child)!;
      return { revision: String(index + 1), generation, discoveredAt: time, evidenceUtime: anchor.utime,
        event: { ...anchor, account: owner, id: e.dispatch.hash, txId: e.dispatch.hash, network: 'localnet',
          status: 'success', kind: 'launchpad_operation', movements: [], actions: [], issues: [],
          settlement: { status: 'confirmed', protocol: 'launchpad', operation: 'launchpad_operation',
            factory: e.factory, queryId: e.queryId, currentLaunchpad: e, evidence: refs } } };
    }),
  });
  expect(page.revisions.map(r => r.event.settlement?.currentLaunchpad)).toEqual(operations);
});
